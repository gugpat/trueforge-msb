import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import {
  configFromHarness,
  createSandboxProviderCatalog,
  filterUiSandboxProviders,
  isSandboxProviderConfig,
  toHarnessManifest,
  toUiCatalogEntry,
  toUiSandboxProvider,
} from '@/plugins/trueforge-agent-server-adapter/catalogs/sandboxProviderCatalog.js';
import type { TrueForge, TrueForgeApi } from '@truefoundry/trueforge-sdk';

describe('sandboxProviderCatalog mappers', () => {
  const harnessCatalog = {
    type: 'daytona' as const,
    execTimeoutMs: 60000,
    autoStopIntervalInMinutes: 5,
    autoArchiveIntervalInMinutes: 60,
    autoDeleteIntervalInMinutes: 7200,
  };

  const harnessConfigured = {
    ...harnessCatalog,
    auth: { apiKey: 'dtn_secret' },
  };

  const msbCatalog = {
    type: 'microsandbox' as const,
    execTimeoutMs: 120000,
    idleTimeoutMinutes: 30,
    maxDurationMinutes: 1440,
  };

  const msbConfigured = {
    ...msbCatalog,
    gatewayUrl: 'https://msb.example.com',
    auth: { apiKey: 'msb_secret' },
  };

  it('stamps catalog identity from type and strips auth', () => {
    assert.deepEqual(toUiCatalogEntry(harnessCatalog), {
      id: 'daytona',
      name: 'Daytona',
      type: 'daytona',
      execTimeoutMs: 60000,
      autoStopIntervalInMinutes: 5,
      autoArchiveIntervalInMinutes: 60,
      autoDeleteIntervalInMinutes: 7200,
    });
  });

  it('maps a microsandbox catalog entry', () => {
    assert.deepEqual(toUiCatalogEntry(msbCatalog), {
      id: 'microsandbox',
      name: 'microsandbox',
      type: 'microsandbox',
      gatewayUrl: '',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
    });
  });

  it('maps configured provider without embedding apiKey', () => {
    assert.deepEqual(toUiSandboxProvider(harnessConfigured), {
      id: 'daytona',
      name: 'Daytona',
      catalogId: 'daytona',
      isConnected: true,
      type: 'daytona',
      execTimeoutMs: 60000,
      autoStopIntervalInMinutes: 5,
      autoArchiveIntervalInMinutes: 60,
      autoDeleteIntervalInMinutes: 7200,
    });
    assert.equal('auth' in toUiSandboxProvider(harnessConfigured), false);
    assert.equal('apiKey' in toUiSandboxProvider(harnessConfigured), false);
  });

  it('maps a configured microsandbox provider without embedding apiKey', () => {
    const provider = toUiSandboxProvider(msbConfigured);
    assert.deepEqual(provider, {
      id: 'microsandbox',
      name: 'microsandbox',
      catalogId: 'microsandbox',
      isConnected: true,
      type: 'microsandbox',
      gatewayUrl: 'https://msb.example.com',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
    });
    assert.equal('apiKey' in provider, false);
  });

  it('filters providers by provider identity', () => {
    const provider = toUiSandboxProvider(harnessConfigured);

    assert.deepEqual(filterUiSandboxProviders({ providers: [provider], query: ' DAYT ' }), [provider]);
    assert.deepEqual(filterUiSandboxProviders({ providers: [provider], query: 'missing' }), []);
  });

  it('round-trips config fields into harness upsert body without a snapshot name', () => {
    assert.deepEqual(
      toHarnessManifest({
        apiKey: 'dtn_secret',
        ...configFromHarness(harnessCatalog),
      }),
      harnessConfigured,
    );
  });

  it('builds a microsandbox harness upsert body', () => {
    assert.deepEqual(
      toHarnessManifest({
        apiKey: 'msb_secret',
        type: 'microsandbox',
        gatewayUrl: 'https://msb.example.com',
        execTimeoutMs: 120000,
        idleTimeoutMinutes: 30,
        maxDurationMinutes: 1440,
      }),
      msbConfigured,
    );
  });

  it('rejects unsupported sandbox provider types', () => {
    assert.throws(
      () =>
        toHarnessManifest({
          // @ts-expect-error runtime guard for hosts that bypass the discriminated union
          type: 'other',
          apiKey: 'x',
          execTimeoutMs: 1,
        }),
      /Unsupported sandbox provider type/i,
    );
  });

  it('narrows SandboxProviderConfig via type guard', () => {
    assert.equal(isSandboxProviderConfig(configFromHarness(harnessCatalog)), true);
    assert.equal(isSandboxProviderConfig(configFromHarness(msbCatalog)), true);
    assert.equal(isSandboxProviderConfig({ id: 'daytona' }), false);
    assert.equal(isSandboxProviderConfig({ type: 'microsandbox', execTimeoutMs: 1 }), false);
  });
});

