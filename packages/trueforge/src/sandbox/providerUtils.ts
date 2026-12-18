/** Sandbox provider construction + credential validation. */
import { Daytona, DaytonaError } from '@daytona/sdk';
import {
  assertSafeOutboundUrl,
  createDaytonaSandboxEnvironment,
  DaytonaSandboxProvider,
  MICROSANDBOX_INVALID_TENANT_CODE,
  MICROSANDBOX_INVALID_TENANT_MESSAGE,
  MicrosandboxGatewayError,
  MicrosandboxSandboxProvider,
  OutboundUrlBlockedError,
  TFYSandboxProvider,
  type DaytonaSandboxEnvironment,
  type SandboxBackendInfo,
  type SandboxBuild,
} from '@truefoundry/trueforge-core/core';
import type { Logger } from 'winston';
import configuration, { getTrueForgeAuthMode, TrueForgeAuthMode } from '../config';
import type { SandboxProviderRecord } from '../db/sandboxProviderStore';
import type { StoredSandboxEnvironmentManifest } from '../schemas/sandboxEnvironment';
import {
  toDaytonaSandboxProviderInput,
  toMicrosandboxSandboxProviderInput,
  type SandboxProviderTestResult,
  type SandboxStatus,
  type StoredSandboxProviderManifest,
} from '../schemas/sandboxProvider';
import { isSameGatewayUrl } from '../utils/gatewayUrl';

/** Bound Daytona RPCs so API requests and controller ticks cannot hang indefinitely. */
export const DAYTONA_RPC_TIMEOUT_MS = 5_000;

/**
 * Client-wide Daytona HTTP deadline. Unlocking this (any positive value) makes the SDK
 * extend only `executeCommand` / `codeRun` waits to command-timeout + 5s; other calls stay at 60s.
 */
export const DAYTONA_REQUEST_TIMEOUT_MS = 60_000;

/** Provider rejected the credentials (401 unauthorized); retrying the same key cannot succeed. */
function isDaytonaAuthError(error: unknown): boolean {
  return error instanceof DaytonaError && error.statusCode === 401;
}

export function isDaytonaPermissionError(error: unknown): boolean {
  return error instanceof DaytonaError && error.statusCode === 403;
}

/** Provider says the addressed resource (secret, snapshot, sandbox) does not exist. */
export function isSandboxProviderNotFoundError(error: unknown): boolean {
  if (error instanceof MicrosandboxGatewayError) {
    return error.status === 404;
  }
  return error instanceof DaytonaError && error.statusCode === 404;
}

/** Env-capable provider types (snapshot/image builds and org secrets); TFY and local skip environments. */
export function isEnvCapableProviderType(type: StoredSandboxProviderManifest['type'] | undefined): boolean {
  return type === 'daytona' || type === 'microsandbox';
}

function isInvalidTenantError(error: unknown): error is MicrosandboxGatewayError {
  return error instanceof MicrosandboxGatewayError && error.code === MICROSANDBOX_INVALID_TENANT_CODE;
}

/** The microsandbox gateway could not be reached (network failure or timeout). */
export class SandboxGatewayUnreachableError extends Error {
  constructor({ cause }: { cause: unknown }) {
    super('Sandbox gateway is not reachable', { cause });
    this.name = 'SandboxGatewayUnreachableError';
  }
}

const AUTH_REJECTED_MESSAGE = 'Sandbox provider rejected the API key — check the credentials';

/** The gateway's own message never reaches clients: the gateway is tenant-configured, so its text is untrusted. */
export function toSandboxGatewayRejectionMessage(error: MicrosandboxGatewayError): string {
  const code = /^[a-z0-9_]{1,64}$/.test(error.code) ? error.code : 'unknown';
  return `Sandbox gateway rejected the request (${code})`;
}

function getDaytonaAuthorizationErrorMessage(error: unknown): string | undefined {
  if (isDaytonaAuthError(error)) {
    return AUTH_REJECTED_MESSAGE;
  }
  if (isDaytonaPermissionError(error)) {
    return 'Sandbox provider denied access: the API key is missing required permissions';
  }
  return undefined;
}

/** Caller-actionable message for a provider credential/access failure of any provider type. */
export function getSandboxProviderAuthorizationErrorMessage(error: unknown): string | undefined {
  if (isInvalidTenantError(error)) {
    return MICROSANDBOX_INVALID_TENANT_MESSAGE;
  }
  if (error instanceof MicrosandboxGatewayError) {
    return error.status === 401 ? AUTH_REJECTED_MESSAGE : undefined;
  }
  if (error instanceof SandboxGatewayUnreachableError) {
    return error.message;
  }
  return getDaytonaAuthorizationErrorMessage(error);
}

