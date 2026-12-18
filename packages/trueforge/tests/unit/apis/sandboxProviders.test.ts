import { DaytonaError } from '@daytona/sdk';
import { MicrosandboxGatewayError, OutboundUrlBlockedError } from '@truefoundry/trueforge-core/core';
import { createLogger } from 'winston';
import { createCatalogRouter } from '../../../src/apis/catalog';
import { createSandboxProvidersRouter } from '../../../src/apis/sandboxProviders';
import { STANDALONE_REQUEST_CONTEXT } from '../../../src/auth/identity';
import { DecisionModelCatalog } from '../../../src/catalog/DecisionModelCatalog';
import { McpCatalog } from '../../../src/catalog/McpCatalog';
import { MemoryCatalog } from '../../../src/catalog/MemoryCatalog';
import { ModelCatalog } from '../../../src/catalog/ModelCatalog';
import { SandboxCatalog } from '../../../src/catalog/SandboxCatalog';
import { SkillCatalog } from '../../../src/catalog/SkillCatalog';
import { WebSearchCatalog } from '../../../src/catalog/WebSearchCatalog';
import { migrateSqliteToLatest } from '../../../src/db/migrateSqlite';
import type { ISandboxProviderStore } from '../../../src/db/sandboxProviderStore';
import { createSqliteDb } from '../../../src/db/sqlite/client';
import { SqliteSandboxEnvironmentStore } from '../../../src/db/sqlite/sandbox-environment-store/SqliteSandboxEnvironmentStore';
import { SqliteSandboxProviderStore } from '../../../src/db/sqlite/sandbox-provider-store/SqliteSandboxProviderStore';
import {
  SandboxGatewayUnreachableError,
  testSandboxProviderAccess,
  validateSandboxProviderAccess,
} from '../../../src/sandbox/providerUtils';
import { NameSchema } from '../../../src/schemas/common';
import { RESERVED_SANDBOX_ENVIRONMENT_NAME } from '../../../src/schemas/sandboxEnvironment';
import { toRedactedSecretValue } from '../../../src/utils/secretRedaction';

jest.mock('../../../src/sandbox/providerUtils', () => {
  const actual = jest.requireActual<typeof import('../../../src/sandbox/providerUtils')>(
    '../../../src/sandbox/providerUtils',
  );
  return {
    ...actual,
    validateSandboxProviderAccess: jest.fn(async () => null),
    testSandboxProviderAccess: jest.fn(async () => ({ reachable: true, auth_ok: true })),
  };
});

const logger = createLogger({ silent: true });

const putBody = {
  type: 'daytona' as const,
  auth: { api_key: 'dtn-test-secret' },
  exec_timeout_ms: 60000,
  auto_stop_interval_in_minutes: 5,
  auto_archive_interval_in_minutes: 60,
  auto_delete_interval_in_minutes: 7200,
};

const putBodyWire = {
  manifest: {
    ...putBody,
    auth: { api_key: toRedactedSecretValue(putBody.auth.api_key) },
  },
};

const microsandboxBody = {
  type: 'microsandbox' as const,
  gateway_url: 'https://msb-gateway.example.com',
  auth: { api_key: 'msb-test-secret' },
  exec_timeout_ms: 60000,
  idle_timeout_minutes: 30,
  max_duration_minutes: 240,
};

function wrapManifest(manifest: unknown) {
  return { manifest };
}

function putInit(manifest: unknown): RequestInit {
  return {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(wrapManifest(manifest)),
  };
}

const SUBJECT = { subject_id: 'user-1', subject_type: 'user' as const, subject_display_name: 'User' };

/** A user environment built for `sandbox_provider` (no secrets, so no provider calls on rebase). */
async function createCustomEnvironment(
  store: SqliteSandboxEnvironmentStore,
  {
    sandbox_provider,
    gateway_url,
    status = 'ready',
  }: { sandbox_provider: 'daytona' | 'microsandbox'; gateway_url?: string; status?: 'ready' | 'failed' },
): Promise<void> {
  await store.createEnvironment({
    tenant_id: 'default',
    name: NameSchema.parse('custom'),
    description: '',
    created_by_subject: SUBJECT,
    synced_secrets: [],
    buildVersion: () =>
      Promise.resolve({
        version: 1,
        manifest: {
          name: 'custom',
          resources: { cpu: 1, memory: 1, disk: 3 },
          type: sandbox_provider,
          sandbox_provider,
          ...(gateway_url === undefined ? {} : { gateway_url }),
        },
        status,
        status_reason: status === 'failed' ? 'build failed' : null,
        external_ref: 'trueforge-custom-v1',
        created_by_subject: SUBJECT,
      }),
  });
}

