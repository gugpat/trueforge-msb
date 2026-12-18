import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const GatewayConfigSchema = z
  .object({
    api_key: z.string().min(32),
    listen_host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    // Origin only: NATS URLs are resolved against it with an absolute path, which would drop a base path.
    public_url: z.url({ protocol: /^https?$/ }).refine(url => URL.canParse(url) && new URL(url).pathname === '/'),
    tls_cert_file: z.string().min(1).nullable(),
    tls_key_file: z.string().min(1).nullable(),
    state_db_path: z.string().min(1),
    nats_port_range: z
      .object({ from: z.number().int().min(1).max(65535), to: z.number().int().min(1).max(65535) })
      .refine(range => range.from <= range.to),
    nats_token_ttl_seconds: z.number().int().positive(),
    file_max_bytes: z.number().int().positive(),
    reaper_interval_seconds: z.number().int().positive(),
    shutdown_timeout_seconds: z.number().int().min(1).max(120),
    // Whole image build (base pull, docker build, export); boxlite backend only.
    build_timeout_seconds: z.number().int().positive(),
    // Network for build script RUN steps; `default` gives them the host's network unfiltered.
    build_network: z.enum(['none', 'default']),
    backend: z.enum(['microsandbox', 'boxlite', 'fake']),
    // microsandbox's own `MSB_HOME`; the adapter deletes the plaintext exec.log files there.
    msb_home: z.string().min(1).nullable(),
    // BoxLite data directory; required only for the boxlite backend.
    boxlite_home: z.string().min(1).nullable(),
  })
  .superRefine((config, ctx) => {
    if (config.backend === 'boxlite' && config.boxlite_home === null) {
      ctx.addIssue({ code: 'custom', path: ['boxlite_home'], message: 'boxlite_home is required for boxlite' });
    }
    // Issues name the fields only; the configured paths never enter the message.
    if ((config.tls_cert_file === null) !== (config.tls_key_file === null)) {
      for (const path of ['tls_cert_file', 'tls_key_file']) {
        ctx.addIssue({ code: 'custom', path: [path], message: 'tls_cert_file and tls_key_file must be set together' });
      }
    }
  });
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;

// `msb_home` comes from microsandbox's own variables, not from an `MSB_GATEWAY_*` one.
type ConfigKey = Exclude<keyof GatewayConfig, 'msb_home'>;

const ENV_PREFIX = 'MSB_GATEWAY_';

const ENV_NAME_BY_KEY: Record<ConfigKey, string> = {
  api_key: 'API_KEY',
  listen_host: 'LISTEN_HOST',
  port: 'PORT',
  public_url: 'PUBLIC_URL',
  tls_cert_file: 'TLS_CERT_FILE',
  tls_key_file: 'TLS_KEY_FILE',
  state_db_path: 'STATE_DB',
  nats_port_range: 'NATS_PORT_RANGE',
  nats_token_ttl_seconds: 'NATS_TOKEN_TTL_SECONDS',
  file_max_bytes: 'FILE_MAX_BYTES',
  reaper_interval_seconds: 'REAPER_INTERVAL_SECONDS',
  shutdown_timeout_seconds: 'SHUTDOWN_TIMEOUT_SECONDS',
  build_timeout_seconds: 'BUILD_TIMEOUT_SECONDS',
  build_network: 'BUILD_NETWORK',
  backend: 'BACKEND',
  boxlite_home: 'BOXLITE_HOME',
};

const DEFAULTS = {
  listen_host: '0.0.0.0',
  port: 8443,
  tls_cert_file: null,
  tls_key_file: null,
  nats_port_range: '40000-40999',
  nats_token_ttl_seconds: 300,
  file_max_bytes: 26214400,
  reaper_interval_seconds: 30,
  shutdown_timeout_seconds: 25,
  build_timeout_seconds: 1800,
  build_network: 'none',
  backend: 'microsandbox',
};

const ENV_NAME_BY_FIELD = new Map(Object.entries(ENV_NAME_BY_KEY));

function envNameOf(field: string): string {
  if (field === 'msb_home') {
    return 'MSB_HOME';
  }
  return `${ENV_PREFIX}${ENV_NAME_BY_FIELD.get(field) ?? field}`;
}

function parseRange(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return raw;
  }
  const match = /^(\d+)-(\d+)$/.exec(raw);
  return match ? { from: Number(match[1]), to: Number(match[2]) } : raw;
}

