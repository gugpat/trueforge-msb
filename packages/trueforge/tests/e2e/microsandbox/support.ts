import { toolResultResponse } from '@truefoundry/trueforge-core/core/mcp/IMCPServer';
import { defineTool, LocalToolMCP, type ToolDefinition } from '@truefoundry/trueforge-core/core/mcp/LocalToolMCP';
import { CodeModeDispatcher } from '@truefoundry/trueforge-core/core/sandbox/codeMode/CodeModeDispatcher';
import type { CodeModeTransport } from '@truefoundry/trueforge-core/core/sandbox/codeMode/CodeModeTransport';
import {
  createDaytonaSandboxEnvironment,
  type DaytonaSandboxEnvironment,
  type DaytonaSandboxEnvironmentOptions,
} from '@truefoundry/trueforge-core/core/sandbox/provider/DaytonaSandboxEnvironment';
import {
  MicrosandboxGatewayError,
  MicrosandboxSandboxProvider,
} from '@truefoundry/trueforge-core/core/sandbox/provider/MicrosandboxProvider';
import { NOOP_AGENT_TRACING } from '@truefoundry/trueforge-core/core/tracing/NoopAgentTracing';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Writable } from 'node:stream';
import winston from 'winston';
import { z } from 'zod';
import { createHostInspector, e2eBackend, shellQuote, type E2eBackend, type HostInspector } from './hostInspector';

const REQUIRED_ENV = ['MSB_E2E_GATEWAY_URL', 'MSB_E2E_API_KEY', 'MSB_E2E_SSH', 'NODE_EXTRA_CA_CERTS'] as const;
const DEFAULT_MSB_HOME = '/var/lib/msb-gateway-home/.microsandbox';
const BOXLITE_HOME_ENV = 'MSB_GATEWAY_BOXLITE_HOME';

export const E2E_TENANT = 'e2e';
// One fixed build per tenant: the gateway has no delete route for builds, so every run reuses it.
const E2E_BUILD_REF = 'trueforge-e2e';
const BUILD_POLL_MS = 5_000;
const BUILD_TIMEOUT_MS = 20 * 60 * 1000;
const FILE_MAX_BYTES = 25 * 1024 * 1024;
const EXEC_TIMEOUT_MS = 120_000;
const MINUTE_MS = 60_000;

/** Gateway reaper interval as deployed (`MSB_GATEWAY_REAPER_INTERVAL_SECONDS` default). */
export const REAPER_INTERVAL_MS = 30_000;
/** Gateway NATS token lifetime as deployed (`MSB_GATEWAY_NATS_TOKEN_TTL_SECONDS` default). */
export const NATS_TOKEN_TTL_MS = 300_000;

export interface E2eConfig {
  gatewayUrl: string;
  apiKey: string;
  /** argv prefix that runs `bash -s` as root on the msb host (locally `sudo -n`, remotely `ssh … sudo -n`). */
  hostPrefix: string[];
  /** Data directory of the backend on the host: `$MSB_HOME` in host scripts, searched for plaintext secrets. */
  msbHome: string;
  backend: E2eBackend;
}

/** Fails loudly, naming every missing variable: this suite never skips silently. */
export function requireE2eConfig(env: Record<string, string | undefined> = process.env): E2eConfig {
  const missing = REQUIRED_ENV.filter(name => (env[name] ?? '') === '');
  if (missing.length > 0) {
    throw new Error(`msb E2E suite needs these environment variables: ${missing.join(', ')}`);
  }
  // BoxLite keeps its data elsewhere; the suites search whichever directory the chosen backend uses.
  const backend = e2eBackend(env);
  const boxliteHome = env[BOXLITE_HOME_ENV] ?? '';
  if (backend === 'boxlite' && boxliteHome === '') {
    throw new Error(`MSB_E2E_BACKEND=boxlite needs ${BOXLITE_HOME_ENV}`);
  }
  return {
    gatewayUrl: (env['MSB_E2E_GATEWAY_URL'] ?? '').replace(/\/+$/, ''),
    apiKey: env['MSB_E2E_API_KEY'] ?? '',
    hostPrefix: (env['MSB_E2E_SSH'] ?? '').split(/\s+/).filter(part => part.length > 0),
    backend,
    msbHome: backend === 'boxlite' ? boxliteHome : (env['MSB_E2E_MSB_HOME'] ?? DEFAULT_MSB_HOME),
  };
}

