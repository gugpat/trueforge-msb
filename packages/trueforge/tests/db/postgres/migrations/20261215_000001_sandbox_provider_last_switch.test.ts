import { down, up } from '../../../../src/db/postgres/migrations/20261215_000001_sandbox_provider_last_switch';
import { PostgresSandboxProviderStore } from '../../../../src/db/postgres/sandbox-provider-store/PostgresSandboxProviderStore';
import { createPostgresTestDatabase, type PostgresTestDatabase } from '../testDatabase';

const describePg = process.env['PG_STORE_TESTS_ENABLED'] === '1' ? describe : describe.skip;
const PREVIOUS_MIGRATION = '20261214_000001_sandbox_environment_gateway_url';
const TENANT = 'tenant-1';
const LAST_SWITCH = { rebased: 1, failed: [{ environment_id: 'env-1', reason: 'secrets lost' }] };

describePg('Postgres sandbox provider last_switch migration', () => {
  let env: PostgresTestDatabase | undefined;

  beforeEach(async () => {
    env = await createPostgresTestDatabase(PREVIOUS_MIGRATION);
  }, 120_000);

  afterEach(async () => {
    await env?.teardown();
  });

  function database(): PostgresTestDatabase {
    if (env === undefined) {
      throw new Error('Postgres test environment unavailable despite globalSetup probe');
    }
    return env;
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    await database()
      .db.transaction()
      .execute(transaction => (direction === 'up' ? up(transaction) : down(transaction)));
  }

  it('adds an empty column on up and drops it on down, keeping the provider', async () => {
    const store = new PostgresSandboxProviderStore(database().db);
    await store.upsertSandboxProvider({
      tenant_id: TENANT,
      manifest: {
        type: 'daytona',
        auth: { api_key: 'dtn-test' },
        exec_timeout_ms: 60_000,
        auto_stop_interval_in_minutes: 5,
        auto_archive_interval_in_minutes: 60,
        auto_delete_interval_in_minutes: 7200,
      },
    });

    await migrate('up');
    expect((await store.getSandboxProvider(TENANT))?.last_switch).toBeUndefined();
    await store.setLastSwitch({ tenant_id: TENANT, last_switch: LAST_SWITCH });
    expect((await store.getSandboxProvider(TENANT))?.last_switch).toEqual(LAST_SWITCH);

    await migrate('down');
    await migrate('up');
    expect((await store.getSandboxProvider(TENANT))?.last_switch).toBeUndefined();
  });
});