/**
 * Provider failures that should fail a pending env-version build (no retry).
 * Authz and other 4xx client rejects (e.g. per-sandbox disk/cpu caps).
 * 429 is retryable. Snapshot-name 409 is handled in DaytonaProvider.build.
 */
export function getSandboxBuildFailureMessage(error: unknown): string | undefined {
  if (error instanceof MicrosandboxGatewayError) {
    return error.status >= 400 && error.status < 500 && error.status !== 429
      ? toSandboxGatewayRejectionMessage(error)
      : undefined;
  }
  const authorizationMessage = getDaytonaAuthorizationErrorMessage(error);
  if (authorizationMessage !== undefined) {
    return authorizationMessage;
  }
  if (!(error instanceof DaytonaError) || error.statusCode === undefined) {
    return undefined;
  }
  const { statusCode } = error;
  if (statusCode === 429) {
    return undefined;
  }
  if (statusCode >= 400 && statusCode < 500) {
    return error.message;
  }
  return undefined;
}

/** Configured tenant sandbox backends (not local fallback). */
export type ResolvedSandboxProvider = DaytonaSandboxProvider | MicrosandboxSandboxProvider | TFYSandboxProvider;

/** Map a ready env (external_ref + stored manifest) onto Daytona create/build input data. */
export function toSandboxEnvironment({
  external_ref,
  manifest,
  mounted_secrets,
}: {
  external_ref: string;
  manifest: StoredSandboxEnvironmentManifest;
  /** env var → Daytona org secret name for create mounts. */
  mounted_secrets?: Record<string, string>;
}): DaytonaSandboxEnvironment {
  return createDaytonaSandboxEnvironment({
    snapshot_ref: external_ref,
    resources: manifest.resources,
    ...(manifest.image ? { image: manifest.image } : {}),
    ...(manifest.environment_variables ? { environment_variables: manifest.environment_variables } : {}),
    ...(mounted_secrets ? { mounted_secrets } : {}),
    ...(manifest.networking
      ? {
          networking: {
            ...(manifest.networking.network_block_all
              ? { network_block_all: manifest.networking.network_block_all }
              : {}),
            ...(manifest.networking.domain_allow_list
              ? { domain_allow_list: manifest.networking.domain_allow_list }
              : {}),
            ...(manifest.networking.secrets ? { secrets: manifest.networking.secrets } : {}),
          },
        }
      : {}),
  });
}

/**
 * Builds the Daytona runtime provider for a stored Daytona manifest. No network I/O until a method is called.
 * Snapshot tips (ref + image) are create/build input data, not provider config.
 */
export function toDaytonaSandboxProvider({
  manifest,
  tenant_id,
  logger,
}: {
  manifest: StoredSandboxProviderManifest;
  tenant_id: string;
  logger: Logger;
}): DaytonaSandboxProvider {
  if (manifest.type !== 'daytona') {
    throw new Error('Daytona sandbox provider required');
  }
  const { apiKey, ...settings } = toDaytonaSandboxProviderInput(manifest);
  return new DaytonaSandboxProvider({
    client: new Daytona({ apiKey, requestTimeoutMs: DAYTONA_REQUEST_TIMEOUT_MS }),
    apiKey,
    ...settings,
    tenantName: tenant_id,
    fileMaxBytesForDownload: configuration.SANDBOX_FILE_MAX_BYTES_FOR_DOWNLOAD,
    logger,
  });
}

/** Builds the microsandbox runtime provider for a stored microsandbox manifest. No network I/O until a method is called. */
export function toMicrosandboxSandboxProvider({
  manifest,
  tenant_id,
  logger,
}: {
  manifest: StoredSandboxProviderManifest;
  tenant_id: string;
  logger: Logger;
}): MicrosandboxSandboxProvider {
  if (manifest.type !== 'microsandbox') {
    throw new Error('Microsandbox sandbox provider required');
  }
  return new MicrosandboxSandboxProvider({
    ...toMicrosandboxSandboxProviderInput(manifest),
    tenantName: tenant_id,
    fileMaxBytesForDownload: configuration.SANDBOX_FILE_MAX_BYTES_FOR_DOWNLOAD,
    logger,
  });
}

/** True when both manifests are microsandbox and point at different gateways: builds and secrets do not carry over. */
export function isMicrosandboxGatewayMove({
  previous,
  next,
}: {
  previous: StoredSandboxProviderManifest | undefined;
  next: StoredSandboxProviderManifest;
}): boolean {
  return (
    previous?.type === 'microsandbox' &&
    next.type === 'microsandbox' &&
    !isSameGatewayUrl({ left: previous.gateway_url, right: next.gateway_url })
  );
}

/**
 * Builds the runtime SandboxProvider for a store record. One switch on `manifest.type`.
 * No network I/O until a provider method is called.
 */
