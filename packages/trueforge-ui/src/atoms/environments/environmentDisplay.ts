import type {
  SandboxEnvironment,
  SandboxEnvironmentAgents,
  SandboxEnvironmentBuild,
  SandboxEnvironmentManifest,
  SandboxEnvironmentNetworking,
} from '../../server/types.js';

export const RESERVED_ENVIRONMENT_NAME = 'trueforge-sandbox-env';

/** Shown when a draft session already exists, so the sandbox environment is fixed for that chat. */
export const ENVIRONMENT_LOCKED_HINT = 'The environment cannot be changed once a chat has started';

export function isReservedEnvironmentName(name: string): boolean {
  return name.trim() === RESERVED_ENVIRONMENT_NAME;
}

/** Why an environment cannot be picked for a new chat or agent, or undefined when it can. */
export function environmentUnavailableReason(env: Pick<SandboxEnvironment, 'status' | 'enabled'>): string | undefined {
  if (!env.enabled) return 'Disabled by an admin. Existing chats and agents keep using it.';
  if (env.status === 'pending') return 'Still building. Available once the build finishes.';
  if (env.status === 'failed') return 'The last build failed. Fix it under Manage Environments.';
  return undefined;
}

/** Names the caller may read, then a count of the agents they may not; empty when no agent uses the environment. */
export function formatEnvironmentAgents({ names, hiddenCount }: SandboxEnvironmentAgents): string {
  const parts = [
    ...(names.length > 0 ? [names.join(', ')] : []),
    ...(hiddenCount > 0 ? [`${String(hiddenCount)} you cannot see`] : []),
  ];
  return parts.join(' and ');
}

/** Where the build lives, e.g. `microsandbox @ gw.example:4444`; the gateway host tells apart builds on different gateways. */
export function formatBuildLocation(build: SandboxEnvironmentBuild): string {
  if (build.gatewayUrl === null) return build.providerType;
  try {
    return `${build.providerType} @ ${new URL(build.gatewayUrl).host}`;
  } catch {
    // A stored URL that no longer parses is still shown, so the operator can spot and fix it.
    return `${build.providerType} @ ${build.gatewayUrl}`;
  }
}

export function formatResourcesSummary(resources: SandboxEnvironmentManifest['resources']): string {
  const cpu = resources?.cpu ?? 1;
  const memory = resources?.memory ?? 1;
  const disk = resources?.disk ?? 3;
  return `${String(cpu)} vCPU · ${String(memory)} GB RAM · ${String(disk)} GB disk`;
}

export function formatNetworkingSummary(networking: SandboxEnvironmentNetworking | undefined): string {
  if (networking?.networkBlockAll === true) return 'Blocked';
  const allowList = networking?.domainAllowList?.trim() ?? '';
  if (allowList.length === 0) return 'Unrestricted';
  const count = allowList
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0).length;
  if (count === 0) return 'Unrestricted';
  return `${String(count)} allowed domain${count === 1 ? '' : 's'}`;
}

export function defaultEnvironmentManifest(): SandboxEnvironmentManifest {
  return {
    name: '',
    description: '',
    image: { type: 'build', buildScript: '' },
    resources: { cpu: 1, memory: 1, disk: 3 },
    networking: { networkBlockAll: false },
  };
}