/** A sentinel value only this run uses; it marks every place a secret could leak to. */
export function newSentinel(): string {
  return `E2ESENTINEL-${randomBytes(12).toString('hex')}`;
}

export function memoryLogger(): { logger: winston.Logger; lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      lines.push(chunk.toString());
      callback();
    },
  });
  const logger = winston.createLogger({
    level: 'debug',
    format: winston.format.json(),
    transports: [new winston.transports.Stream({ stream })],
  });
  return { logger, lines };
}

export function createProvider(params: {
  config: E2eConfig;
  logger: winston.Logger;
  idleTimeoutMinutes: number;
  maxDurationMinutes: number;
}): MicrosandboxSandboxProvider {
  return new MicrosandboxSandboxProvider({
    gatewayUrl: params.config.gatewayUrl,
    apiKey: params.config.apiKey,
    tenantName: E2E_TENANT,
    timeoutMs: EXEC_TIMEOUT_MS,
    idleTimeoutMinutes: params.idleTimeoutMinutes,
    maxDurationMinutes: params.maxDurationMinutes,
    fileMaxBytesForDownload: FILE_MAX_BYTES,
    logger: params.logger,
  });
}

export function e2eEnvironment(
  overrides: Pick<DaytonaSandboxEnvironmentOptions, 'networking' | 'mounted_secrets'> = {},
): DaytonaSandboxEnvironment {
  return createDaytonaSandboxEnvironment({
    snapshot_ref: E2E_BUILD_REF,
    resources: { cpu: 1, memory: 1, disk: 3 },
    ...overrides,
  });
}

