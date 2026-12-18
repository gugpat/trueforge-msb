import { down, up } from '../../../../src/db/postgres/migrations/20261214_000001_sandbox_environment_gateway_url';
import { PostgresSandboxEnvironmentStore } from '../../../../src/db/postgres/sandbox-environment-store/PostgresSandboxEnvironmentStore';
import { PostgresSandboxProviderStore } from '../../../../src/db/postgres/sandbox-provider-store/PostgresSandboxProviderStore';
import { NameSchema } from '../../../../src/schemas/common';
import { createPostgresTestDatabase, type PostgresTestDatabase } from '../testDatabase';

const describePg = process.env['PG_STORE_TESTS_ENABLED'] === '1' ? describe : describe.skip;
const PREVIOUS_MIGRATION = '20261211_000001_access_control_resource_role';
const TENANT = 'tenant-1';
const GATEWAY = 'https://msb-gateway.example.com';
const SUBJECT = { subject_id: 'u', subject_type: 'user' as const, subject_display_name: 'U' };

describePg('Postgres sandbox environment gateway_url migration', () => {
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

  async function addEnvironment(name: string, sandbox_provider: 'daytona' | 'microsandbox'): Promise<void> {
    await new PostgresSandboxEnvironmentStore(database().db).createEnvironment({
      tenant_id: TENANT,
      name: NameSchema.parse(name),
      description: '',
      created_by_subject: SUBJECT,
      synced_secrets: [],
      buildVersion: () =>
        Promise.resolve({
          version: 1,
          manifest: { name, resources: { cpu: 1, memory: 1, disk: 3 }, type: sandbox_provider, sandbox_provider },
          status: 'ready',
          status_reason: null,
          external_ref: `ref-${name}`,
          created_by_subject: SUBJECT,
        }),
    });
  }

  async function gatewayOf(name: string): Promise<unknown> {
    const store = new PostgresSandboxEnvironmentStore(database().db);
    return (await store.getEnvironment({ tenant_id: TENANT, name }))?.version.manifest.gateway_url;
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    await database()
      .db.transaction()
      .execute(transaction => (direction === 'up' ? up(transaction) : down(transaction)));
  }

  it('stamps microsandbox versions with the tenant gateway, is idempotent, and removes the stamp on down', async () => {
    await new PostgresSandboxProviderStore(database().db).upsertSandboxProvider({
      tenant_id: TENANT,
      manifest: {
        type: 'microsandbox',
        gateway_url: GATEWAY,
        auth: { api_key: 'msb-key' },
        exec_timeout_ms: 60_000,
        idle_timeout_minutes: 30,
        max_duration_minutes: 240,
      },
    });
    await addEnvironment('msb-env', 'microsandbox');
    await addEnvironment('dtn-env', 'daytona');

    await migrate('up');
    await migrate('up');

    expect(await gatewayOf('msb-env')).toBe(GATEWAY);
    expect(await gatewayOf('dtn-env')).toBeUndefined();

    await migrate('down');

    expect(await gatewayOf('msb-env')).toBeUndefined();
  });
});
