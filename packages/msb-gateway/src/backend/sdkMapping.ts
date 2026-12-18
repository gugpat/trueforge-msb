import type { NetworkPolicy, Rule, SandboxStatus } from 'microsandbox';
import { BackendFileError, type BackendSandboxSpec, type BackendSandboxState } from './SandboxBackend';

/** Label that marks a VM as the gateway's; `list()` only reports VMs carrying it. */
export const OWNER_LABEL = { owner: 'msb-gateway' } as const satisfies Record<string, string>;

const HTTPS_PORT = 443;

/** Everything the adapter feeds into `Sandbox.builder(name)`; plain data so it is testable without the SDK. */
export interface SdkCreateOptions {
  name: string;
  image: string;
  cpus: number;
  memory_mib: number;
  env: Record<string, string>;
  labels: Record<string, string>;
  /** Runs as PID 1 on every boot, so a resume restarts the entrypoint exactly once. */
  init: { cmd: string; args: string[] };
  port_bind: { bind: '127.0.0.1'; host: number; guest: number };
  /** Domain rules only match on an inspectable request authority. */
  intercept_tls: boolean;
  policy: NetworkPolicy;
  rebind_protection: true;
  secrets: { env: string; value: string; hosts: string[] }[];
}

function httpsRule(host: string): Rule {
  return {
    direction: 'egress',
    // `*.x.y` becomes a suffix rule, which also admits the apex `x.y`.
    destination: host.startsWith('*.')
      ? { kind: 'domainSuffix', suffix: host.slice(2) }
      : { kind: 'domain', domain: host },
    protocols: ['tcp'],
    ports: [{ start: HTTPS_PORT, end: HTTPS_PORT }],
    action: 'allow',
  };
}

/**
 * Default-deny egress in both modes. Ingress stays allowed because the NATS port binding needs it.
 * No DNS rule: with one, the resolver forwards any name upstream (an exfiltration channel).
 */
export function toSdkCreateOptions({
  spec,
  entrypoint,
}: {
  spec: BackendSandboxSpec;
  entrypoint: string[];
}): SdkCreateOptions {
  const [cmd, ...args] = entrypoint;
  if (cmd === undefined) {
    throw new Error('image has no entrypoint');
  }
  const hosts = spec.network.mode === 'allow' ? spec.network.tcp443_hosts : [];
  return {
    name: spec.name,
    image: spec.image,
    cpus: spec.cpu,
    memory_mib: spec.memory_mib,
    env: spec.env,
    labels: { ...OWNER_LABEL },
    init: { cmd, args },
    port_bind: {
      bind: spec.nats_publish.host_ip,
      host: spec.nats_publish.host_port,
      guest: spec.nats_publish.guest_port,
    },
    intercept_tls: spec.network.mode === 'allow',
    policy: { defaultEgress: 'deny', defaultIngress: 'allow', rules: hosts.map(httpsRule) },
    rebind_protection: true,
    secrets: spec.secrets.map(({ env, value, hosts: secretHosts }) => ({ env, value, hosts: secretHosts })),
  };
}

const NATIVE_ERROR_PREFIX = /^\[(\w+)\] /;

/**
 * The SDK's error code (`MicrosandboxError.code`, e.g. `sandboxNotFound`), read structurally. The SDK only
 * maps a native error when it is an instance of its own realm's `Error`; otherwise the code is still the
 * `[SandboxNotFound]` message prefix, so both forms are read.
 */
export function sdkErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const prefix =
    'message' in error && typeof error.message === 'string' ? NATIVE_ERROR_PREFIX.exec(error.message) : null;
  const name = prefix?.[1];
  if (name !== undefined) {
    return `${name.charAt(0).toLowerCase()}${name.slice(1)}`;
  }
  return 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

/** File errors with fixed texts: the SDK message is never passed on. */
export function toBackendFileError(error: unknown): BackendFileError | undefined {
  if (sdkErrorCode(error) !== 'sandboxFsOps' || !(typeof error === 'object' && error !== null && 'message' in error)) {
    return undefined;
  }
  const message = typeof error.message === 'string' ? error.message : '';
  if (message.includes('(os error 2)')) {
    return new BackendFileError('not_found', 'No such file');
  }
  if (message.includes('(os error 21)')) {
    return new BackendFileError('is_directory', 'Path is a directory');
  }
  return undefined;
}

/** Only regular files are read (symlinks are resolved by the caller): a FIFO or device read never ends. */
export function nonFileError(kind: string): BackendFileError | undefined {
  if (kind === 'file') {
    return undefined;
  }
  return kind === 'directory'
    ? new BackendFileError('is_directory', 'Path is a directory')
    : new BackendFileError('not_found', 'Not a regular file');
}

const RUNNING_STATUSES: ReadonlySet<SandboxStatus> = new Set(['running', 'starting', 'draining', 'paused']);

/** Transitional states count as running so a VM never drops out of `list()` mid-transition. */
export function toBackendState(status: SandboxStatus): BackendSandboxState {
  return RUNNING_STATUSES.has(status) ? 'running' : 'stopped';
}
