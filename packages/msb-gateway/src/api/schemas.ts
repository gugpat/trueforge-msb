import { z } from 'zod';

export const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
// A Docker repository path component: built images are named `msb-gateway/<build_ref>`.
const BUILD_REF_PATTERN = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
// Docker resolves these spellings to the gateway's own built images, so a build could start from another tenant's.
const GATEWAY_IMAGE_PATTERN = /^(?:(?:index\.)?docker\.io\/)?msb-gateway\//;

const TenantSchema = z.string().regex(TENANT_PATTERN);
export const BuildRefSchema = z.string().max(128).regex(BUILD_REF_PATTERN);
const HOSTNAME_LABEL = /^[A-Za-z0-9-]{1,63}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// A real top-level label starts with a letter; every IPv4 spelling (dotted, single number, hex,
// octal) ends in a label starting with a digit.
const TOP_LEVEL_LABEL = /^[A-Za-z]/;

// Egress policy input: a bare hostname, or `*.` plus one (subdomain wildcard); never `*` alone,
// a scheme, a port, a path, or an IP address/CIDR (an allowed address would open host and LAN services).
export function isHostname(value: string): boolean {
  const name = value.startsWith('*.') ? value.slice(2) : value;
  const labels = name.split('.');
  return (
    name.length <= 253 && labels.every(label => HOSTNAME_LABEL.test(label)) && TOP_LEVEL_LABEL.test(labels.at(-1) ?? '')
  );
}

const HostnameSchema = z.string().refine(isHostname, 'invalid hostname');
const EnvNameSchema = z.string().regex(ENV_NAME_PATTERN);
const EnvMapSchema = z.record(
  EnvNameSchema,
  z.string().refine(value => !value.includes('\0'), 'NUL byte in value'),
);

export const CreateSandboxRequestSchema = z.object({
  tenant: TenantSchema,
  build_ref: BuildRefSchema,
  resources: z.object({
    cpu: z.number().int().positive().max(64),
    // The backends take whole MiB.
    memory_gib: z
      .number()
      .max(256)
      .refine(gib => Math.round(gib * 1024) >= 1, 'below 1 MiB'),
    disk_gib: z.number().positive().max(2048),
  }),
  environment_variables: EnvMapSchema,
  network: z.object({
    block_all: z.boolean(),
    allow_domains: z.array(HostnameSchema),
  }),
  // env variable name -> secret name
  mounted_secrets: z.record(EnvNameSchema, z.string()),
  // 0 = never
  idle_timeout_minutes: z.number().int().min(0),
  max_duration_minutes: z.number().int().min(0),
});
export type CreateSandboxRequest = z.infer<typeof CreateSandboxRequestSchema>;

export const CreateSandboxResponseSchema = z.object({ sandbox_id: z.string() });
export type CreateSandboxResponse = z.infer<typeof CreateSandboxResponseSchema>;

export const SandboxSchema = z.object({
  sandbox_id: z.string(),
  tenant: TenantSchema,
  state: z.enum(['running', 'stopped']),
  build_ref: BuildRefSchema,
  created_at: z.iso.datetime(),
  last_activity_at: z.iso.datetime(),
});
export type Sandbox = z.infer<typeof SandboxSchema>;

export const AbsolutePathSchema = z
  .string()
  .startsWith('/')
  .refine(path => !path.includes('\0'), 'NUL byte in path');

export const ExecRequestSchema = z.object({
  command: z.string().min(1),
  cwd: AbsolutePathSchema.nullable(),
  env: EnvMapSchema,
  timeout_seconds: z.number().int().min(1).max(3600),
});
export type ExecRequest = z.infer<typeof ExecRequestSchema>;

export const ExecResponseSchema = z.object({
  exit_code: z.number().int(),
  output: z.string(),
  timed_out: z.boolean(),
});
export type ExecResponse = z.infer<typeof ExecResponseSchema>;

export const CreateSecretRequestSchema = z.object({
  tenant: TenantSchema,
  name: z.string().min(1),
  value: z.string().min(1),
  hosts: z.array(HostnameSchema).min(1),
});
export type CreateSecretRequest = z.infer<typeof CreateSecretRequestSchema>;

export const UpdateSecretRequestSchema = z.object({
  hosts: z.array(HostnameSchema).min(1),
  value: z.string().min(1).optional(),
});
export type UpdateSecretRequest = z.infer<typeof UpdateSecretRequestSchema>;

export const SecretRefSchema = z.object({ id: z.string(), name: z.string() });
export type SecretRef = z.infer<typeof SecretRefSchema>;

export const BuildRequestSchema = z.object({
  tenant: TenantSchema,
  image_uri: z
    .string()
    .min(1)
    .refine(uri => !GATEWAY_IMAGE_PATTERN.test(uri), 'gateway image as base'),
  build_script: z.string().nullable(),
});
export type BuildRequest = z.infer<typeof BuildRequestSchema>;

export const BuildSchema = z.object({
  build_ref: BuildRefSchema,
  status: z.enum(['pending', 'building', 'ready', 'failed']),
  reason: z.string().nullable(),
});
export type Build = z.infer<typeof BuildSchema>;

export const NatsTokenResponseSchema = z.object({
  url: z.string(),
  expires_at: z.iso.datetime(),
});
export type NatsTokenResponse = z.infer<typeof NatsTokenResponseSchema>;

export const HealthSchema = z.object({
  status: z.literal('ok'),
  gateway_version: z.string(),
  backend: z.enum(['microsandbox', 'boxlite', 'fake']),
  backend_version: z.string(),
  // Same value as `backend_version`; kept so existing readers of the old field keep working.
  microsandbox_version: z.string(),
});
export type Health = z.infer<typeof HealthSchema>;

export const ErrorResponseSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
