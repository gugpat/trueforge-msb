/**
 * Sandbox-provider domain + wire schemas: configured provider jsonb and OpenAPI
 * request/response shapes. Catalog file schemas live in sandboxCatalog.ts.
 *
 * Singleton per tenant — no identity `name` (unlike model providers / skills).
 *
 * Settings OpenAPI covers Daytona and microsandbox (`SandboxProviderManifest`).
 * Env-synthesized truefoundry records use `StoredSandboxProviderManifest` (store/runtime only).
 */
import { z } from '@hono/zod-openapi';
import type {
  DaytonaSandboxProviderOptions,
  MicrosandboxSandboxProviderOptions,
} from '@truefoundry/trueforge-core/core';

const DaytonaSandboxProviderAuthSchema = z
  .object({
    api_key: z
      .string()
      .min(1)
      .describe(
        'Daytona API key. Responses are redacted; on PUT, a real value sets/rotates and a redacted value keeps the stored key.',
      ),
  })
  .strict()
  .describe('Daytona authentication credentials.')
  .openapi('DaytonaSandboxProviderAuth');

/**
 * Daytona-backed sandbox provider config. Persisted as `sandbox_provider.manifest`.
 */
export const DaytonaSandboxProviderSchema = z
  .object({
    type: z.literal('daytona').describe('Daytona sandbox provider.'),
    auth: DaytonaSandboxProviderAuthSchema,
    exec_timeout_ms: z.number().int().positive().describe('Default sandbox command exec timeout in milliseconds.'),
    auto_stop_interval_in_minutes: z
      .number()
      .int()
      .nonnegative()
      .describe('Minutes of idle time before Daytona auto-stops the sandbox (0 disables).'),
    auto_archive_interval_in_minutes: z
      .number()
      .int()
      .nonnegative()
      .describe('Minutes before Daytona auto-archives the sandbox (0 disables).'),
    auto_delete_interval_in_minutes: z
      .number()
      .int()
      .nonnegative()
      .describe('Minutes before Daytona auto-deletes the sandbox (0 disables).'),
  })
  .strict()
  .openapi('DaytonaSandboxProvider');

/** Upper bound of the microsandbox gateway's exec timeout (3600 s). */
export const MICROSANDBOX_MAX_EXEC_TIMEOUT_MS = 3_600_000;

const MicrosandboxSandboxProviderAuthSchema = z
  .object({
    api_key: z
      .string()
      .min(1)
      .describe(
        'Microsandbox gateway API key. Responses are redacted; on PUT, a real value sets/rotates and a redacted value keeps the stored key.',
      ),
  })
  .strict()
  .describe('Microsandbox authentication credentials.')
  .openapi('MicrosandboxSandboxProviderAuth');

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Microsandbox-backed sandbox provider config. Persisted as `sandbox_provider.manifest`.
 */
export const MicrosandboxSandboxProviderSchema = z
  .object({
    type: z.literal('microsandbox').describe('Microsandbox sandbox provider.'),
    // The API key and secret values travel to the gateway, so plain http is only safe on this host.
    gateway_url: z
      .url({ protocol: /^https?$/ })
      .refine(
        url => {
          const parsed = URL.parse(url);
          return parsed !== null && (parsed.protocol === 'https:' || LOOPBACK_HOSTNAMES.has(parsed.hostname));
        },
        {
          message: 'gateway_url must use https (http is allowed only for localhost)',
        },
      )
      .describe('Base URL of the microsandbox gateway (https; http only for localhost).'),
    auth: MicrosandboxSandboxProviderAuthSchema,
    // The gateway accepts exec timeouts of 1..3600 seconds.
    exec_timeout_ms: z
      .number()
      .int()
      .positive()
      .max(MICROSANDBOX_MAX_EXEC_TIMEOUT_MS)
      .describe('Default sandbox command exec timeout in milliseconds.'),
    idle_timeout_minutes: z
      .number()
      .int()
      .nonnegative()
      .describe('Minutes of idle time before the sandbox is stopped (0 = never).'),
    max_duration_minutes: z.number().int().nonnegative().describe('Maximum sandbox lifetime in minutes (0 = never).'),
  })
  .strict()
  .openapi('MicrosandboxSandboxProvider');

