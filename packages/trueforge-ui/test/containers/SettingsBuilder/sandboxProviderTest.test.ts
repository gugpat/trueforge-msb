import { describe, expect, it } from 'vitest';

import { describeSandboxProviderTest } from '@/containers/SettingsBuilder/sandboxProviderTest.js';

describe('describeSandboxProviderTest', () => {
  it.each([
    [{ name: 'microsandbox', version: '0.8.5' }, 'Connected · microsandbox 0.8.5'],
    [{ name: 'boxlite', version: '0.16.4' }, 'Connected · BoxLite 0.16.4'],
  ])('names the reported backend %o', (backend, label) => {
    expect(describeSandboxProviderTest({ reachable: true, authOk: true, backend })).toEqual({ tone: 'ok', label });
  });

  it('shows plain "Connected" when the backend is absent', () => {
    expect(describeSandboxProviderTest({ reachable: true, authOk: true })).toEqual({ tone: 'ok', label: 'Connected' });
  });

  it.each(['fake', 'constructor', 'unknown-engine'])('shows plain "Connected" for the unlisted backend %s', name => {
    expect(describeSandboxProviderTest({ reachable: true, authOk: true, backend: { name, version: '1.0.0' } })).toEqual(
      { tone: 'ok', label: 'Connected' },
    );
  });

  it('ignores a backend on a failed test', () => {
    expect(
      describeSandboxProviderTest({
        reachable: true,
        authOk: false,
        errorCode: 'key_rejected',
        backend: { name: 'boxlite', version: '0.16.4' },
      }),
    ).toEqual({ tone: 'error', label: 'Key rejected' });
  });
});
