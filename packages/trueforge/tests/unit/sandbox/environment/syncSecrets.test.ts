import { syncSandboxEnvironmentSecrets } from '../../../../src/sandbox/environment/syncSecrets';

function slowCreateSecret(delayMs: number) {
  return jest.fn(
    () =>
      new Promise<{ id: string; name: string }>(resolve => {
        setTimeout(() => resolve({ id: 'secret-id', name: 'secret' }), delayMs);
      }),
  );
}

function sync(type: string, createSecret: jest.Mock) {
  return syncSandboxEnvironmentSecrets({
    secrets: [{ env: 'TOKEN', value: 'plain', hosts: ['api.example.com'] }],
    previous: [],
    existing: [],
    provider: { type, envSupported: true, createSecret } as never,
    description: 'env',
  });
}

describe('syncSandboxEnvironmentSecrets timeouts', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('waits for a slow microsandbox gateway instead of abandoning the created secret', async () => {
    const result = sync('microsandbox', slowCreateSecret(6_000));
    await jest.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toEqual([
      expect.objectContaining({ secret_name: 'TOKEN', external_secret_id: 'secret-id' }),
    ]);
  });

  it('keeps the short cap for daytona', async () => {
    const result = sync('daytona', slowCreateSecret(6_000));
    const assertion = expect(result).rejects.toThrow();
    await jest.advanceTimersByTimeAsync(6_000);
    await assertion;
  });
});
