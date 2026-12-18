import type { Boxlite } from '@boxlite-ai/boxlite';
import { isHostname } from '../api/schemas';
import type { BackendNetwork, BackendSandboxSpec, BackendSandboxState } from './SandboxBackend';

export type BoxliteBoxOptions = Parameters<Boxlite['create']>[0];
type BoxliteSecret = Extract<NonNullable<BoxliteBoxOptions['secrets']>[number], { value: string }>;

/** TEST-NET-1 (RFC 5737), never routed: keeps every allow list non-empty, because an empty one means open egress. */
export const EGRESS_SENTINEL = '192.0.2.1';

/**
 * Same rule as the API (hostname or `*.host`), re-checked because an IP/CIDR entry would open host and LAN services.
 * An empty allow list is what the core sends for an environment without domains: it maps to the sentinel only, i.e. no egress (msb parity).
 * BoxLite's `*.example.com` does not cover the apex `example.com` (spike); the adapter does not add it.
 */
export function toAllowNet(network: BackendNetwork): string[] {
  if (network.mode === 'none') {
    return [EGRESS_SENTINEL];
  }
  for (const [index, host] of network.tcp443_hosts.entries()) {
    if (!isHostname(host)) {
      // Index only: the host is caller input.
      throw new Error(`invalid allow host at index ${String(index)}`);
    }
  }
  return [...network.tcp443_hosts, EGRESS_SENTINEL];
}

/**
 * Spike G6: the egress proxy fills only this header, so a placeholder in a body, a query or another header goes out
 * unreplaced. Only this measured form is used.
 */
const SECRET_HEADERS = { Authorization: 'Bearer {value}' };

/**
 * Bindings become BoxLite secrets whose value never enters the guest: the guest variable carries a placeholder named
 * by position only, and the proxy swaps it for the value on the binding's own hosts. Checks fail with fixed texts or
 * indexes, never with a value.
 */
export function toSecrets({ network, secrets }: Pick<BackendSandboxSpec, 'network' | 'secrets'>): {
  secrets: BoxliteSecret[];
  env: Map<string, string>;
} {
  const env = new Map<string, string>();
  if (secrets.length === 0) {
    return { secrets: [], env };
  }
  if (network.mode === 'none') {
    throw new Error('network mode none cannot carry secret bindings');
  }
  const allowed = new Set(network.tcp443_hosts);
  const mapped = secrets.map(({ env: name, value, hosts }, index) => {
    const label = `secret binding at index ${String(index)}`;
    if (env.has(name)) {
      throw new Error(`duplicate ${label}`);
    }
    if (hosts.length === 0) {
      throw new Error(`${label} needs at least one host`);
    }
    // An IP host gets no MITM, so the placeholder would leave unreplaced (spike G6).
    if (!hosts.every(isHostname)) {
      throw new Error(`invalid host in ${label}`);
    }
    // The gateway merges secret hosts into the allow list; a missing one means a broken spec, not a host to add here.
    if (!hosts.every(host => allowed.has(host))) {
      throw new Error(`${label} has a host outside the allow list`);
    }
    const secretName = `secret${String(index)}`;
    const placeholder = `<BOXLITE_SECRET:${secretName}>`;
    env.set(name, placeholder);
    return { name: secretName, value, hosts: [...hosts], placeholder, headers: { ...SECRET_HEADERS } };
  });
  return { secrets: mapped, env };
}

/**
 * Never `detach`: a detached VM survives `stop()`/`remove()` as an orphan process. Auto stop/delete stay off so
 * only the gateway decides a box's lifetime.
 */
export function toBoxOptions({
  spec,
  rootfs_path,
}: {
  spec: BackendSandboxSpec;
  /** OCI layout of the built image (spike G2); no registry pull. */
  rootfs_path: string;
}): BoxliteBoxOptions {
  const allowNet = toAllowNet(spec.network);
  const { secrets, env: placeholders } = toSecrets(spec);
  return {
    rootfsPath: rootfs_path,
    cpus: spec.cpu,
    memoryMib: spec.memory_mib,
    diskSizeGb: spec.disk_gib,
    // Placeholders last: a plain variable of the same name must never shadow the binding.
    env: [...new Map([...Object.entries(spec.env), ...placeholders])].map(([key, value]) => ({ key, value })),
    network: { outbound: { mode: 'enabled', allowNet } },
    // Without hostIp BoxLite binds 0.0.0.0.
    ports: [
      {
        hostIp: spec.nats_publish.host_ip,
        hostPort: spec.nats_publish.host_port,
        guestPort: spec.nats_publish.guest_port,
      },
    ],
    ...(secrets.length > 0 ? { secrets } : {}),
    autoStop: 0,
    autoDelete: 0,
  };
}

/** Total: `configured` and `failed` (crash, host reboot) count as stopped, so no box ever drops out of `list()`. */
export function toBackendState(state: { status: string; running: boolean }): BackendSandboxState {
  return state.status === 'running' || state.running ? 'running' : 'stopped';
}

/** The box's host process, only while it still runs and never this process, init or a malformed pid. */
export function killablePid({
  state,
  own_pid,
}: {
  state: { status: string; running: boolean; pid?: number };
  own_pid: number;
}): number | undefined {
  const { pid } = state;
  return toBackendState(state) === 'running' && pid !== undefined && Number.isInteger(pid) && pid > 1 && pid !== own_pid
    ? pid
    : undefined;
}