async function createRouters(): Promise<{
  settingsRouter: ReturnType<typeof createSandboxProvidersRouter>;
  sandboxProviderStore: ISandboxProviderStore;
  sandboxEnvironmentStore: SqliteSandboxEnvironmentStore;
}> {
  const db = createSqliteDb(':memory:');
  await migrateSqliteToLatest(db);
  const sandboxProviderStore = new SqliteSandboxProviderStore(db);
  const sandboxEnvironmentStore = new SqliteSandboxEnvironmentStore(db);
  return {
    sandboxEnvironmentStore,
    settingsRouter: createSandboxProvidersRouter({
      sandboxProviderStore,
      sandboxEnvironmentStore,
      withTransaction: callback => db.transaction().execute(callback),
      logger,
      resolveRequestContext: () => STANDALONE_REQUEST_CONTEXT,
    }),
    sandboxProviderStore,
  };
}

describe('sandboxProviders router', () => {
  let settingsRouter: ReturnType<typeof createSandboxProvidersRouter>;
  let catalogRouter: ReturnType<typeof createCatalogRouter>;
  let sandboxProviderStore: SqliteSandboxProviderStore;

  beforeAll(async () => {
    const db = createSqliteDb(':memory:');
    await migrateSqliteToLatest(db);
    sandboxProviderStore = new SqliteSandboxProviderStore(db);
    settingsRouter = createSandboxProvidersRouter({
      sandboxProviderStore,
      sandboxEnvironmentStore: new SqliteSandboxEnvironmentStore(db),
      withTransaction: callback => db.transaction().execute(callback),
      logger,
      resolveRequestContext: () => STANDALONE_REQUEST_CONTEXT,
    });
    catalogRouter = createCatalogRouter({
      modelCatalog: ModelCatalog.load(),
      mcpCatalog: McpCatalog.load(),
      skillCatalog: SkillCatalog.load(),
      sandboxCatalog: SandboxCatalog.load(),
      webSearchCatalog: WebSearchCatalog.load(),
      memoryCatalog: MemoryCatalog.load(),
      decisionModelCatalog: DecisionModelCatalog.load(),
    });
  });

  it('GET /catalogs/sandbox-providers returns the shipped catalog verbatim', async () => {
    const response = await catalogRouter.request('/sandbox-providers');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [...SandboxCatalog.load().list()] });
  });

  it('GET / returns 404 when none configured', async () => {
    const response = await settingsRouter.request('/');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { message: 'No sandbox provider configured' } });
  });

  it('GET / returns 404 when only an env-managed truefoundry provider exists', async () => {
    const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
    await store.upsertSandboxProvider({
      tenant_id: 'default',
      manifest: {
        type: 'truefoundry',
        server_url: 'http://sandbox-server',
        nats_bridge_url: 'ws://nats-bridge',
        exec_timeout_ms: 60_000,
      },
    });

    const response = await router.request('/');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { message: 'No sandbox provider configured' } });
  });

  it('PUT upserts credentials + default env, GET returns redacted auth', async () => {
    const put = await settingsRouter.request('/', putInit(putBody));
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ data: putBodyWire });

    const get = await settingsRouter.request('/');
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ data: putBodyWire });

    const stored = await sandboxProviderStore.getSandboxProvider('default');
    expect(stored?.manifest).toEqual(putBody);
  });

  it('PUT rejects invalid bodies at the Zod layer', async () => {
    const { auth: _auth, ...withoutAuth } = putBody;
    const missingAuth = await settingsRouter.request('/', putInit(withoutAuth));
    expect(missingAuth.status).toBe(400);
  });

  it('PUT of an unchanged Daytona manifest keeps the reserved environment version', async () => {
    const { settingsRouter: router, sandboxEnvironmentStore } = await createRouters();
    expect((await router.request('/', putInit(putBody))).status).toBe(200);
    await createCustomEnvironment(sandboxEnvironmentStore, { sandbox_provider: 'daytona' });
    const upsert = jest.spyOn(sandboxEnvironmentStore, 'upsertEnvironment');
    const first = await sandboxEnvironmentStore.getEnvironment({
      tenant_id: 'default',
      name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
    });

    const again = {
      ...putBody,
      auth: { api_key: toRedactedSecretValue(putBody.auth.api_key) },
      exec_timeout_ms: 90000,
    };
    expect((await router.request('/', putInit(again))).status).toBe(200);
    const second = await sandboxEnvironmentStore.getEnvironment({
      tenant_id: 'default',
      name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
    });
    expect(second?.version.version).toBe(first?.version.version);
    expect(second?.version.external_ref).toBe(first?.version.external_ref);
    // No environment mismatches the provider, so the re-save writes nothing.
    expect(upsert).not.toHaveBeenCalled();
    const custom = await sandboxEnvironmentStore.getEnvironment({ tenant_id: 'default', name: 'custom' });
    expect(custom?.version).toMatchObject({ version: 1, status: 'ready', external_ref: 'trueforge-custom-v1' });
  });

  it('PUT answers 422 with the exact message when Daytona rejects the key', async () => {
    const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
    jest.mocked(validateSandboxProviderAccess).mockRejectedValueOnce(new DaytonaError('unauthorized', 401));
    const response = await router.request('/', putInit(putBody));
    expect(response.status).toBe(422);
    expect(await response.text()).toBe('Sandbox provider rejected the API key — check the credentials');
    expect(await store.getSandboxProvider('default')).toBeUndefined();
  });

  describe('POST /test', () => {
    function testInit(manifest: unknown): RequestInit {
      return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ manifest }) };
    }

    it('answers 400 with the reason when the gateway URL points at a blocked network', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      jest
        .mocked(testSandboxProviderAccess)
        .mockRejectedValueOnce(new OutboundUrlBlockedError('Outbound URL blocked for host "10.0.0.5"'));
      const response = await router.request(
        '/test',
        testInit({ ...microsandboxBody, gateway_url: 'https://10.0.0.5' }),
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('Outbound URL blocked');
      expect(await store.getSandboxProvider('default')).toBeUndefined();
    });

    it('answers with the probe result and saves nothing', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      jest
        .mocked(testSandboxProviderAccess)
        .mockResolvedValueOnce({ reachable: true, auth_ok: false, error_code: 'key_rejected' });
      const response = await router.request('/test', testInit(microsandboxBody));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ data: { reachable: true, auth_ok: false, error_code: 'key_rejected' } });
      expect(text).not.toContain(microsandboxBody.auth.api_key);
      expect(await store.getSandboxProvider('default')).toBeUndefined();
    });

    it('answers with the backend the gateway reports', async () => {
      const { settingsRouter: router } = await createRouters();
      jest.mocked(testSandboxProviderAccess).mockResolvedValueOnce({
        reachable: true,
        auth_ok: true,
        backend: { name: 'microsandbox', version: '0.8.5' },
      });
      const response = await router.request('/test', testInit(microsandboxBody));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { reachable: true, auth_ok: true, backend: { name: 'microsandbox', version: '0.8.5' } },
      });
    });

    it('tests with the stored key when the incoming key is redacted', async () => {
      const { settingsRouter: router } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      jest.mocked(testSandboxProviderAccess).mockClear();
      const response = await router.request(
        '/test',
        testInit({ ...microsandboxBody, auth: { api_key: toRedactedSecretValue('x') } }),
      );
      expect(response.status).toBe(200);
      expect(jest.mocked(testSandboxProviderAccess)).toHaveBeenCalledWith(
        expect.objectContaining({
          manifest: expect.objectContaining({ auth: { api_key: microsandboxBody.auth.api_key } }),
        }),
      );
    });

    it('answers 400 for a redacted key when nothing is stored', async () => {
      const { settingsRouter: router } = await createRouters();
      const response = await router.request(
        '/test',
        testInit({ ...microsandboxBody, auth: { api_key: toRedactedSecretValue('x') } }),
      );
      expect(response.status).toBe(400);
    });
  });

  describe('microsandbox', () => {
    const microsandboxWire = {
      manifest: { ...microsandboxBody, auth: { api_key: toRedactedSecretValue(microsandboxBody.auth.api_key) } },
    };

    it('PUT stores the manifest, GET returns a redacted api_key and a visible gateway_url', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      const put = await router.request('/', putInit(microsandboxBody));
      expect(put.status).toBe(200);
      const putText = await put.text();
      expect(putText).not.toContain(microsandboxBody.auth.api_key);
      expect(JSON.parse(putText)).toEqual({ data: microsandboxWire });

      const get = await router.request('/');
      expect(get.status).toBe(200);
      const getText = await get.text();
      expect(getText).not.toContain(microsandboxBody.auth.api_key);
      expect(JSON.parse(getText)).toEqual({ data: microsandboxWire });

      expect((await store.getSandboxProvider('default'))?.manifest).toEqual(microsandboxBody);
    });

    it('PUT with a redacted api_key keeps the stored key', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      const update = await router.request('/', putInit({ ...microsandboxWire.manifest, idle_timeout_minutes: 5 }));
      expect(update.status).toBe(200);
      expect((await store.getSandboxProvider('default'))?.manifest).toEqual({
        ...microsandboxBody,
        idle_timeout_minutes: 5,
      });
    });

    it('PUT rotating the api_key resets the pending reserved environment version', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      const first = await sandboxEnvironmentStore.getEnvironment({
        tenant_id: 'default',
        name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
      });
      const rotated = await router.request('/', putInit({ ...microsandboxBody, auth: { api_key: 'msb-rotated' } }));
      expect(rotated.status).toBe(200);
      const second = await sandboxEnvironmentStore.getEnvironment({
        tenant_id: 'default',
        name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
      });
      expect(second?.version.version).toBeGreaterThan(first?.version.version ?? 0);
    });

    it('PUT switching the provider type rebases the reserved environment with a new ref', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore } = await createRouters();
      await router.request('/', putInit(putBody));
      const first = await sandboxEnvironmentStore.getEnvironment({
        tenant_id: 'default',
        name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
      });

      const switched = await router.request('/', putInit(microsandboxBody));

      expect(switched.status).toBe(200);
      const second = await sandboxEnvironmentStore.getEnvironment({
        tenant_id: 'default',
        name: RESERVED_SANDBOX_ENVIRONMENT_NAME,
      });
      expect(second?.version.version).toBeGreaterThan(first?.version.version ?? 0);
      expect(second?.version.external_ref).not.toBe(first?.version.external_ref);
      expect(second?.version.status).toBe('pending');
      expect(second?.version.manifest).toMatchObject({ sandbox_provider: 'microsandbox' });
    });

    it('a re-PUT after a partially failed switch rebases the leftover environments', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore } = await createRouters();
      await router.request('/', putInit(putBody));
      await createCustomEnvironment(sandboxEnvironmentStore, { sandbox_provider: 'daytona' });
      const upsert = jest.spyOn(sandboxEnvironmentStore, 'upsertEnvironment');
      upsert.mockImplementationOnce(() => Promise.reject(new Error('interrupted')));

      expect((await router.request('/', putInit(microsandboxBody))).status).toBe(200);
      const afterSwitch = await sandboxEnvironmentStore.listEnvironments({
        tenant_id: 'default',
        limit: undefined,
        page_token: undefined,
      });
      const providers = afterSwitch.data.map(item => item.version.manifest.sandbox_provider);
      expect(providers).toContain('daytona');
      expect(providers).toContain('microsandbox');

      const again = await router.request(
        '/',
        putInit({ ...microsandboxBody, auth: { api_key: toRedactedSecretValue('x') } }),
      );
      expect(again.status).toBe(200);
      const afterRetry = await sandboxEnvironmentStore.listEnvironments({
        tenant_id: 'default',
        limit: undefined,
        page_token: undefined,
      });
      expect(afterRetry.data.map(item => item.version.manifest.sandbox_provider)).toEqual([
        'microsandbox',
        'microsandbox',
      ]);
    });

    it('PUT moving gateway_url with a redacted api_key answers 400 without sending the stored key anywhere', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      jest.mocked(validateSandboxProviderAccess).mockClear();

      const moved = await router.request(
        '/',
        putInit({ ...microsandboxWire.manifest, gateway_url: 'https://elsewhere.example.com' }),
      );

      expect(moved.status).toBe(400);
      expect(validateSandboxProviderAccess).not.toHaveBeenCalled();
      expect((await store.getSandboxProvider('default'))?.manifest).toEqual(microsandboxBody);
    });

    it('PUT moving gateway_url with a fresh api_key rebases every environment onto new refs', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      await createCustomEnvironment(sandboxEnvironmentStore, {
        sandbox_provider: 'microsandbox',
        gateway_url: microsandboxBody.gateway_url,
      });
      const list = async () =>
        (
          await sandboxEnvironmentStore.listEnvironments({
            tenant_id: 'default',
            limit: undefined,
            page_token: undefined,
          })
        ).data;
      const before = await list();

      const moved = await router.request(
        '/',
        putInit({ ...microsandboxBody, gateway_url: 'https://elsewhere.example.com', auth: { api_key: 'msb-new' } }),
      );

      expect(moved.status).toBe(200);
      const after = await list();
      expect(after).toHaveLength(before.length);
      for (const { environment, version } of after) {
        const previous = before.find(item => item.environment.id === environment.id);
        expect(version.version).toBeGreaterThan(previous?.version.version ?? 0);
        expect(version.external_ref).not.toBe(previous?.version.external_ref);
        expect(version.status).toBe('pending');
      }
    });

    it('PUT changing gateway_url only by a trailing slash keeps the key and rebases nothing', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      await createCustomEnvironment(sandboxEnvironmentStore, { sandbox_provider: 'microsandbox' });
      const list = async () =>
        (
          await sandboxEnvironmentStore.listEnvironments({
            tenant_id: 'default',
            limit: undefined,
            page_token: undefined,
          })
        ).data.map(item => item.version.version);
      const before = await list();

      const same = await router.request(
        '/',
        putInit({ ...microsandboxWire.manifest, gateway_url: `${microsandboxBody.gateway_url}/` }),
      );

      expect(same.status).toBe(200);
      expect(await list()).toEqual(before);
      expect((await store.getSandboxProvider('default'))?.manifest).toEqual({
        ...microsandboxBody,
        gateway_url: `${microsandboxBody.gateway_url}/`,
      });
    });

    it('a re-PUT after a partially failed gateway move rebases the environment the move skipped', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore } = await createRouters();
      await router.request('/', putInit(microsandboxBody));
      await createCustomEnvironment(sandboxEnvironmentStore, {
        sandbox_provider: 'microsandbox',
        gateway_url: microsandboxBody.gateway_url,
      });
      const custom = () =>
        sandboxEnvironmentStore.getEnvironment({ tenant_id: 'default', name: NameSchema.parse('custom') });
      const original = sandboxEnvironmentStore.upsertEnvironment.bind(sandboxEnvironmentStore);
      let interrupted = false;
      jest.spyOn(sandboxEnvironmentStore, 'upsertEnvironment').mockImplementation((input, transaction) => {
        if (input.name === 'custom' && !interrupted) {
          interrupted = true;
          return Promise.reject(new Error('interrupted'));
        }
        return original(input, transaction);
      });
      const moved = { ...microsandboxBody, gateway_url: 'https://elsewhere.example.com', auth: { api_key: 'msb-new' } };

      expect((await router.request('/', putInit(moved))).status).toBe(200);
      const skipped = await custom();
      expect(skipped?.version.manifest).toMatchObject({ gateway_url: microsandboxBody.gateway_url });

      const again = await router.request('/', putInit({ ...moved, auth: { api_key: toRedactedSecretValue('x') } }));

      expect(again.status).toBe(200);
      const rebased = await custom();
      expect(rebased?.version.manifest).toMatchObject({ gateway_url: moved.gateway_url });
      expect(rebased?.version.external_ref).not.toBe(skipped?.version.external_ref);
    });

    it('GET reports the last switch and lists only environments that are still failed', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(putBody));
      await createCustomEnvironment(sandboxEnvironmentStore, { sandbox_provider: 'daytona', status: 'failed' });
      const custom = await sandboxEnvironmentStore.getEnvironment({
        tenant_id: 'default',
        name: NameSchema.parse('custom'),
      });
      await store.setLastSwitch({
        tenant_id: 'default',
        last_switch: {
          rebased: 3,
          failed: [
            { environment_id: custom?.environment.id ?? '', reason: 'secrets lost' },
            { environment_id: 'fixed-meanwhile', reason: 'secrets lost' },
          ],
        },
      });

      const body = (await (await router.request('/')).json()) as { data: { last_switch?: unknown } };

      expect(body.data.last_switch).toEqual({
        rebased: 3,
        // The environment's own current reason wins over the one stored at switch time.
        failed: [{ environment_name: 'custom', reason: 'build failed' }],
      });
    });

    it('GET stops listing a failure once the environment moved past the version the switch left failed', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(putBody));
      await createCustomEnvironment(sandboxEnvironmentStore, { sandbox_provider: 'daytona', status: 'failed' });
      const custom = await sandboxEnvironmentStore.getEnvironment({ tenant_id: 'default', name: 'custom' });
      await store.setLastSwitch({
        tenant_id: 'default',
        last_switch: {
          rebased: 0,
          failed: [{ environment_id: custom?.environment.id ?? '', reason: 'x', version: 1 }],
        },
      });
      const lastSwitch = async () =>
        ((await (await router.request('/')).json()) as { data: { last_switch?: { failed: unknown[] } } }).data
          .last_switch;
      expect((await lastSwitch())?.failed).toHaveLength(1);

      // A later save that failed for its own reason is not the switch's failure.
      await sandboxEnvironmentStore.upsertEnvironment({
        tenant_id: 'default',
        name: NameSchema.parse('custom'),
        description: '',
        created_by_subject: SUBJECT,
        synced_secrets: [],
        buildVersion: () =>
          Promise.resolve({
            version: 2,
            manifest: {
              name: 'custom',
              resources: { cpu: 1, memory: 1, disk: 3 },
              type: 'daytona',
              sandbox_provider: 'daytona',
            },
            status: 'failed',
            status_reason: 'pip failed',
            external_ref: 'trueforge-custom-v2',
            created_by_subject: SUBJECT,
          }),
      });

      expect((await lastSwitch())?.failed).toEqual([]);
    });

    it('PUT records how many environments a switch rebased', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(putBody));
      await createCustomEnvironment(sandboxEnvironmentStore, { sandbox_provider: 'daytona' });

      expect((await router.request('/', putInit(microsandboxBody))).status).toBe(200);

      const stored = (await store.getSandboxProvider('default'))?.last_switch;
      expect(stored?.rebased).toBeGreaterThanOrEqual(1);
      expect(stored?.failed).toEqual([]);
    });

    it('PUT still answers 200 when the rebase fails as a whole after the type is stored', async () => {
      const { settingsRouter: router, sandboxEnvironmentStore, sandboxProviderStore: store } = await createRouters();
      await router.request('/', putInit(putBody));
      jest.spyOn(sandboxEnvironmentStore, 'listEnvironments').mockRejectedValueOnce(new Error('db hiccup'));

      const response = await router.request('/', putInit(microsandboxBody));

      expect(response.status).toBe(200);
      expect((await store.getSandboxProvider('default'))?.manifest.type).toBe('microsandbox');
    });

    it('PUT answers 422 and stores nothing when the gateway rejects the key', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      jest
        .mocked(validateSandboxProviderAccess)
        .mockRejectedValueOnce(
          new MicrosandboxGatewayError(401, 'unauthorized', { message: undefined, cause: undefined }),
        );
      const response = await router.request('/', putInit(microsandboxBody));
      expect(response.status).toBe(422);
      const text = await response.text();
      expect(text).toBe('Sandbox provider rejected the API key — check the credentials');
      expect(text).not.toContain(microsandboxBody.auth.api_key);
      expect(await store.getSandboxProvider('default')).toBeUndefined();
    });

    it('PUT answers 400 and stores nothing when the gateway URL points at a blocked network', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      jest
        .mocked(validateSandboxProviderAccess)
        .mockRejectedValueOnce(new OutboundUrlBlockedError('Outbound URL blocked for host "10.0.0.5"'));
      const response = await router.request('/', putInit({ ...microsandboxBody, gateway_url: 'https://10.0.0.5' }));
      expect(response.status).toBe(400);
      expect(await store.getSandboxProvider('default')).toBeUndefined();
    });

    it('PUT answers 422 when the gateway is not reachable', async () => {
      const { settingsRouter: router, sandboxProviderStore: store } = await createRouters();
      jest
        .mocked(validateSandboxProviderAccess)
        .mockRejectedValueOnce(new SandboxGatewayUnreachableError({ cause: new Error('fetch failed') }));
      const response = await router.request('/', putInit(microsandboxBody));
      expect(response.status).toBe(422);
      expect(await response.text()).toBe('Sandbox gateway is not reachable');
      expect(await store.getSandboxProvider('default')).toBeUndefined();
    });
  });
});
