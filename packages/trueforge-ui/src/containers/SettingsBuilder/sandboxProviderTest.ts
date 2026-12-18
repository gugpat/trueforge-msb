import type { SandboxProviderTestResult } from '../../server/types.js';

export type SandboxProviderHealth = { tone: 'ok' | 'error'; label: string };

/** A failed call (network, 5xx on our own API) is not a verdict on the provider, so it shows as unknown. */
export const SANDBOX_PROVIDER_TEST_FAILED_LABEL = 'Test failed';

export function describeSandboxProviderTest(result: SandboxProviderTestResult): SandboxProviderHealth {
  if (result.reachable && result.authOk) return { tone: 'ok', label: 'Connected' };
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
