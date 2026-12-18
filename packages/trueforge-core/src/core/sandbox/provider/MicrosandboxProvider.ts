import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { join } from 'node:path/posix';
import type { Logger } from 'winston';
import { z } from 'zod';
import { describeUnknownError, extractErrorLogFields } from '../../util/errorLogFields';
import type { CodeModeTransport } from '../codeMode/CodeModeTransport';
import { CodeModeNatsTransport } from '../codeMode/nats/CodeModeNatsTransport';
import { DEFAULT_SANDBOX_NATS_WS_PORT } from '../constants';
import {
  SandboxFileNotFoundError,
  SandboxFileTooLargeError,
  SandboxNotAvailableError,
  SandboxPathIsDirectoryError,
  validateSandboxOwnedByTenant,
} from '../SandboxErrors';
import type { DaytonaSandboxEnvironment } from './DaytonaSandboxEnvironment';
import { absolutizeRelativeExecEnv } from './execEnv';
import {
  SANDBOX_BUILD_NOT_STARTED_REASON,
  type ExecResult,
  type SandboxBackendInfo,
  type SandboxBuild,
  type SandboxCreateSecretParams,
  type SandboxDeleteSecretParams,
  type SandboxExecParams,
  type SandboxProvider,
  type SandboxUpdateSecretParams,
} from './Provider';

const HTTP_NOT_FOUND = 404;

/** Error code for a tenant name the gateway would reject; the gateway is a separate service, so its pattern is mirrored here. */
export const MICROSANDBOX_INVALID_TENANT_CODE = 'invalid_tenant';
export const MICROSANDBOX_INVALID_TENANT_MESSAGE =
  'Tenant ID must be lowercase letters, digits and hyphens (1-63 characters, not starting with a hyphen)';
const GATEWAY_TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VALIDATE_ACCESS_TIMEOUT_MS = 3_000;
const CONTROL_TIMEOUT_MS = 30_000;
// Creating a sandbox boots a microVM from the build image.
const CREATE_TIMEOUT_MS = 5 * 60 * 1000;
const FILE_TIMEOUT_MS = 30 * 60 * 1000;
// Buffer for network latency + response processing on top of the gateway-side exec timeout.
const CLIENT_TIMEOUT_BUFFER_SECONDS = 5;
// Never matches a real sandbox; only used to probe the bearer token against an authenticated route.
const PROBE_SANDBOX_UUID = '00000000-0000-0000-0000-000000000000';

// Same image as Daytona, so the same layout.
const LAYOUT_ROOT = join('/opt', 'tf');

const GatewayErrorBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const CreateSandboxResponseSchema = z.object({ sandbox_id: z.string() });
const SecretResponseSchema = z.object({ id: z.string(), name: z.string() });
const BuildResponseSchema = z.object({
  status: z.enum(['pending', 'building', 'ready', 'failed']),
  reason: z.string().nullable(),
});
const ExecResponseSchema = z.object({ exit_code: z.number(), output: z.string(), timed_out: z.boolean() });
const NatsTokenResponseSchema = z.object({ url: z.string() });
// The health route is unauthenticated on an operator-supplied URL and its answer reaches a UI label, so only
// short plain identifiers are taken over and the body read is capped.
const HEALTH_BODY_MAX_BYTES = 4096;
const BACKEND_IDENTIFIER_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const GatewayHealthBackendSchema = z.object({
  backend: z.string().regex(BACKEND_IDENTIFIER_PATTERN),
  backend_version: z.string().max(128),
});
type GatewayHealthBackend = z.infer<typeof GatewayHealthBackendSchema>;

/** Gateway rejection outside the file/sandbox-gone cases that have their own sandbox error types. */
export class MicrosandboxGatewayError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, detail: { message: string | undefined; cause: unknown }) {
    super(
      `Microsandbox gateway error ${String(status)} (${code})${detail.message ? `: ${detail.message}` : ''}`,
      detail.cause === undefined ? undefined : { cause: detail.cause },
    );
    this.name = 'MicrosandboxGatewayError';
    this.status = status;
    this.code = code;
  }
}

export interface MicrosandboxSandboxProviderOptions {
  gatewayUrl: string;
  apiKey: string;
  tenantName: string;
  timeoutMs: number;
  idleTimeoutMinutes: number;
  maxDurationMinutes: number;
  fileMaxBytesForDownload: number;
  logger: Logger;
}