describe('createSandboxProviderCatalog', () => {
  function createClient(
    testResult: TrueForgeApi.SandboxProviderTestResult = { reachable: true, authOk: false, errorCode: 'key_rejected' },
  ) {
    const puts: { manifest: TrueForgeApi.SandboxProviderManifest }[] = [];
    const tests: { manifest: TrueForgeApi.SandboxProviderManifest }[] = [];
    const client = {
      catalogs: {
        sandboxProviders: {
          list: async () => ({
            data: [
              {
                type: 'daytona' as const,
                execTimeoutMs: 300000,
                autoStopIntervalInMinutes: 15,
                autoArchiveIntervalInMinutes: 10080,
                autoDeleteIntervalInMinutes: 43200,
              },
              {
                type: 'microsandbox' as const,
                execTimeoutMs: 120000,
                idleTimeoutMinutes: 30,
                maxDurationMinutes: 1440,
              },
            ],
          }),
        },
      },
      settings: {
        sandboxProviders: {
          get: async () => ({
            data: {
              manifest: {
                type: 'microsandbox' as const,
                gatewayUrl: 'https://msb.example.com',
                execTimeoutMs: 120000,
                idleTimeoutMinutes: 30,
                maxDurationMinutes: 1440,
                auth: { apiKey: '***' },
              },
              lastSwitch: { rebased: 1, failed: [{ environmentName: 'data-science', reason: 'secrets lost' }] },
            },
          }),
          createOrUpdate: async (req: { manifest: TrueForgeApi.SandboxProviderManifest }) => {
            puts.push(req);
            return { data: { manifest: req.manifest } };
          },
          test: async (req: { manifest: TrueForgeApi.SandboxProviderManifest }) => {
            tests.push(req);
            return { data: testResult };
          },
        },
      },
    };
    return { client: client as unknown as TrueForge, puts, tests };
  }

  it('lists both catalog entries', async () => {
    const { client } = createClient();
    const catalog = createSandboxProviderCatalog(client);
    const entries = await catalog.getSandboxProviderCatalog();
    assert.deepEqual(
      entries.map(entry => entry.type),
      ['daytona', 'microsandbox'],
    );
  });

  it('maps the last provider switch onto the listed provider', async () => {
    const { client } = createClient();
    const [provider] = await createSandboxProviderCatalog(client).listSandboxProviders();

    assert.deepEqual(provider?.lastSwitch, {
      rebased: 1,
      failed: [{ environmentName: 'data-science', reason: 'secrets lost' }],
    });
  });

  it('keeps the microsandbox type and stored key on update', async () => {
    const { client, puts } = createClient();
    const catalog = createSandboxProviderCatalog(client);
    await catalog.updateSandboxProvider({
      id: 'microsandbox',
      type: 'microsandbox',
      gatewayUrl: 'https://msb2.example.com',
      execTimeoutMs: 90000,
      idleTimeoutMinutes: 10,
      maxDurationMinutes: 0,
    });
    assert.deepEqual(puts, [
      {
        manifest: {
          type: 'microsandbox',
          gatewayUrl: 'https://msb2.example.com',
          execTimeoutMs: 90000,
          idleTimeoutMinutes: 10,
          maxDurationMinutes: 0,
          auth: { apiKey: '***' },
        },
      },
    ]);
  });

  it('switches provider type on update with a new key', async () => {
    const { client, puts } = createClient();
    const catalog = createSandboxProviderCatalog(client);
    await catalog.updateSandboxProvider({
      id: 'microsandbox',
      type: 'daytona',
      execTimeoutMs: 300000,
      autoStopIntervalInMinutes: 15,
      autoArchiveIntervalInMinutes: 10080,
      autoDeleteIntervalInMinutes: 43200,
      apiKey: 'dtn_new',
    });
    assert.equal(puts[0]?.manifest.type, 'daytona');
    assert.deepEqual(puts[0]?.manifest.auth, { apiKey: 'dtn_new' });
  });

  it('tests with the stored key when none is entered and maps the result', async () => {
    const { client, tests, puts } = createClient();
    const catalog = createSandboxProviderCatalog(client);
    const result = await catalog.testSandboxProvider?.({
      id: 'microsandbox',
      type: 'microsandbox',
      gatewayUrl: 'https://msb.example.com',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
    });
    assert.deepEqual(result, { reachable: true, authOk: false, errorCode: 'key_rejected' });
    assert.deepEqual(tests[0]?.manifest.auth, { apiKey: '***' });
    assert.deepEqual(puts, []);
  });

  it('passes the reported backend through on a successful test', async () => {
    const { client } = createClient({
      reachable: true,
      authOk: true,
      backend: { name: 'boxlite', version: '0.16.4' },
    });
    const catalog = createSandboxProviderCatalog(client);
    const result = await catalog.testSandboxProvider?.({
      id: 'microsandbox',
      type: 'microsandbox',
      gatewayUrl: 'https://msb.example.com',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
    });
    assert.deepEqual(result, { reachable: true, authOk: true, backend: { name: 'boxlite', version: '0.16.4' } });
  });

  it('tests with an entered key instead of the stored one', async () => {
    const { client, tests } = createClient();
    const catalog = createSandboxProviderCatalog(client);
    await catalog.testSandboxProvider?.({
      id: 'microsandbox',
      type: 'microsandbox',
      gatewayUrl: 'https://msb.example.com',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
      apiKey: 'new-key',
    });
    assert.deepEqual(tests[0]?.manifest.auth, { apiKey: 'new-key' });
  });
});