export const SandboxProviderManifestSchema = z
  .discriminatedUnion('type', [DaytonaSandboxProviderSchema, MicrosandboxSandboxProviderSchema])
  .openapi('SandboxProviderManifest');

/**
 * TrueFoundry (on-prem) sandbox config — env-synthesized store records only.
 * Not registered in OpenAPI.
 */
export const TrueFoundrySandboxProviderSchema = z
  .object({
    type: z.literal('truefoundry').describe('TrueFoundry sandbox provider.'),
    server_url: z.string().min(1).describe('TFY sandbox HTTP server URL.'),
    nats_bridge_url: z.string().min(1).describe('Cluster-internal NATS WebSocket bridge URL.'),
    exec_timeout_ms: z.number().int().positive().describe('Default sandbox command exec timeout in milliseconds.'),
  })
  .strict();

/**
 * Store / runtime jsonb: Daytona / microsandbox settings rows plus env-synthesized truefoundry.
 * Not an OpenAPI component.
 */
export const StoredSandboxProviderManifestSchema = z.discriminatedUnion('type', [
  DaytonaSandboxProviderSchema,
  MicrosandboxSandboxProviderSchema,
  TrueFoundrySandboxProviderSchema,
]);

/** Named enum so the generated SDK exposes a reusable `SandboxBuildStatus` type. */
export const SandboxBuildStatusSchema = z
  .enum(['pending', 'ready', 'failed'])
  .describe('Current build status.')
  .openapi('SandboxBuildStatus');

/** Provider-specific opaque build metadata (string map), persisted alongside the status — not on the wire. */
export const SandboxBuildMetadataSchema = z
  .record(z.string(), z.string())
  .describe('Provider-specific build metadata (opaque string map).');

/** Build status persisted and refreshed on read (includes opaque metadata for the provider). */
export const SandboxStatusSchema = z
  .object({
    status: SandboxBuildStatusSchema,
    status_reason: z.string().nullable().describe('Human-readable detail for the current status; null when ready.'),
    build_metadata: SandboxBuildMetadataSchema.nullable().describe(
      'Provider-specific build metadata; null when the provider has none.',
    ),
  })
  .strict();

/** What a provider switch left behind; persisted by environment id, exposed by environment name. */
export const StoredSandboxProviderLastSwitchSchema = z
  .object({
    rebased: z.number().int().min(0),
    // `version` is absent on rows written before it was recorded.
    failed: z.array(
      z.object({ environment_id: z.string(), reason: z.string(), version: z.number().int().optional() }).strict(),
    ),
  })
  .strict();

export const SandboxProviderSwitchFailureSchema = z
  .object({
    environment_name: z.string().describe('Environment that could not be rebuilt at the new provider.'),
    reason: z.string().describe('Why the environment failed.'),
  })
  .strict()
  .openapi('SandboxProviderSwitchFailure');

export const SandboxProviderLastSwitchSchema = z
  .object({
    rebased: z.number().int().min(0).describe('Environments rebuilt at the new provider.'),
    failed: z
      .array(SandboxProviderSwitchFailureSchema)
      .describe('Environments that are still failed after the switch.'),
  })
  .strict()
  .openapi('SandboxProviderLastSwitch');

/** Settings wire item: nested provider manifest (build readiness lives on the default sandbox environment). */
export const ConfiguredSandboxProviderSchema = z
  .object({
    manifest: SandboxProviderManifestSchema,
    last_switch: SandboxProviderLastSwitchSchema.optional(),
  })
  .strict()
  .openapi('ConfiguredSandboxProvider');

export const UpdateSandboxProviderRequestSchema = z
  .object({
    manifest: SandboxProviderManifestSchema,
  })
  .strict()
  .openapi('UpdateSandboxProviderRequest');

export const GetSandboxProviderResponseSchema = z
  .object({
    data: ConfiguredSandboxProviderSchema,
  })
  .openapi('GetSandboxProviderResponse');

