import { migrateSqliteToLatest } from '../../../src/db/migrateSqlite';
import { createSqliteDb } from '../../../src/db/sqlite/client';
import { SqliteSandboxEnvironmentStore } from '../../../src/db/sqlite/sandbox-environment-store/SqliteSandboxEnvironmentStore';
import { resolveSandboxEnvironment } from '../../../src/runtime/sessionResources';
import { ensureReservedSandboxEnvironment } from '../../../src/sandbox/environment/reservedEnv';
import { buildNextVersion, resolveSandboxEnvironmentIdentity } from '../../../src/sandbox/environment/version';
import { NameSchema } from '../../../src/schemas/common';
import { RESERVED_SANDBOX_ENVIRONMENT_NAME } from '../../../src/schemas/sandboxEnvironment';

const TENANT = 'default';
const SUBJECT = { subject_id: 'user-1', subject_type: 'user' as const, subject_display_name: 'User' };
const RESERVED = RESERVED_SANDBOX_ENVIRONMENT_NAME;

/** Reserved environment created the production way for a Daytona tenant, then built. */
async function setupDaytonaTenant(): Promise<SqliteSandboxEnvironmentStore> {
  const db = createSqliteDb(':memory:');
  await migrateSqliteToLatest(db);
  const store = new SqliteSandboxEnvironmentStore(db);
  const created = await ensureReservedSandboxEnvironment({
    store,
    tenant_id: TENANT,
    created_by_subject: SUBJECT,
    identity: resolveSandboxEnvironmentIdentity({ type: 'daytona' }),
    resetPending: false,
  });
  await store.markVersionReady({ environment_version_id: created.version.id });
  return store;
}

/** Appends a version built for microsandbox, as a provider switch does. */
async function appendMicrosandboxVersion(
  store: SqliteSandboxEnvironmentStore,
  outcome: { status: 'pending' } | { status: 'failed'; reason: string },
): Promise<void> {
  const identity = resolveSandboxEnvironmentIdentity({ type: 'microsandbox' });
  await store.upsertEnvironment({
    tenant_id: TENANT,
    name: NameSchema.parse(RESERVED),
    description: '',
    created_by_subject: SUBJECT,
    synced_secrets: [],
    buildVersion: ({ existing_version, existing_manifest, existing_external_ref }) =>
      Promise.resolve({
        ...buildNextVersion({
          ...(existing_version !== undefined ? { existing_version } : {}),
          ...(existing_manifest ? { previous_manifest: existing_manifest } : {}),
          ...(existing_external_ref ? { previous_external_ref: existing_external_ref } : {}),
          manifest: { name: RESERVED, resources: { cpu: 1, memory: 1, disk: 3 } },
          identity,
          force_new_external_ref: true,
        }),
        ...(outcome.status === 'failed' ? { status: 'failed' as const, status_reason: outcome.reason } : {}),
        created_by_subject: SUBJECT,
      }),
  });
}

describe('resolveSandboxEnvironment across a provider switch', () => {
  it('keeps resolving a legacy Daytona environment for a Daytona provider', async () => {
    const store = await setupDaytonaTenant();

    const named = await resolveSandboxEnvironment({
      tenant_id: TENANT,
      name: RESERVED,
      identity: resolveSandboxEnvironmentIdentity({ type: 'daytona' }),
      sandboxEnvironmentStore: store,
    });
    const fallback = await resolveSandboxEnvironment({
      tenant_id: TENANT,
      name: undefined,
      identity: resolveSandboxEnvironmentIdentity({ type: 'daytona' }),
      sandboxEnvironmentStore: store,
    });

    expect(named?.snapshot_ref).toEqual(expect.any(String));
    expect(fallback?.snapshot_ref).toBe(named?.snapshot_ref);
  });

  it('answers 422 "being rebuilt" while the new provider version is pending', async () => {
    const store = await setupDaytonaTenant();
    await appendMicrosandboxVersion(store, { status: 'pending' });

    const message = `Sandbox environment "${RESERVED}" is being rebuilt for the new sandbox provider — retry shortly`;
    await expect(
      resolveSandboxEnvironment({
        tenant_id: TENANT,
        name: RESERVED,
        identity: resolveSandboxEnvironmentIdentity({ type: 'microsandbox' }),
        sandboxEnvironmentStore: store,
      }),
    ).rejects.toMatchObject({ status: 422, message });
    await expect(
      resolveSandboxEnvironment({
        tenant_id: TENANT,
        name: undefined,
        identity: resolveSandboxEnvironmentIdentity({ type: 'microsandbox' }),
        sandboxEnvironmentStore: store,
      }),
    ).rejects.toMatchObject({ status: 422, message });
  });

  it('answers 422 with the failure reason when the new provider version failed', async () => {
    const store = await setupDaytonaTenant();
    await appendMicrosandboxVersion(store, { status: 'failed', reason: 'Secrets could not be created' });

    await expect(
      resolveSandboxEnvironment({
        tenant_id: TENANT,
        name: RESERVED,
        identity: resolveSandboxEnvironmentIdentity({ type: 'microsandbox' }),
        sandboxEnvironmentStore: store,
      }),
    ).rejects.toMatchObject({
      status: 422,
      message: `Sandbox environment "${RESERVED}" build failed (Secrets could not be created)`,
    });
  });

  it('answers 422 "being rebuilt" for a version built at another microsandbox gateway', async () => {
    const db = createSqliteDb(':memory:');
    await migrateSqliteToLatest(db);
    const store = new SqliteSandboxEnvironmentStore(db);
    const gatewayA = resolveSandboxEnvironmentIdentity({
      type: 'microsandbox',
      gateway_url: 'https://gw-a.example.com',
    });
    const created = await ensureReservedSandboxEnvironment({
      store,
      tenant_id: TENANT,
      created_by_subject: SUBJECT,
      identity: gatewayA,
      resetPending: false,
    });
    await store.markVersionReady({ environment_version_id: created.version.id });

    await expect(
      resolveSandboxEnvironment({
        tenant_id: TENANT,
        name: undefined,
        identity: resolveSandboxEnvironmentIdentity({ type: 'microsandbox', gateway_url: 'https://gw-b.example.com' }),
        sandboxEnvironmentStore: store,
      }),
    ).rejects.toMatchObject({ status: 422 });
    const sameGateway = await resolveSandboxEnvironment({
      tenant_id: TENANT,
      name: undefined,
      identity: resolveSandboxEnvironmentIdentity({ type: 'microsandbox', gateway_url: 'https://GW-A.example.com/' }),
      sandboxEnvironmentStore: store,
    });
    expect(sameGateway?.snapshot_ref).toEqual(expect.any(String));
  });
});
