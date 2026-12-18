import { down, up } from '../../../../src/db/sqlite/migrations/20261214_000001_sandbox_environment_gateway_url';
import { SqliteSandboxEnvironmentStore } from '../../../../src/db/sqlite/sandbox-environment-store/SqliteSandboxEnvironmentStore';
import { SqliteSandboxProviderStore } from '../../../../src/db/sqlite/sandbox-provider-store/SqliteSandboxProviderStore';
import { NameSchema } from '../../../../src/schemas/common';
import { createSqliteTestDatabase, type SqliteTestDatabase } from '../testDatabase';

const TENANT = 'tenant-1';
const GATEWAY = 'https://msb-gateway.example.com';
const SUBJECT = { subject_id: 'u', subject_type: 'user' as const, subject_display_name: 'U' };

describe('SQLite sandbox environment gateway_url migration', () => {
  let env: SqliteTestDatabase;

  beforeEach(async () => {
    env = await createSqliteTestDatabase();
  });

  afterEach(async () => {
    await env.teardown();
  });

  async function addEnvironment(name: string, sandbox_provider: 'daytona' | 'microsandbox'): Promise<void> {
    await new SqliteSandboxEnvironmentStore(env.db).createEnvironment({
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
    const loaded = await new SqliteSandboxEnvironmentStore(env.db).getEnvironment({ tenant_id: TENANT, name });
    return loaded?.version.manifest.gateway_url;
  }

  it('stamps microsandbox versions with the tenant gateway and removes the stamp on down', async () => {
    await new SqliteSandboxProviderStore(env.db).upsertSandboxProvider({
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

    await up(env.db);

    expect(await gatewayOf('msb-env')).toBe(GATEWAY);
    expect(await gatewayOf('dtn-env')).toBeUndefined();

    await down(env.db);

    expect(await gatewayOf('msb-env')).toBeUndefined();
  });
});
