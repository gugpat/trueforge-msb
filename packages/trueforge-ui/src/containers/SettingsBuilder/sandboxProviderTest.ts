import type { SandboxProviderTestResult } from '../../server/types.js';

export type SandboxProviderHealth = { tone: 'ok' | 'error'; label: string };

/** A failed call (network, 5xx on our own API) is not a verdict on the provider, so it shows as unknown. */
export const SANDBOX_PROVIDER_TEST_FAILED_LABEL = 'Test failed';

// When a gateway runs an engine not listed here, we show plain "Connected" rather than an unvetted raw name.
const SANDBOX_BACKEND_DISPLAY_NAMES: ReadonlyMap<string, string> = new Map([
  ['microsandbox', 'microsandbox'],
  ['boxlite', 'BoxLite'],
]);

function describeConnected(backend: SandboxProviderTestResult['backend']): string {
  const displayName = backend === undefined ? undefined : SANDBOX_BACKEND_DISPLAY_NAMES.get(backend.name);
  if (backend === undefined || displayName === undefined) return 'Connected';
  return `Connected · ${displayName} ${backend.version}`;
}

export function describeSandboxProviderTest(result: SandboxProviderTestResult): SandboxProviderHealth {
  if (result.reachable && result.authOk) return { tone: 'ok', label: describeConnected(result.backend) };
  switch (result.errorCode) {
    case 'key_rejected':
      return { tone: 'error', label: 'Key rejected' };
    case 'permission_denied':
      return { tone: 'error', label: 'Key lacks permission' };
    case 'invalid_tenant':
      return { tone: 'error', label: 'Invalid tenant ID' };
    case 'unreachable':
    case undefined:
      return { tone: 'error', label: 'Unreachable' };
  }
}