function parseNumber(raw: unknown): unknown {
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
}

/** microsandbox's default home is `$HOME/.microsandbox` unless `MSB_HOME` overrides it. */
function msbHome(env: Record<string, string | undefined>): string | null {
  const explicit = env['MSB_HOME'];
  if (explicit !== undefined && explicit !== '') {
    return explicit;
  }
  const home = env['HOME'];
  return home === undefined || home === '' ? null : `${home}/.microsandbox`;
}

const API_KEY_ENV = `${ENV_PREFIX}API_KEY`;
const API_KEY_FILE_ENV = `${ENV_PREFIX}API_KEY_FILE`;

/**
 * The key comes from exactly one of `MSB_GATEWAY_API_KEY` (development) or `MSB_GATEWAY_API_KEY_FILE` (service: a
 * systemd credential, so the key never sits in any process environment). Problems name variables, never paths.
 */
function apiKeyFrom(env: Record<string, string | undefined>): {
  value: string | undefined;
  source: string;
  problems: string[];
} {
  const inline = env[API_KEY_ENV] === '' ? undefined : env[API_KEY_ENV];
  const file = env[API_KEY_FILE_ENV] === '' ? undefined : env[API_KEY_FILE_ENV];
  if (file === undefined) {
    return { value: inline, source: API_KEY_ENV, problems: [] };
  }
  if (inline !== undefined) {
    return { value: undefined, source: API_KEY_FILE_ENV, problems: [API_KEY_ENV, API_KEY_FILE_ENV] };
  }
  let content: string;
  try {
    content = readFileSync(file, 'utf8').trim();
  } catch {
    // No cause: the fs error carries the path.
    return { value: undefined, source: API_KEY_FILE_ENV, problems: [API_KEY_FILE_ENV] };
  }
  return content === ''
    ? { value: undefined, source: API_KEY_FILE_ENV, problems: [API_KEY_FILE_ENV] }
    : { value: content, source: API_KEY_FILE_ENV, problems: [] };
}

/** Throws naming the offending env variables, never their values. */
export function loadConfig(env: Record<string, string | undefined>): GatewayConfig {
  const read = (key: ConfigKey): unknown => {
    const raw = env[`${ENV_PREFIX}${ENV_NAME_BY_KEY[key]}`];
    return raw === undefined || raw === '' ? undefined : raw;
  };
  const pick = (key: keyof typeof DEFAULTS): unknown => read(key) ?? DEFAULTS[key];
  const apiKey = apiKeyFrom(env);

  const parsed = GatewayConfigSchema.safeParse({
    api_key: apiKey.value,
    listen_host: pick('listen_host'),
    port: parseNumber(pick('port')),
    public_url: read('public_url'),
    tls_cert_file: pick('tls_cert_file'),
    tls_key_file: pick('tls_key_file'),
    state_db_path: read('state_db_path'),
    nats_port_range: parseRange(pick('nats_port_range')),
    nats_token_ttl_seconds: parseNumber(pick('nats_token_ttl_seconds')),
    file_max_bytes: parseNumber(pick('file_max_bytes')),
    reaper_interval_seconds: parseNumber(pick('reaper_interval_seconds')),
    shutdown_timeout_seconds: parseNumber(pick('shutdown_timeout_seconds')),
    build_timeout_seconds: parseNumber(pick('build_timeout_seconds')),
    build_network: pick('build_network'),
    backend: pick('backend'),
    msb_home: msbHome(env),
    boxlite_home: read('boxlite_home') ?? null,
  });
  if (parsed.success && apiKey.problems.length === 0) {
    return parsed.data;
  }
  const issueNames = (parsed.success ? [] : parsed.error.issues).map(issue => {
    const field = String(issue.path[0] ?? '');
    return field === 'api_key' ? apiKey.source : envNameOf(field);
  });
  const names = [...new Set([...apiKey.problems, ...issueNames])];
  // No cause: zod issues must not carry configured values into logs.
  throw new Error(`Invalid gateway configuration: ${names.join(', ')}`);
}

/**
 * The only reader of process.env: the process entry point loads its configuration here.
 * An inline API key (development) is removed afterwards: microsandbox VM processes inherit the gateway environment.
 */
export function loadConfigFromProcess(): GatewayConfig {
  const config = loadConfig(process.env);
  Reflect.deleteProperty(process.env, API_KEY_ENV);
  return config;
}