/** Machine-readable reason a connection test failed; never carries the provider's raw message. */
export const SandboxProviderTestErrorCodeSchema = z
  .enum(['unreachable', 'key_rejected', 'permission_denied', 'invalid_tenant'])
  .describe('Why the connection test failed.')
  .openapi('SandboxProviderTestErrorCode');

const SandboxProviderTestBackendSchema = z
  .object({
    name: z.string().describe('Backend engine, e.g. microsandbox or boxlite.'),
    version: z.string().describe('Version the backend reports.'),
  })
  .strict()
  .describe('Engine behind the provider endpoint; present only on success when the endpoint reports it.')
  .openapi('SandboxProviderTestBackend');

export const SandboxProviderTestResultSchema = z
  .object({
    reachable: z.boolean().describe('The provider answered.'),
    auth_ok: z.boolean().describe('The API key was accepted.'),
    error_code: SandboxProviderTestErrorCodeSchema.optional(),
    backend: SandboxProviderTestBackendSchema.optional(),
  })
  .strict()
  .openapi('SandboxProviderTestResult');

export const TestSandboxProviderResponseSchema = z
  .object({ data: SandboxProviderTestResultSchema })
  .openapi('TestSandboxProviderResponse');

/** Settings / OpenAPI — Daytona or microsandbox. */
export type SandboxProviderManifest = z.infer<typeof SandboxProviderManifestSchema>;
export type DaytonaSandboxProvider = z.infer<typeof DaytonaSandboxProviderSchema>;
/** Store/runtime jsonb — may be Daytona, microsandbox or env-synthesized truefoundry. */
export type StoredSandboxProviderManifest = z.infer<typeof StoredSandboxProviderManifestSchema>;
export type MicrosandboxSandboxProvider = z.infer<typeof MicrosandboxSandboxProviderSchema>;
export type TrueFoundrySandboxProvider = z.infer<typeof TrueFoundrySandboxProviderSchema>;
export type SandboxBuildStatus = z.infer<typeof SandboxBuildStatusSchema>;
export type SandboxBuildMetadata = z.infer<typeof SandboxBuildMetadataSchema>;
export type SandboxStatus = z.infer<typeof SandboxStatusSchema>;
export type ConfiguredSandboxProvider = z.infer<typeof ConfiguredSandboxProviderSchema>;
export type UpdateSandboxProviderRequest = z.infer<typeof UpdateSandboxProviderRequestSchema>;
export type SandboxProviderLastSwitch = z.infer<typeof SandboxProviderLastSwitchSchema>;
export type StoredSandboxProviderLastSwitch = z.infer<typeof StoredSandboxProviderLastSwitchSchema>;
export type TestSandboxProviderResponse = z.infer<typeof TestSandboxProviderResponseSchema>;
export type SandboxProviderTestResult = z.infer<typeof SandboxProviderTestResultSchema>;

/** Wire/persisted snake_case → Daytona client credentials + provider settings. */
export function toDaytonaSandboxProviderInput(manifest: DaytonaSandboxProvider): {
  apiKey: string;
} & Pick<
  DaytonaSandboxProviderOptions,
  'timeoutMs' | 'autoStopIntervalInMinutes' | 'autoArchiveIntervalInMinutes' | 'autoDeleteIntervalInMinutes'
> {
  return {
    apiKey: manifest.auth.api_key,
    timeoutMs: manifest.exec_timeout_ms,
    autoStopIntervalInMinutes: manifest.auto_stop_interval_in_minutes,
    autoArchiveIntervalInMinutes: manifest.auto_archive_interval_in_minutes,
    autoDeleteIntervalInMinutes: manifest.auto_delete_interval_in_minutes,
  };
}

/** Wire/persisted snake_case → microsandbox gateway client settings. */
export function toMicrosandboxSandboxProviderInput(
  manifest: MicrosandboxSandboxProvider,
): Omit<MicrosandboxSandboxProviderOptions, 'tenantName' | 'fileMaxBytesForDownload' | 'logger'> {
  return {
    gatewayUrl: manifest.gateway_url,
    apiKey: manifest.auth.api_key,
    timeoutMs: manifest.exec_timeout_ms,
    idleTimeoutMinutes: manifest.idle_timeout_minutes,
    maxDurationMinutes: manifest.max_duration_minutes,
  };
}
