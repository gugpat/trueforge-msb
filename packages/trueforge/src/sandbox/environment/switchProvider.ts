import { MicrosandboxGatewayError, PromiseTimeoutError, withTimeout } from '@truefoundry/trueforge-core/core';
import { isDeepStrictEqual } from 'node:util';
import type { Logger } from 'winston';
import {
  SandboxEnvironmentVersionConflictError,
  type ISandboxEnvironmentStore,
  type SandboxEnvironmentWithVersion,
  type SyncedSandboxEnvironmentSecret,
} from '../../db/sandboxEnvironmentStore';
import type { ISandboxProviderStore, SandboxProviderRecord } from '../../db/sandboxProviderStore';
import type { StoredSandboxEnvironmentManifest } from '../../schemas/sandboxEnvironment';
import { isRedactedSecretValue } from '../../utils/secretRedaction';
import {
  DAYTONA_RPC_TIMEOUT_MS,
  isMicrosandboxGatewayMove,
  toSandboxProviderFromRecord,
  type ResolvedSandboxProvider,
} from '../providerUtils';
import { deleteSandboxEnvironmentSecrets, syncSandboxEnvironmentSecrets } from './syncSecrets';
import { buildNextVersion, isBuiltElsewhere, resolveSandboxEnvironmentIdentity } from './version';

const PROVIDER_SWITCH_SECRETS_FAILED_PREFIX = 'Secrets could not be created at the new sandbox provider';
const PROVIDER_SWITCH_REBASE_FAILED_REASON =
  'Environment could not be rebuilt at the new sandbox provider; save the environment again.';

/** Outcome of an environment saved or deleted while its rebase ran. */
const CHANGED_CONCURRENTLY = Symbol('changed concurrently');

/** A newer provider save replaced the provider this rebase targets; that save rebases the rest. */
export class SandboxProviderChangedError extends Error {
  constructor() {
    super('Sandbox provider changed during the rebase');
    this.name = 'SandboxProviderChangedError';
  }
}

export interface RebaseEnvironmentsResult {
  rebased: string[];
  /** `version` is the environment version left failed, so a later version hides the failure. */
  failed: { environment_id: string; reason: string; version: number }[];
}

/**
 * Log-safe error fields: the class name, plus status/code of a microsandbox gateway error
 * (directly or as the cause of a secret-sync wrapper). Never the message, which may carry
 * request details.
 */
export function rebaseErrorLogFields(error: unknown): {
  error_name: string;
  error_status?: number;
  error_code?: string;
} {
  const error_name = error instanceof Error ? error.name : 'UnknownError';
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const gateway =
    error instanceof MicrosandboxGatewayError ? error : cause instanceof MicrosandboxGatewayError ? cause : undefined;
  return gateway === undefined
    ? { error_name }
    : { error_name, error_status: gateway.status, error_code: gateway.code };
}

/** Lazily builds a provider once, so environments that need no work never construct one. */
function lazyProvider(build: () => ResolvedSandboxProvider): () => ResolvedSandboxProvider {
  let provider: ResolvedSandboxProvider | undefined;
  return () => {
    provider ??= build();
    return provider;
  };
}

/** Secrets are dropped from a failed version: the store requires a synced ref for every listed secret. */
function withoutSecrets(manifest: StoredSandboxEnvironmentManifest): StoredSandboxEnvironmentManifest {
  if (manifest.networking?.secrets === undefined) {
    return manifest;
  }
  return { ...manifest, networking: { ...manifest.networking, secrets: [] } };
}

/**
 * Rebases every active environment (including the reserved one) whose latest version was built
 * for a different provider than `next`: it gets a fresh pending version at the new provider and
 * its secrets are re-created there. Selection is by per-environment mismatch, not by "the type
 * just changed", so a re-save after a crash or a partial failure picks up the leftovers, and a
 * save with no mismatches does nothing. Remote calls run here, outside any DB transaction; the
 * build itself is left to the controller tick. One environment's failure never stops the others.
 *
 * A microsandbox version stamped with another gateway counts as built elsewhere: its build and
 * secrets live on that gateway.
 *
 * `previous` is the provider record replaced by this save. Old secrets are deleted through it only
 * when it is the provider an environment was built for; otherwise its old secrets are left behind.
 */
