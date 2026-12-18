import type { SandboxProvider } from '@truefoundry/trueforge-core/core';
import { withTimeout } from '@truefoundry/trueforge-core/core';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { SandboxEnvironmentSecretRecord, SyncedSandboxEnvironmentSecret } from '../../db/sandboxEnvironmentStore';
import type { SandboxEnvironmentSecret } from '../../schemas/sandboxEnvironment';
import { isRedactedSecretValue, MissingStoredSecretError } from '../../utils/secretRedaction';
import { DAYTONA_RPC_TIMEOUT_MS, isSandboxProviderNotFoundError } from '../providerUtils';

export class SandboxEnvironmentSecretSyncError extends Error {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = 'SandboxEnvironmentSecretSyncError';
  }
}

/** Microsandbox bounds its own control calls at 30s; the 5s Daytona cap would abandon secrets the gateway still creates. */
function withSecretRpcTimeout<T>({
  provider,
  operation,
  label,
}: {
  provider: SandboxProvider<unknown>;
  operation: Promise<T>;
  label: string;
}): Promise<T> {
  return provider.type === 'microsandbox' ? operation : withTimeout(operation, DAYTONA_RPC_TIMEOUT_MS, label);
}

async function withSecretSyncError<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    throw new SandboxEnvironmentSecretSyncError(
      error instanceof Error ? error.message : 'Sandbox environment secret sync failed',
      { cause: error },
    );
  }
}

export async function deleteSandboxEnvironmentSecrets({
  secrets,
  provider,
}: {
  secrets: Pick<SandboxEnvironmentSecretRecord, 'external_secret_id'>[];
  provider: SandboxProvider<unknown>;
}): Promise<void> {
  // Providers without environments have no org-secret surface.
  if (!provider.envSupported) {
    return;
  }
  for (const secret of secrets) {
    try {
      await withSecretSyncError(
        withSecretRpcTimeout({
          provider,
          operation: provider.deleteSecret({ secretId: secret.external_secret_id }),
          label: 'sandbox environment secret delete',
        }),
      );
    } catch (error) {
      if (error instanceof SandboxEnvironmentSecretSyncError && isSandboxProviderNotFoundError(error.cause)) {
        continue;
      }
      throw error;
    }
  }
}

/** Sync provider org secrets from in-memory PUT values before the environment upsert. */
export async function syncSandboxEnvironmentSecrets({
  secrets,
  previous,
  existing,
  provider,
  description,
}: {
  secrets: SandboxEnvironmentSecret[];
  previous: SandboxEnvironmentSecret[];
  existing: SandboxEnvironmentSecretRecord[];
  provider: SandboxProvider<unknown>;
  description: string;
}): Promise<SyncedSandboxEnvironmentSecret[]> {
  // Providers without environments have no org-secret surface (e.g. TFY on-prem).
  if (!provider.envSupported) {
    return [];
  }
  const desiredNames = new Set(secrets.map(secret => secret.env));
  const previousByName = new Map(previous.map(secret => [secret.env, secret]));
  const byName = new Map(existing.map(row => [row.secret_name, row]));
  const synced: SyncedSandboxEnvironmentSecret[] = [];

  for (const secret of secrets) {
    const row = byName.get(secret.env);
    if (row !== undefined) {
      const valueChanged = !isRedactedSecretValue(secret.value);
      const hostsChanged = !isDeepStrictEqual(previousByName.get(secret.env)?.hosts, secret.hosts);
      if (valueChanged || hostsChanged) {
        await withSecretSyncError(
          withSecretRpcTimeout({
            provider,
            operation: provider.updateSecret({
              secretId: row.external_secret_id,
              hosts: secret.hosts,
              ...(valueChanged ? { value: secret.value } : {}),
            }),
            label: 'sandbox environment secret update',
          }),
        );
      }
      synced.push({
        secret_name: secret.env,
        external_secret_name: row.external_secret_name,
        external_secret_id: row.external_secret_id,
      });
      continue;
    }

    if (isRedactedSecretValue(secret.value)) {
      throw new MissingStoredSecretError();
    }
    const name = `trueforge-${randomUUID()}`;
    const created = await withSecretSyncError(
      withSecretRpcTimeout({
        provider,
        operation: provider.createSecret({
          name,
          value: secret.value,
          description,
          hosts: secret.hosts,
        }),
        label: 'sandbox environment secret create',
      }),
    );
    synced.push({
      secret_name: secret.env,
      external_secret_name: name,
      external_secret_id: created.id,
    });
  }

  const removed = existing.filter(row => !desiredNames.has(row.secret_name));
  await deleteSandboxEnvironmentSecrets({ secrets: removed, provider });

  return synced;
}