/**
 * Some gateway backends prefix the version with their own name ("boxlite 0.16.4") or report "unknown" when the
 * runtime cannot be asked; the caller shows name and version side by side, so only a bare version counts.
 */
function toBackendInfo({ backend, backend_version }: GatewayHealthBackend): SandboxBackendInfo | null {
  const prefix = `${backend} `;
  const hasPrefix = backend_version.toLowerCase().startsWith(prefix.toLowerCase());
  const version = (hasPrefix ? backend_version.slice(prefix.length) : backend_version).trim();
  if (!BACKEND_IDENTIFIER_PATTERN.test(version) || version.toLowerCase() === 'unknown' || version === backend) {
    return null;
  }
  return { name: backend, version };
}

/** Reads a JSON body of at most `maxBytes`; a larger, unreadable or non-JSON body yields undefined. */
async function readSmallJson(response: Response, maxBytes: number): Promise<unknown> {
  const body = response.body;
  if (body === null) {
    return undefined;
  }
  const declaredLength = Number(response.headers.get('content-length') ?? Number.NaN);
  if (declaredLength > maxBytes) {
    await body.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const chunk: unknown = result.value;
      if (!(chunk instanceof Uint8Array)) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      received += chunk.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(chunk);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Hostnames reach the gateway trimmed, lowercase and without a trailing dot; empty entries drop. */
function normalizeHosts(hosts: readonly string[]): string[] {
  return hosts.map(host => host.trim().toLowerCase().replace(/\.$/, '')).filter(host => host.length > 0);
}

function isTimeoutError(error: unknown): boolean {
  const name: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'name') : undefined;
  return name === 'TimeoutError' || name === 'AbortError';
}

export class MicrosandboxSandboxProvider implements SandboxProvider<DaytonaSandboxEnvironment> {
  readonly type = 'microsandbox';
  readonly envSupported = true;
  readonly defaultExecTimeoutSeconds: number;
  readonly gatewayUrl: string;
  private readonly apiKey: string;
  private readonly tenantName: string;
  private readonly idleTimeoutMinutes: number;
  private readonly maxDurationMinutes: number;
  private readonly fileMaxBytesForDownload: number;
  private readonly logger: Logger;

  constructor(options: MicrosandboxSandboxProviderOptions) {
    this.gatewayUrl = options.gatewayUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.tenantName = options.tenantName;
    this.defaultExecTimeoutSeconds = Math.ceil(options.timeoutMs / 1000);
    this.idleTimeoutMinutes = options.idleTimeoutMinutes;
    this.maxDurationMinutes = options.maxDurationMinutes;
    this.fileMaxBytesForDownload = options.fileMaxBytesForDownload;
    this.logger = options.logger.child({ module: 'MicrosandboxProvider' });
  }

  /**
   * Single place that talks to the gateway. Never logs bodies or secret values.
   * Transport failures (network, client timeout) are rethrown with `cause`.
   */
  private async request(params: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    json: Record<string, unknown> | undefined;
    bytes: Buffer | undefined;
    timeoutMs: number;
    authenticated: boolean;
  }): Promise<Response> {
    const headers: Record<string, string> = {};
    if (params.authenticated) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    let body: string | Buffer | undefined;
    if (params.bytes !== undefined) {
      headers['Content-Type'] = 'application/octet-stream';
      body = params.bytes;
    } else if (params.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(params.json);
    }
    try {
      return await context.with(suppressTracing(context.active()), () =>
        fetch(`${this.gatewayUrl}${params.path}`, {
          method: params.method,
          headers,
          ...(body === undefined ? {} : { body }),
          // A redirect could carry the bearer token to another host; a 3xx fails as a gateway error instead.
          redirect: 'manual',
          signal: AbortSignal.timeout(params.timeoutMs),
        }),
      );
    } catch (error) {
      throw new Error(
        `Microsandbox gateway request ${params.method} ${params.path.split('?')[0] ?? ''} failed: ${describeUnknownError(error)}`,
        { cause: error },
      );
    }
  }

  private async toGatewayError(response: Response): Promise<MicrosandboxGatewayError> {
    const parsed = GatewayErrorBodySchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      return new MicrosandboxGatewayError(response.status, 'unknown', { message: undefined, cause: undefined });
    }
    return new MicrosandboxGatewayError(response.status, parsed.data.error.code, {
      message: parsed.data.error.message,
      cause: undefined,
    });
  }

  private async parseOk<S extends z.ZodType>(response: Response, schema: S): Promise<z.infer<S>> {
    if (!response.ok) {
      throw await this.toGatewayError(response);
    }
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new Error(`Microsandbox gateway returned an unexpected response (${String(response.status)})`);
    }
    return parsed.data;
  }

  private requireEnvironment(environment?: DaytonaSandboxEnvironment): DaytonaSandboxEnvironment {
    if (environment === undefined) {
      throw new Error('Microsandbox sandbox create requires a DaytonaSandboxEnvironment');
    }
    return environment;
  }

  private absolutePath(path: string): string {
    return path.startsWith('/') ? path : join(LAYOUT_ROOT, path);
  }

  /**
   * Access probe: gateway reachable, then the bearer is accepted (an unknown sandbox id answers 404).
   * Older gateways report no backend on /healthz, so an unparseable health body only means "unknown".
   */
  async validateAccess(): Promise<SandboxBackendInfo | null> {
    // A tenant the gateway rejects would otherwise surface as a 4xx that reads like a bad key or a network fault.
    if (!GATEWAY_TENANT_PATTERN.test(this.tenantName)) {
      throw new MicrosandboxGatewayError(400, MICROSANDBOX_INVALID_TENANT_CODE, {
        message: MICROSANDBOX_INVALID_TENANT_MESSAGE,
        cause: undefined,
      });
    }
    const health = await this.request({
      json: undefined,
      bytes: undefined,
      method: 'GET',
      path: '/healthz',
      timeoutMs: VALIDATE_ACCESS_TIMEOUT_MS,
      authenticated: false,
    });
    if (!health.ok) {
      throw new MicrosandboxGatewayError(health.status, 'unhealthy', { message: undefined, cause: undefined });
    }
    const reported = GatewayHealthBackendSchema.safeParse(await readSmallJson(health, HEALTH_BODY_MAX_BYTES));
    const backend = reported.success ? toBackendInfo(reported.data) : null;
    const probe = await this.request({
      json: undefined,
      bytes: undefined,
      authenticated: true,
      method: 'GET',
      path: `/v1/sandboxes/${this.tenantName}.${PROBE_SANDBOX_UUID}`,
      timeoutMs: VALIDATE_ACCESS_TIMEOUT_MS,
    });
    if (probe.status !== HTTP_NOT_FOUND && !probe.ok) {
      throw await this.toGatewayError(probe);
    }
    return backend;
  }

  async createSandbox(environment?: DaytonaSandboxEnvironment): Promise<{ sandboxId: string }> {
    const env = this.requireEnvironment(environment);
    const response = await this.request({
      bytes: undefined,
      authenticated: true,
      method: 'POST',
      path: '/v1/sandboxes',
      json: {
        tenant: this.tenantName,
        build_ref: env.snapshot_ref,
        resources: { cpu: env.resources.cpu, memory_gib: env.resources.memory, disk_gib: env.resources.disk },
        environment_variables: env.environment_variables ?? {},
        network: {
          block_all: env.networking?.network_block_all === true,
          allow_domains: normalizeHosts((env.networking?.domain_allow_list ?? '').split(',')),
        },
        mounted_secrets: env.mounted_secrets ?? {},
        idle_timeout_minutes: this.idleTimeoutMinutes,
        max_duration_minutes: this.maxDurationMinutes,
      },
      timeoutMs: CREATE_TIMEOUT_MS,
    });
    try {
      const created = await this.parseOk(response, CreateSandboxResponseSchema);
      this.logger.debug(`Sandbox created: id=${created.sandbox_id}`);
      return { sandboxId: created.sandbox_id };
    } catch (error) {
      this.logger.error('Microsandbox sandbox create failed', {
        snapshot_ref: env.snapshot_ref,
        ...extractErrorLogFields(error),
      });
      throw error;
    }
  }

  private toBuild({
    environment,
    build,
  }: {
    environment: DaytonaSandboxEnvironment;
    build: z.infer<typeof BuildResponseSchema>;
  }): SandboxBuild {
    const metadata = { build_ref: environment.snapshot_ref, image_uri: environment.image_uri };
    switch (build.status) {
      case 'ready':
        return { status: 'ready', reason: null, metadata };
      case 'failed':
        return { status: 'failed', reason: build.reason ?? 'Sandbox image build failed.', metadata };
      case 'pending':
      case 'building':
        return {
          status: 'pending',
          reason: build.reason ?? `Sandbox image build in progress (${build.status}).`,
          metadata,
        };
    }
  }

  /** Registers the build and returns its initial status without waiting for it to finish. */
  async build(environment: DaytonaSandboxEnvironment): Promise<SandboxBuild> {
    const response = await this.request({
      bytes: undefined,
      authenticated: true,
      method: 'POST',
      path: `/v1/environments/${encodeURIComponent(environment.snapshot_ref)}/build`,
      json: {
        tenant: this.tenantName,
        image_uri: environment.image_uri,
        build_script: environment.image?.build_script ?? null,
      },
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    return this.toBuild({ environment, build: await this.parseOk(response, BuildResponseSchema) });
  }

  /** Read-only: never starts a build. */
  async getBuildStatus(environment: DaytonaSandboxEnvironment): Promise<SandboxBuild> {
    const response = await this.request({
      json: undefined,
      bytes: undefined,
      authenticated: true,
      method: 'GET',
      path: `/v1/environments/${encodeURIComponent(environment.snapshot_ref)}/build`,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    if (response.status === HTTP_NOT_FOUND) {
      return {
        status: 'pending',
        reason: SANDBOX_BUILD_NOT_STARTED_REASON,
        metadata: { build_ref: environment.snapshot_ref, image_uri: environment.image_uri },
      };
    }
    return this.toBuild({ environment, build: await this.parseOk(response, BuildResponseSchema) });
  }

  async createSecret(params: SandboxCreateSecretParams): Promise<{ id: string; name: string }> {
    const response = await this.request({
      bytes: undefined,
      authenticated: true,
      method: 'POST',
      path: '/v1/secrets',
      json: {
        tenant: this.tenantName,
        name: params.name,
        value: params.value,
        hosts: normalizeHosts(params.hosts),
      },
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    const secret = await this.parseOk(response, SecretResponseSchema);
    return { id: secret.id, name: secret.name };
  }

  async updateSecret(params: SandboxUpdateSecretParams): Promise<void> {
    const response = await this.request({
      bytes: undefined,
      authenticated: true,
      method: 'PATCH',
      path: `/v1/secrets/${encodeURIComponent(params.secretId)}`,
      json: { hosts: normalizeHosts(params.hosts), ...(params.value ? { value: params.value } : {}) },
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    await this.parseOk(response, SecretResponseSchema);
  }

  async deleteSecret(params: SandboxDeleteSecretParams): Promise<void> {
    const response = await this.request({
      json: undefined,
      bytes: undefined,
      authenticated: true,
      method: 'DELETE',
      path: `/v1/secrets/${encodeURIComponent(params.secretId)}`,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    if (!response.ok) {
      throw await this.toGatewayError(response);
    }
  }

  async exec(params: SandboxExecParams): Promise<ExecResult> {
    validateSandboxOwnedByTenant({ sandboxId: params.sandboxId, tenantName: this.tenantName });
    const timeoutSeconds = params.timeoutSeconds ?? this.defaultExecTimeoutSeconds;
    let response: Response;
    try {
      response = await this.request({
        bytes: undefined,
        authenticated: true,
        method: 'POST',
        path: `/v1/sandboxes/${encodeURIComponent(params.sandboxId)}/exec`,
        json: {
          command: params.command,
          cwd: params.cwd === undefined ? null : this.absolutePath(params.cwd),
          env: absolutizeRelativeExecEnv({ root: LAYOUT_ROOT, env: params.env ?? {} }),
          timeout_seconds: timeoutSeconds,
        },
        timeoutMs: (timeoutSeconds + CLIENT_TIMEOUT_BUFFER_SECONDS) * 1000,
      });
    } catch (error) {
      if (isTimeoutError(error instanceof Error ? error.cause : undefined)) {
        return { success: false, error: `Sandbox exec timed out after ${String(timeoutSeconds)}s` };
      }
      this.logger.error('Sandbox exec failed', { ...extractErrorLogFields(error), reportable_error: { error } });
      return { success: false, error: describeUnknownError(error) };
    }

    if (response.status === HTTP_NOT_FOUND) {
      throw new SandboxNotAvailableError(params.sandboxId);
    }
    try {
      const result = await this.parseOk(response, ExecResponseSchema);
      if (result.timed_out) {
        return { success: false, error: `Sandbox exec timed out after ${String(timeoutSeconds)}s` };
      }
      return { success: true, response: { exitCode: result.exit_code, result: result.output } };
    } catch (error) {
      this.logger.error('Sandbox exec failed', { ...extractErrorLogFields(error), reportable_error: { error } });
      return { success: false, error: describeUnknownError(error) };
    }
  }

  async downloadFile(params: { sandboxId: string; path: string }): Promise<Buffer> {
    validateSandboxOwnedByTenant({ sandboxId: params.sandboxId, tenantName: this.tenantName });
    const path = this.absolutePath(params.path);
    const response = await this.request({
      json: undefined,
      bytes: undefined,
      authenticated: true,
      method: 'GET',
      path: `/v1/sandboxes/${encodeURIComponent(params.sandboxId)}/files?${new URLSearchParams({ path }).toString()}`,
      timeoutMs: FILE_TIMEOUT_MS,
    });
    if (!response.ok) {
      const error = await this.toGatewayError(response);
      switch (error.code) {
        case 'file_not_found':
          throw new SandboxFileNotFoundError(params.path);
        case 'is_directory':
          throw new SandboxPathIsDirectoryError(params.path);
        case 'too_large':
          // The gateway reports no size; one byte over the limit is the tightest lower bound.
          throw new SandboxFileTooLargeError(
            params.path,
            this.fileMaxBytesForDownload + 1,
            this.fileMaxBytesForDownload,
          );
        case 'not_found':
          throw new SandboxNotAvailableError(params.sandboxId);
        default:
          throw error;
      }
    }
    const content = Buffer.from(await response.arrayBuffer());
    if (content.byteLength > this.fileMaxBytesForDownload) {
      throw new SandboxFileTooLargeError(params.path, content.byteLength, this.fileMaxBytesForDownload);
    }
    return content;
  }

  async uploadFile(params: { sandboxId: string; remotePath: string; content: Buffer }): Promise<void> {
    validateSandboxOwnedByTenant({ sandboxId: params.sandboxId, tenantName: this.tenantName });
    const path = this.absolutePath(params.remotePath);
    const response = await this.request({
      json: undefined,
      authenticated: true,
      method: 'PUT',
      path: `/v1/sandboxes/${encodeURIComponent(params.sandboxId)}/files?${new URLSearchParams({ path }).toString()}`,
      bytes: params.content,
      timeoutMs: FILE_TIMEOUT_MS,
    });
    if (response.ok) {
      return;
    }
    const error = await this.toGatewayError(response);
    if (error.code === 'too_large') {
      throw new SandboxFileTooLargeError(params.remotePath, params.content.byteLength, this.fileMaxBytesForDownload);
    }
    if (error.code === 'not_found') {
      throw new SandboxNotAvailableError(params.sandboxId);
    }
    throw error;
  }

  private async resolveNatsUrl(sandboxId: string): Promise<string> {
    validateSandboxOwnedByTenant({ sandboxId, tenantName: this.tenantName });
    const response = await this.request({
      json: undefined,
      bytes: undefined,
      authenticated: true,
      method: 'POST',
      path: `/v1/sandboxes/${encodeURIComponent(sandboxId)}/nats-token`,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    if (response.status === HTTP_NOT_FOUND) {
      throw new SandboxNotAvailableError(sandboxId);
    }
    return (await this.parseOk(response, NatsTokenResponseSchema)).url;
  }

  createCodeModeTransport(): CodeModeTransport {
    return new CodeModeNatsTransport({
      resolveHostUrl: sandboxId => this.resolveNatsUrl(sandboxId),
      sandboxClientNatsUrl: `ws://localhost:${String(DEFAULT_SANDBOX_NATS_WS_PORT)}`,
      logger: this.logger,
      mcpClientInstall: {
        remotePath: join('/opt', 'tf', 'mcp-client', 'mcp_client.py'),
        pathBinSymlink: join('/usr', 'local', 'bin', 'mcp-client'),
      },
    });
  }

  getAdditionalInstructions(): string | undefined {
    return undefined;
  }

  // Same image as Daytona, so the same absolute layout under /opt/tf.
  getToolResultDumpDir(): string {
    return join(LAYOUT_ROOT, 'tool-results');
  }

  getGitCredentialsPath(): string {
    return join(LAYOUT_ROOT, '.git-credentials');
  }

  getFileUploadsDir(): string {
    return join(LAYOUT_ROOT, 'uploads');
  }

  getSkillsDir(): string {
    return join(LAYOUT_ROOT, 'skills');
  }

  getSkillDownloaderPath(): string {
    return join(LAYOUT_ROOT, 'skill_downloader.py');
  }

  getArtifactTransferPath(): string {
    return join(LAYOUT_ROOT, 'artifact_transfer_v1.py');
  }

  getArtifactsDir(): string {
    return join(LAYOUT_ROOT, 'artifacts');
  }
}
