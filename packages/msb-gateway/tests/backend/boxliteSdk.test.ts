import { openSdkRuntime } from '../../src/backend/boxliteSdk';

// Only where the SDK ships no native binary: elsewhere the call would open a real runtime.
const SUPPORTED = new Set(['linux-x64', 'linux-arm64', 'darwin-arm64']);
const unsupported = !SUPPORTED.has(`${process.platform}-${process.arch}`);

describe('openSdkRuntime', () => {
  (unsupported ? it : it.skip)('fails with a fixed text where the SDK cannot load, keeping the cause', async () => {
    const failure = await openSdkRuntime('/nonexistent/boxlite-home').then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message : '').toBe('the boxlite SDK cannot be loaded on this host');
    expect(failure instanceof Error ? failure.cause : undefined).toBeDefined();
  });
});