export async function rebaseEnvironmentsOnProviderSwitch<TTransaction>({
  deps,
  tenant_id,
  previous,
  next,
  logger,
}: {
  deps: {
    sandboxEnvironmentStore: ISandboxEnvironmentStore<TTransaction>;
    sandboxProviderStore: ISandboxProviderStore<TTransaction>;
  };
  tenant_id: string;
  previous: SandboxProviderRecord | undefined;
  next: SandboxProviderRecord;
  logger: Logger;
}): Promise<RebaseEnvironmentsResult> {
  const store = deps.sandboxEnvironmentStore;
  // Two saves can rebase at once; only the one whose provider is still stored may stamp environments.
  const ensureProviderCurrent = async (): Promise<void> => {
    const current = await deps.sandboxProviderStore.getSandboxProvider(tenant_id);
    if (!isDeepStrictEqual(current?.manifest, next.manifest)) {
      throw new SandboxProviderChangedError();
    }
  };
  const identity = resolveSandboxEnvironmentIdentity(next.manifest);
  const { data: environments } = await store.listEnvironments({ tenant_id, limit: undefined, page_token: undefined });
  const stale = environments.filter(loaded => isBuiltElsewhere({ manifest: loaded.version.manifest, identity }));

  const result: RebaseEnvironmentsResult = { rebased: [], failed: [] };
  if (stale.length === 0) {
    return result;
  }
  const nextProvider = lazyProvider(() => toSandboxProviderFromRecord({ record: next, tenant_id, logger }));
  // A moved gateway is a different provider for its old secrets, which only it can delete.
  const gatewayMoved = isMicrosandboxGatewayMove({ previous: previous?.manifest, next: next.manifest });
  const previousRecord = previous?.manifest.type === next.manifest.type && !gatewayMoved ? undefined : previous;
  const previousProvider =
    previousRecord === undefined
      ? undefined
      : lazyProvider(() => toSandboxProviderFromRecord({ record: previousRecord, tenant_id, logger }));
  const previousIdentity = previousRecord && resolveSandboxEnvironmentIdentity(previousRecord.manifest);
  // After one old-provider delete times out, the old provider counts as gone for the remaining environments.
  const oldProviderReachable = { value: true };

  for (const loaded of stale) {
    const environment_id = loaded.environment.id;
    await ensureProviderCurrent();
    try {
      const builtOnPrevious =
        previousIdentity !== undefined &&
        !isBuiltElsewhere({ manifest: loaded.version.manifest, identity: previousIdentity });
      const outcome = await rebaseEnvironment({
        store,
        loaded,
        previousProvider: builtOnPrevious ? previousProvider : undefined,
        oldProviderReachable,
        nextProvider,
        identity,
        ensureProviderCurrent,
        logger,
      });
      if (outcome === CHANGED_CONCURRENTLY) {
        logger.info('Sandbox environment changed during provider switch; left to the newer write', {
          environment_id,
        });
      } else if (outcome === undefined) {
        result.rebased.push(environment_id);
      } else {
        result.failed.push({ environment_id, ...outcome });
      }
    } catch (error) {
      if (error instanceof SandboxProviderChangedError) {
        throw error;
      }
      logger.error('Sandbox environment could not be rebased onto the new provider', {
        environment_id,
        ...rebaseErrorLogFields(error),
      });
      result.failed.push({
        environment_id,
        reason: PROVIDER_SWITCH_REBASE_FAILED_REASON,
        version: loaded.version.version,
      });
    }
  }
  return result;
}

/** The version lost secrets in a provider switch; rebuilding its stored manifest would ship without them. */
export function isProviderSwitchSecretsFailure(status_reason: string | null): status_reason is string {
  return status_reason?.startsWith(PROVIDER_SWITCH_SECRETS_FAILED_PREFIX) ?? false;
}

