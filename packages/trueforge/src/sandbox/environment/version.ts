/**
 * Versioning helpers for sandbox environments: stored manifest shape, diff,
 * and buildNextVersion (no DB writes — store create/update persist the row).
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isTrueFoundryModeEnabled } from '../../config';
import {
  RESERVED_SANDBOX_ENVIRONMENT_NAME,
  RESERVED_SANDBOX_ENVIRONMENT_RESOURCES,
  StoredSandboxEnvironmentManifestSchema,
  type SandboxEnvironmentIdentity,
  type SandboxEnvironmentManifest,
  type SandboxEnvironmentVersionStatus,
  type StoredSandboxEnvironmentManifest,
} from '../../schemas/sandboxEnvironment';
import { isSameGatewayUrl } from '../../utils/gatewayUrl';
import { resolveStoredSecretValue, toRedactedSecretValue } from '../../utils/secretRedaction';

/**
 * Stored identity for a tenant's sandbox provider. TrueFoundry mode always records
 * `type: 'truefoundry'` regardless of the provider backing it (e.g. Daytona).
 */
export function resolveSandboxEnvironmentIdentity(provider: {
  type: SandboxEnvironmentIdentity['sandbox_provider'];
  gateway_url?: string;
}): SandboxEnvironmentIdentity {
  return {
    type: isTrueFoundryModeEnabled() ? 'truefoundry' : provider.type,
    sandbox_provider: provider.type,
    ...(provider.type === 'microsandbox' && provider.gateway_url !== undefined
      ? { gateway_url: provider.gateway_url }
      : {}),
  };
}

/** The version was built for another provider or, for microsandbox, at another gateway. */
export function isBuiltElsewhere({
  manifest,
  identity,
}: {
  manifest: StoredSandboxEnvironmentManifest;
  identity: SandboxEnvironmentIdentity;
}): boolean {
  if (manifest.sandbox_provider !== identity.sandbox_provider) {
    return true;
  }
  return (
    manifest.gateway_url !== undefined &&
    identity.gateway_url !== undefined &&
    !isSameGatewayUrl({ left: manifest.gateway_url, right: identity.gateway_url })
  );
}

export interface ManifestDiff {
  build_changed: boolean;
  resources_changed: boolean;
}

/** Next version row fields (status/external_ref encode whether a future controller must build). */
export interface NextSandboxEnvironmentVersion {
  version: number;
  manifest: StoredSandboxEnvironmentManifest;
  status: SandboxEnvironmentVersionStatus;
  status_reason: string | null;
  external_ref: string;
}

/** Reserved platform env stored jsonb (platform image; no networking/secrets). */
export function reservedSandboxEnvironmentStoredManifest(
  identity: SandboxEnvironmentIdentity,
): StoredSandboxEnvironmentManifest {
  return StoredSandboxEnvironmentManifestSchema.parse({
    name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
    resources: RESERVED_SANDBOX_ENVIRONMENT_RESOURCES,
    ...identity,
  });
}

/** Merge redacted keep-as-is stand-ins with previously stored secret values (sandbox-provider style). */
export function resolveManifestSecrets({
  manifest,
  previous,
}: {
  manifest: SandboxEnvironmentManifest;
  previous?: StoredSandboxEnvironmentManifest;
}): SandboxEnvironmentManifest {
  const secrets = manifest.networking?.secrets;
  if (!secrets) {
    return manifest;
  }
  const previousByEnv = new Map((previous?.networking?.secrets ?? []).map(secret => [secret.env, secret.value]));
  return {
    ...manifest,
    networking: {
      ...manifest.networking,
      secrets: secrets.map(secret => ({
        ...secret,
        value: resolveStoredSecretValue({
          incoming: secret.value,
          existing: previousByEnv.get(secret.env),
        }),
      })),
    },
  };
}

/** Mask secret values for API responses. */
export function redactManifestSecrets(manifest: SandboxEnvironmentManifest): SandboxEnvironmentManifest {
  const secrets = manifest.networking?.secrets;
  if (!secrets) {
    return manifest;
  }
  return {
    ...manifest,
    networking: {
      ...manifest.networking,
      secrets: secrets.map(secret => ({
        ...secret,
        value: toRedactedSecretValue(secret.value),
      })),
    },
  };
}

/** Fill backend-only type/sandbox_provider for jsonb storage. */
export function toStoredManifest({
  manifest,
  identity,
}: {
  manifest: SandboxEnvironmentManifest;
  identity: SandboxEnvironmentIdentity;
}): StoredSandboxEnvironmentManifest {
  // A rebased manifest may still carry the old gateway stamp; only the identity decides it.
  const stored: StoredSandboxEnvironmentManifest = { ...manifest, ...identity };
  if (identity.gateway_url === undefined) {
    Reflect.deleteProperty(stored, 'gateway_url');
  }
  return stored;
}

export function diffManifest({
  previous,
  next,
}: {
  previous: StoredSandboxEnvironmentManifest | undefined;
  next: SandboxEnvironmentManifest;
}): ManifestDiff {
  return {
    build_changed: previous?.image?.build_script !== next.image?.build_script,
    resources_changed: previous === undefined || !isDeepStrictEqual(previous.resources, next.resources),
  };
}

/** Opaque Daytona snapshot name for an environment version. */
export function newExternalRef(): string {
  return `trueforge-${randomUUID()}`;
}

/** Next version row fields (no insert). */
export function buildNextVersion({
  existing_version,
  previous_manifest,
  previous_external_ref,
  manifest,
  identity,
  force_new_external_ref,
}: {
  existing_version?: number;
  previous_manifest?: StoredSandboxEnvironmentManifest;
  previous_external_ref?: string;
  manifest: SandboxEnvironmentManifest;
  identity: SandboxEnvironmentIdentity;
  /** A sandbox provider switch: the old ref names an artifact at the old provider. */
  force_new_external_ref: boolean;
}): NextSandboxEnvironmentVersion {
  const diff = diffManifest({ previous: previous_manifest, next: manifest });
  // Daytona bakes cpu/memory/disk into the snapshot; resource or build changes need a new ref.
  // Env vars / networking apply at create time and can reuse previous_external_ref.
  const needs_snapshot =
    force_new_external_ref || !previous_external_ref || diff.build_changed || diff.resources_changed;

  const resolved = resolveManifestSecrets({
    manifest,
    ...(previous_manifest ? { previous: previous_manifest } : {}),
  });

  // Always `pending` until a future controller activates (or fails) the version.
  return {
    version: (existing_version ?? 0) + 1,
    manifest: toStoredManifest({ manifest: resolved, identity }),
    status: 'pending',
    status_reason: null,
    external_ref: needs_snapshot ? newExternalRef() : previous_external_ref,
  };
}