export function toSandboxProviderFromRecord({
  record,
  tenant_id,
  logger,
}: {
  record: SandboxProviderRecord;
  tenant_id: string;
  logger: Logger;
}): ResolvedSandboxProvider {
  switch (record.manifest.type) {
    case 'daytona':
      return toDaytonaSandboxProvider({
        manifest: record.manifest,
        tenant_id,
        logger,
      });
    case 'microsandbox':
      return toMicrosandboxSandboxProvider({ manifest: record.manifest, tenant_id, logger });
    case 'truefoundry':
      return new TFYSandboxProvider({
        serverUrl: record.manifest.server_url,
        natsBridgeUrl: record.manifest.nats_bridge_url,
        tenantName: tenant_id,
        fileMaxBytesForDownload: configuration.SANDBOX_FILE_MAX_BYTES_FOR_DOWNLOAD,
        defaultExecTimeoutMs: record.manifest.exec_timeout_ms,
        logger,
      });
  }
}

/** A local single-user server talks to a gateway on its own network; SSO-backed servers opt in explicitly. */
function allowsPrivateSandboxGateway(): boolean {
  return configuration.SANDBOX_GATEWAY_ALLOW_PRIVATE_NETWORK ?? getTrueForgeAuthMode() === TrueForgeAuthMode.Standalone;
}

/**
 * Credential/access probe via the provider's `validateAccess`; resolves to the backend the provider
 * reports, or null when it reports none.
 */
export async function validateSandboxProviderAccess({
  manifest,
  tenant_id,
  logger,
}: {
  manifest: StoredSandboxProviderManifest;
  tenant_id: string;
  logger: Logger;
}): Promise<SandboxBackendInfo | null> {
  switch (manifest.type) {
    case 'daytona': {
      const provider = toDaytonaSandboxProvider({ manifest, tenant_id, logger });
      return provider.validateAccess();
    }
    case 'microsandbox': {
      // The key and secret values go to this URL, so a shared server must not let tenants aim it at internal hosts.
      if (!allowsPrivateSandboxGateway()) {
        await assertSafeOutboundUrl(manifest.gateway_url, { enforce: true });
      }
      const provider = toMicrosandboxSandboxProvider({ manifest, tenant_id, logger });
      try {
        return await provider.validateAccess();
      } catch (error) {
        // Gateway 4xx answers (e.g. 401) surface as-is; 3xx, 5xx and transport failures mean the gateway is unusable.
        if (error instanceof MicrosandboxGatewayError && error.status >= 400 && error.status < 500) {
          throw error;
        }
        throw new SandboxGatewayUnreachableError({ cause: error });
      }
    }
    case 'truefoundry':
      return null;
  }
}

/**
 * Reports a failed access probe as a test result. A failure other than a rejected key (timeout, DNS, 5xx)
 * counts as unreachable, so the caller never sees the provider's raw message.
 */
export function toSandboxProviderTestResult(error: unknown): SandboxProviderTestResult {
  if (isInvalidTenantError(error)) {
    return { reachable: false, auth_ok: false, error_code: 'invalid_tenant' };
  }
  if (isDaytonaPermissionError(error)) {
    return { reachable: true, auth_ok: false, error_code: 'permission_denied' };
  }
  if (!(error instanceof SandboxGatewayUnreachableError) && getSandboxProviderAuthorizationErrorMessage(error)) {
    return { reachable: true, auth_ok: false, error_code: 'key_rejected' };
  }
  return { reachable: false, auth_ok: false, error_code: 'unreachable' };
}

/** Connection test for the settings UI: the same probe as a save, reported as a result instead of an error. */
export async function testSandboxProviderAccess({
  manifest,
  tenant_id,
  logger,
}: {
  manifest: StoredSandboxProviderManifest;
  tenant_id: string;
  logger: Logger;
}): Promise<SandboxProviderTestResult> {
  try {
    const backend = await validateSandboxProviderAccess({ manifest, tenant_id, logger });
    return { reachable: true, auth_ok: true, ...(backend === null ? {} : { backend }) };
  } catch (error) {
    // A blocked gateway URL is a configuration problem the caller can fix, not an outage: surface the reason.
    if (error instanceof OutboundUrlBlockedError) {
      throw error;
    }
    const result = toSandboxProviderTestResult(error);
    if (!result.reachable) {
      logger.warn('Sandbox provider connection test failed', {
        tenant_id,
        error_name: error instanceof Error ? error.name : 'UnknownError',
      });
    }
    return result;
  }
}

/** Maps a core `SandboxBuild` onto the persisted/wire status shape (metadata passes through). */
export function toSandboxStatus(build: SandboxBuild): SandboxStatus {
  return {
    status: build.status,
    status_reason: build.reason,
    build_metadata: build.metadata,
  };
}