function secretsFailedReason(names: string[]): string {
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}` : names.join('');
  return `${PROVIDER_SWITCH_SECRETS_FAILED_PREFIX}; re-enter ${list} and save the environment again.`;
}

/**
 * Returns the failure reason and failed version when the environment ended `failed`,
 * CHANGED_CONCURRENTLY when a newer write won, otherwise undefined.
 */
async function rebaseEnvironment<TTransaction>({
  store,
  loaded,
  previousProvider,
  oldProviderReachable,
  nextProvider,
  identity,
  ensureProviderCurrent,
  logger,
}: {
  store: ISandboxEnvironmentStore<TTransaction>;
  loaded: SandboxEnvironmentWithVersion;
  previousProvider: (() => ResolvedSandboxProvider) | undefined;
  oldProviderReachable: { value: boolean };
  nextProvider: () => ResolvedSandboxProvider;
  identity: ReturnType<typeof resolveSandboxEnvironmentIdentity>;
  ensureProviderCurrent: () => Promise<void>;
  logger: Logger;
}): Promise<{ reason: string; version: number } | typeof CHANGED_CONCURRENTLY | undefined> {
  const { environment, version } = loaded;
  if (previousProvider === undefined) {
    logger.warn('Old sandbox provider is no longer configured; its secrets are left in place', {
      environment_id: environment.id,
    });
  } else if (oldProviderReachable.value) {
    const oldSecrets = await store.listSecretsByEnvironment({ environment_id: environment.id });
    try {
      // The provider save waits for this; a dead old gateway would otherwise hold it for 30 s per secret.
      await withTimeout(
        deleteSandboxEnvironmentSecrets({ secrets: oldSecrets, provider: previousProvider() }),
        DAYTONA_RPC_TIMEOUT_MS,
        'old sandbox provider secret delete',
      );
    } catch (error) {
      // Daytona deletes carry their own 5 s cap, which surfaces as the cause of a sync error.
      if (
        error instanceof PromiseTimeoutError ||
        (error instanceof Error && error.cause instanceof PromiseTimeoutError)
      ) {
        oldProviderReachable.value = false;
      }
      logger.warn('Old sandbox provider secrets could not be deleted during provider switch', {
        environment_id: environment.id,
        ...rebaseErrorLogFields(error),
      });
    }
  }

  const secrets = version.manifest.networking?.secrets ?? [];
  let synced_secrets: SyncedSandboxEnvironmentSecret[] | undefined;
  // Stored values are redacted placeholders in real stores, so they can never be re-created and
  // this branch is defensive: it only runs for a store that kept plaintext values.
  if (!secrets.some(secret => isRedactedSecretValue(secret.value))) {
    try {
      synced_secrets = await syncSandboxEnvironmentSecrets({
        secrets,
        previous: [],
        existing: [],
        provider: nextProvider(),
        description: `Secret value of environment ${environment.name}`,
      });
    } catch (error) {
      logger.warn('Sandbox environment secrets could not be created at the new provider', {
        environment_id: environment.id,
        ...rebaseErrorLogFields(error),
      });
      synced_secrets = undefined;
    }
  }

  try {
    await ensureProviderCurrent();
    if (synced_secrets !== undefined) {
      await writeRebasedVersion({
        store,
        loaded,
        identity,
        manifest: version.manifest,
        synced_secrets,
        failure: undefined,
      });
      return undefined;
    }
    // Written `failed` in the same upsert as the secret-less manifest, so the controller never
    // sees a buildable version without its secrets.
    const status_reason = secretsFailedReason(secrets.map(secret => secret.env));
    const written = await writeRebasedVersion({
      store,
      loaded,
      identity,
      manifest: withoutSecrets(version.manifest),
      synced_secrets: [],
      failure: status_reason,
    });
    return { reason: status_reason, version: written.version.version };
  } catch (error) {
    if (!(error instanceof SandboxEnvironmentVersionConflictError || error instanceof SandboxProviderChangedError)) {
      throw error;
    }
    // The secrets just created belong to no stored version now.
    try {
      await deleteSandboxEnvironmentSecrets({ secrets: synced_secrets ?? [], provider: nextProvider() });
    } catch (cleanupError) {
      logger.warn('Secrets created for a concurrently changed environment could not be deleted', {
        environment_id: environment.id,
        ...rebaseErrorLogFields(cleanupError),
      });
    }
    if (error instanceof SandboxProviderChangedError) {
      throw error;
    }
    return CHANGED_CONCURRENTLY;
  }
}

function writeRebasedVersion<TTransaction>({
  store,
  loaded,
  identity,
  manifest,
  synced_secrets,
  failure,
}: {
  store: ISandboxEnvironmentStore<TTransaction>;
  loaded: SandboxEnvironmentWithVersion;
  identity: ReturnType<typeof resolveSandboxEnvironmentIdentity>;
  manifest: StoredSandboxEnvironmentManifest;
  synced_secrets: SyncedSandboxEnvironmentSecret[];
  /** Status reason of a version written `failed`; undefined writes the usual `pending`. */
  failure: string | undefined;
}): Promise<SandboxEnvironmentWithVersion> {
  const { environment } = loaded;
  return store.upsertEnvironment({
    tenant_id: environment.tenant_id,
    name: environment.name,
    description: environment.description,
    created_by_subject: environment.created_by_subject,
    synced_secrets,
    buildVersion: ({ environment_id, existing_version, existing_manifest, existing_external_ref }) => {
      // A save, delete or delete-and-recreate since `loaded` was read wins; rebasing over it would undo it.
      if (environment_id !== environment.id || existing_version !== loaded.version.version) {
        return Promise.reject(
          new SandboxEnvironmentVersionConflictError({ environment_id, version: loaded.version.version }),
        );
      }
      return Promise.resolve({
        ...buildNextVersion({
          existing_version,
          ...(existing_manifest ? { previous_manifest: existing_manifest } : {}),
          ...(existing_external_ref ? { previous_external_ref: existing_external_ref } : {}),
          manifest,
          identity,
          force_new_external_ref: true,
        }),
        ...(failure === undefined ? {} : { status: 'failed' as const, status_reason: failure }),
        created_by_subject: environment.created_by_subject,
      });
    },
  });
}