/** Registers the fixed build (no-op once ready) and waits until it is ready. */
export async function ensureBuildReady(provider: MicrosandboxSandboxProvider): Promise<void> {
  const environment = e2eEnvironment();
  let build = await provider.build(environment);
  const deadline = Date.now() + BUILD_TIMEOUT_MS;
  while (build.status === 'pending' && Date.now() < deadline) {
    await sleep(BUILD_POLL_MS);
    build = await provider.getBuildStatus(environment);
  }
  if (build.status !== 'ready') {
    throw new Error(`E2E build ${E2E_BUILD_REF} is ${build.status}: ${build.reason ?? 'no reason'}`);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function eventually<T>(params: {
  probe: () => Promise<T>;
  until: (value: T) => boolean;
  timeoutMs: number;
  intervalMs?: number;
}): Promise<T> {
  const deadline = Date.now() + params.timeoutMs;
  for (;;) {
    const value = await params.probe();
    if (params.until(value) || Date.now() > deadline) {
      return value;
    }
    await sleep(params.intervalMs ?? 2_000);
  }
}

/** Waits until a limit counted in whole minutes plus reaper ticks has surely passed since `since`. */
export function reaperDeadline(params: { since: number; limitMinutes: number; ticks: number }): number {
  return params.since + params.limitMinutes * MINUTE_MS + params.ticks * REAPER_INTERVAL_MS;
}

export async function execOk(
  provider: MicrosandboxSandboxProvider,
  params: { sandboxId: string; command: string; cwd?: string; env?: Record<string, string> },
): Promise<{ exitCode: number; output: string }> {
  const result = await provider.exec({ ...params, timeoutSeconds: 60 });
  if (!result.success) {
    throw new Error(`exec failed: ${result.error}`);
  }
  return { exitCode: result.response.exitCode, output: result.response.result };
}

const SandboxStateSchema = z.object({ state: z.enum(['running', 'stopped']) });
const NatsTokenSchema = z.object({ url: z.string(), expires_at: z.string() });

/** Gateway routes the provider does not expose (state, delete, raw NATS tokens). */
export class GatewayAdmin {
  private readonly config: E2eConfig;

  constructor(config: E2eConfig) {
    this.config = config;
  }

  private fetch(method: 'GET' | 'POST' | 'DELETE', path: string): Promise<Response> {
    return fetch(`${this.config.gatewayUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
      signal: AbortSignal.timeout(60_000),
    });
  }

  /** `undefined` when the gateway answers 404 (sandbox gone). */
  async sandboxState(sandboxId: string): Promise<'running' | 'stopped' | undefined> {
    const response = await this.fetch('GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
    if (response.status === 404) {
      return undefined;
    }
    if (!response.ok) {
      throw new Error(`GET sandbox answered ${String(response.status)}`);
    }
    return SandboxStateSchema.parse(await response.json()).state;
  }

  /** Idempotent: a sandbox that is already gone counts as deleted. */
  async deleteSandbox(sandboxId: string): Promise<void> {
    const response = await this.fetch('DELETE', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
    if (!response.ok && response.status !== 404) {
      throw new Error(`DELETE sandbox answered ${String(response.status)}`);
    }
  }

  /** Waits until /healthz answers 200, e.g. after a host step restarted the gateway. */
  async waitHealthy(timeoutMs = 3 * 60_000): Promise<void> {
    const healthy = await eventually({
      probe: () =>
        fetch(`${this.config.gatewayUrl}/healthz`, { signal: AbortSignal.timeout(10_000) }).then(
          response => response.ok,
          () => false,
        ),
      until: ok => ok,
      timeoutMs,
    });
    if (!healthy) {
      throw new Error('gateway did not become healthy');
    }
  }

  async issueNatsUrl(sandboxId: string): Promise<{ url: string; expiresAt: number }> {
    const response = await this.fetch('POST', `/v1/sandboxes/${encodeURIComponent(sandboxId)}/nats-token`);
    if (!response.ok) {
      throw new Error(`POST nats-token answered ${String(response.status)}`);
    }
    const token = NatsTokenSchema.parse(await response.json());
    return { url: token.url, expiresAt: Date.parse(token.expires_at) };
  }
}

/** Tracks what a test file creates so `afterAll` removes it even after a failure. */
export class E2eResources {
  private readonly sandboxes = new Set<string>();
  private readonly secrets = new Set<string>();
  private readonly transports = new Set<CodeModeTransport>();

  async createSandbox(provider: MicrosandboxSandboxProvider, environment: DaytonaSandboxEnvironment): Promise<string> {
    const { sandboxId } = await provider.createSandbox(environment);
    this.sandboxes.add(sandboxId);
    return sandboxId;
  }

  async createSecret(
    provider: MicrosandboxSandboxProvider,
    params: { name: string; value: string; hosts: string[] },
  ): Promise<string> {
    const { id } = await provider.createSecret({ ...params, description: 'msb E2E' });
    this.secrets.add(id);
    return id;
  }

  transport(provider: MicrosandboxSandboxProvider): CodeModeTransport {
    const transport = provider.createCodeModeTransport();
    this.transports.add(transport);
    return transport;
  }

  async releaseSandbox(admin: GatewayAdmin, sandboxId: string): Promise<void> {
    await admin.deleteSandbox(sandboxId);
    this.sandboxes.delete(sandboxId);
  }

  async releaseSecret(provider: MicrosandboxSandboxProvider, secretId: string): Promise<void> {
    try {
      await provider.deleteSecret({ secretId });
    } catch (error) {
      if (!(error instanceof MicrosandboxGatewayError && error.status === 404)) {
        throw error;
      }
    }
    this.secrets.delete(secretId);
  }

  /** Runs every step and reports all failures together. */
  async releaseAll(params: { provider: MicrosandboxSandboxProvider; admin: GatewayAdmin }): Promise<void> {
    const failures: unknown[] = [];
    for (const transport of this.transports) {
      await transport.stop().catch((error: unknown) => failures.push(error));
    }
    this.transports.clear();
    for (const sandboxId of [...this.sandboxes]) {
      await this.releaseSandbox(params.admin, sandboxId).catch((error: unknown) => failures.push(error));
    }
    for (const secretId of [...this.secrets]) {
      await this.releaseSecret(params.provider, secretId).catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `E2E cleanup failed in ${String(failures.length)} step(s)`);
    }
  }
}

const HOST_COMMAND_TIMEOUT_MS = 120_000;

/** Runs a bash script as root on the msb host through `MSB_E2E_SSH`; the script travels on stdin. */
export function hostRun(
  config: E2eConfig,
  script: string,
  timeoutMs: number = HOST_COMMAND_TIMEOUT_MS,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const [command, ...args] = config.hostPrefix;
  if (command === undefined) {
    return Promise.reject(new Error('MSB_E2E_SSH is empty'));
  }
  return new Promise((resolve, reject) => {
    // The API key stays in this process; host commands never need it.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'MSB_E2E_API_KEY'));
    const child = spawn(command, [...args, 'bash', '-s'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // A hung host command (e.g. ssh waiting on the network) fails the test instead of outliving it.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`host command timed out after ${String(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(`set -uo pipefail\nMSB_HOME=${shellQuote(config.msbHome)}\n${script}\n`);
  });
}

/** The host inspector for the backend chosen by `MSB_E2E_BACKEND`. */
export function hostInspector(config: E2eConfig): HostInspector {
  return createHostInspector({
    backend: config.backend,
    run: (script, timeoutMs) => hostRun(config, script, timeoutMs),
  });
}

/** HTTP status of a WebSocket handshake against a gateway NATS URL (101 = proxied to NATS). */
export function wsHandshakeStatus(url: string): Promise<number> {
  const target = new URL(url.replace(/^wss:/, 'https:'));
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      host: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      timeout: 30_000,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    request.once('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    request.once('response', response => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.once('timeout', () => {
      request.destroy(new Error('WebSocket handshake timed out'));
    });
    request.once('error', reject);
    request.end();
  });
}

export const PING_SERVER = 'e2e';

/** One read-only tool the guest calls through the Code Mode bridge. */
class E2ePingTools extends LocalToolMCP {
  readonly name = PING_SERVER;
  readonly displayName = 'E2E ping';

  constructor() {
    super({ tracing: NOOP_AGENT_TRACING });
  }

  private readonly tools: ToolDefinition[] = [
    {
      ...defineTool({
        name: 'ping',
        description: 'Answers pong.',
        schema: z.object({}).strict(),
        handler: () => Promise.resolve(toolResultResponse({ text: JSON.stringify({ pong: true }) })),
      }),
      annotations: { readOnlyHint: true },
    },
  ];

  protected getTools(): ToolDefinition[] {
    return this.tools;
  }
}

export function pingDispatcher(logger: winston.Logger): CodeModeDispatcher {
  return new CodeModeDispatcher({ toolSets: [new E2ePingTools()], approvalsEnabled: false, logger });
}

/** Writes the Code Mode MCP client into the sandbox, as Sandbox init does. */
export async function installMcpClient(params: {
  provider: MicrosandboxSandboxProvider;
  transport: CodeModeTransport;
  sandboxId: string;
}): Promise<string> {
  const install = params.transport.getClientInstall({ sandboxId: params.sandboxId });
  await params.provider.uploadFile({
    sandboxId: params.sandboxId,
    remotePath: install.remotePath,
    content: Buffer.from(install.content),
  });
  return install.remotePath;
}

/**
 * Starts (or reuses) the transport session and calls the ping tool from inside the guest, so the
 * request crosses guest NATS, the gateway WebSocket proxy and the transport's subscription.
 */
export async function pingThroughGuest(params: {
  provider: MicrosandboxSandboxProvider;
  transport: CodeModeTransport;
  dispatcher: CodeModeDispatcher;
  sandboxId: string;
  clientPath: string;
}): Promise<string> {
  const { env } = await params.transport.start({
    codeModeDispatcher: params.dispatcher,
    sandboxId: params.sandboxId,
    requestTimeoutSeconds: 20,
  });
  const servers = Buffer.from(JSON.stringify({ [PING_SERVER]: { allowed_tools: ['ping'] } })).toString('base64');
  const result = await execOk(params.provider, {
    sandboxId: params.sandboxId,
    command: `python3 ${shellQuote(params.clientPath)} call-tool ${PING_SERVER} ping '{}' 2>&1`,
    env: { ...env, TFY_MCP_SERVERS: servers },
  });
  return result.output;
}

/** Retries until the guest's ping round-trips; returns the last output for the assertion message. */
export function pingEventually(
  params: Parameters<typeof pingThroughGuest>[0] & { timeoutMs: number },
): Promise<string> {
  return eventually({
    probe: () => pingThroughGuest(params).catch((error: unknown) => `error: ${String(error)}`),
    until: output => output.includes('"pong": true'),
    timeoutMs: params.timeoutMs,
    intervalMs: 3_000,
  });
}
