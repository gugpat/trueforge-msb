import { down, up } from '../../../../src/db/sqlite/migrations/20261215_000001_sandbox_provider_last_switch';
import { SqliteSandboxProviderStore } from '../../../../src/db/sqlite/sandbox-provider-store/SqliteSandboxProviderStore';
import { createSqliteTestDatabase, type SqliteTestDatabase } from '../testDatabase';

const TENANT = 'tenant-1';
const LAST_SWITCH = { rebased: 1, failed: [{ environment_id: 'env-1', reason: 'secrets lost' }] };

describe('SQLite sandbox provider last_switch migration', () => {
  let env: SqliteTestDatabase;

  beforeEach(async () => {
    env = await createSqliteTestDatabase();
  });

  afterEach(async () => {
    await env.teardown();
  });

  it('drops the column on down and re-adds it empty on up, keeping the provider', async () => {
    const store = new SqliteSandboxProviderStore(env.db);
    const manifest = {
      type: 'daytona' as const,
      auth: { api_key: 'dtn-test' },
      exec_timeout_ms: 60_000,
      auto_stop_interval_in_minutes: 5,
      auto_archive_interval_in_minutes: 60,
      auto_delete_interval_in_minutes: 7200,
    };
    await store.upsertSandboxProvider({ tenant_id: TENANT, manifest });
    await store.setLastSwitch({ tenant_id: TENANT, last_switch: LAST_SWITCH });

    await down(env.db);
    await up(env.db);

    const restored = await store.getSandboxProvider(TENANT);
    expect(restored?.manifest).toEqual(manifest);
    expect(restored?.last_switch).toBeUndefined();
    await store.setLastSwitch({ tenant_id: TENANT, last_switch: LAST_SWITCH });
    expect((await store.getSandboxProvider(TENANT))?.last_switch).toEqual(LAST_SWITCH);
  });
});
