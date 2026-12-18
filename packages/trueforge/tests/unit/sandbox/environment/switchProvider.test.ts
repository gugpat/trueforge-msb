import { MicrosandboxGatewayError } from '@truefoundry/trueforge-core/core';
import { createLogger, type Logger } from 'winston';
import { migrateSqliteToLatest } from '../../../../src/db/migrateSqlite';
import type {
  ExistingSandboxEnvironmentVersion,
  ISandboxEnvironmentStore,
  SandboxEnvironmentSecretRecord,
  SandboxEnvironmentWithVersion,
  UpsertSandboxEnvironmentInput,
} from '../../../../src/db/sandboxEnvironmentStore';
import type { ISandboxProviderStore, SandboxProviderRecord } from '../../../../src/db/sandboxProviderStore';
import { createSqliteDb } from '../../../../src/db/sqlite/client';
import { SqliteSandboxEnvironmentStore } from '../../../../src/db/sqlite/sandbox-environment-store/SqliteSandboxEnvironmentStore';
import {
  rebaseEnvironmentsOnProviderSwitch,
  SandboxProviderChangedError,
} from '../../../../src/sandbox/environment/switchProvider';
import * as providerUtils from '../../../../src/sandbox/providerUtils';
import { NameSchema } from '../../../../src/schemas/common';
import type { StoredSandboxEnvironmentManifest } from '../../../../src/schemas/sandboxEnvironment';
import { SECRET_REDACTION } from '../../../../src/utils/secretRedaction';

jest.mock('../../../../src/sandbox/providerUtils', () => {
  const actual = jest.requireActual<typeof import('../../../../src/sandbox/providerUtils')>(
    '../../../../src/sandbox/providerUtils',
  );
  return { ...actual, toSandboxProviderFromRecord: jest.fn() };
});

const logger = createLogger({ silent: true });
const TENANT = 'tenant-1';
const SUBJECT = { subject_id: 'user-1', subject_type: 'user' as const, subject_display_name: 'User' };

const PREVIOUS_RECORD: SandboxProviderRecord = {
  tenant_id: TENANT,
  manifest: {
    type: 'daytona',
    auth: { api_key: 'dtn-key' },
    exec_timeout_ms: 60_000,
    auto_stop_interval_in_minutes: 5,
    auto_archive_interval_in_minutes: 60,
    auto_delete_interval_in_minutes: 7200,
  },
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};
const NEXT_RECORD: SandboxProviderRecord = {
  tenant_id: TENANT,
  manifest: {
    type: 'microsandbox',
    gateway_url: 'https://msb-gateway.example.com',
    auth: { api_key: 'msb-key' },
    exec_timeout_ms: 60_000,
    idle_timeout_minutes: 30,
    max_duration_minutes: 240,
  },
  created_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};

function storedManifest({
  name,
  secretValue,
}: {
  name: string;
  secretValue?: string;
}): StoredSandboxEnvironmentManifest {
  return {
    name,
    resources: { cpu: 1, memory: 1, disk: 3 },
    type: 'daytona',
    sandbox_provider: 'daytona',
    ...(secretValue === undefined
      ? {}
      : { networking: { secrets: [{ env: 'API_TOKEN', value: secretValue, hosts: ['api.example.com'] }] } }),
  };
}

function withVersion({
  id,
  name,
  manifest,
}: {
  id: string;
  name: string;
  manifest: StoredSandboxEnvironmentManifest;
}): SandboxEnvironmentWithVersion {
  return {
    environment: {
      id,
      tenant_id: TENANT,
      name: NameSchema.parse(name),
      description: '',
      active_version: 1,
      lifecycle_stage: 'active',
      enabled: true,
      is_default: false,
      created_by_subject: SUBJECT,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
    version: {
      id: `${id}-v1`,
      environment_id: id,
      version: 1,
      manifest,
      status: 'ready',
      status_reason: null,
      external_ref: `trueforge-old-${id}`,
      internal_metadata: { secrets: [] },
      created_by_subject: SUBJECT,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
  };
}

function secretRow(environment_id: string): SandboxEnvironmentSecretRecord {
  return {
    id: `row-${environment_id}`,
    tenant_id: TENANT,
    environment_id,
    secret_name: 'API_TOKEN',
    external_secret_name: 'trueforge-old-secret',
    external_secret_id: `old-secret-id-${environment_id}`,
    description: '',
    hash: 'hash',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

/** Fake store: upsert runs the caller's buildVersion and records the written version. */
function makeStore(environments: SandboxEnvironmentWithVersion[]) {
  const written: {
    environment_id: string;
    input: UpsertSandboxEnvironmentInput;
    version: number;
    external_ref: string;
  }[] = [];
  const store = {
    listEnvironments: jest.fn().mockResolvedValue({ data: environments, pagination: { limit: environments.length } }),
    listSecretsByEnvironment: jest.fn(({ environment_id }: { environment_id: string }) =>
      Promise.resolve([secretRow(environment_id)]),
    ),
    upsertEnvironment: jest.fn(async (input: UpsertSandboxEnvironmentInput) => {
      const current = environments.find(item => item.environment.name === input.name);
      if (current === undefined) {
        throw new Error('unknown environment');
      }
      const existing: ExistingSandboxEnvironmentVersion = {
        environment_id: current.environment.id,
        existing_version: current.version.version,
        existing_manifest: current.version.manifest,
        existing_external_ref: current.version.external_ref,
      };
      const built = await input.buildVersion(existing);
      written.push({
        environment_id: current.environment.id,
        input,
        version: built.version,
        external_ref: built.external_ref,
      });
      return {
        ...current,
        version: {
          ...current.version,
          id: `${current.environment.id}-v${String(built.version)}`,
          version: built.version,
          manifest: built.manifest,
          status: built.status,
          external_ref: built.external_ref,
        },
      };
    }),
    markVersionFailed: jest.fn().mockResolvedValue(undefined),
  };
  return { store, written, asStore: store as unknown as ISandboxEnvironmentStore };
}

function mockProviders({ previous, next }: { previous: Record<string, unknown>; next: Record<string, unknown> }): void {
  jest
    .mocked(providerUtils.toSandboxProviderFromRecord)
    .mockImplementation(
      ({ record }) => ({ envSupported: true, ...(record === PREVIOUS_RECORD ? previous : next) }) as never,
    );
}

describe('rebaseEnvironmentsOnProviderSwitch', () => {
  beforeEach(() => {
    jest.mocked(providerUtils.toSandboxProviderFromRecord).mockReset();
  });

  const getSandboxProvider = jest.fn<Promise<SandboxProviderRecord | undefined>, [string]>();
  const providerStore = { getSandboxProvider } as unknown as ISandboxProviderStore;
  beforeEach(() => {
    getSandboxProvider.mockReset().mockResolvedValue(NEXT_RECORD);
  });

  const run = (
    store: ISandboxEnvironmentStore,
    options: { previous?: SandboxProviderRecord | undefined; log?: Logger } = {},
  ) =>
    rebaseEnvironmentsOnProviderSwitch({
      deps: { sandboxEnvironmentStore: store, sandboxProviderStore: providerStore },
      tenant_id: TENANT,
      previous: 'previous' in options ? options.previous : PREVIOUS_RECORD,
      next: NEXT_RECORD,
      logger: options.log ?? logger,
    });

  it('rebases every environment onto the new provider with fresh refs', async () => {
    const envs = [
      withVersion({ id: 'env-1', name: 'default', manifest: storedManifest({ name: 'default' }) }),
      withVersion({ id: 'env-2', name: 'custom', manifest: storedManifest({ name: 'custom' }) }),
    ];
    const { asStore, written } = makeStore(envs);
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret: jest.fn() } });

    const result = await run(asStore);

    expect(result).toEqual({ rebased: ['env-1', 'env-2'], failed: [] });
    expect(written).toHaveLength(2);
    for (const [index, entry] of written.entries()) {
      expect(entry.version).toBe(2);
      expect(entry.external_ref).not.toBe(`trueforge-old-${envs[index]?.environment.id ?? ''}`);
      const built = await entry.input.buildVersion({
        environment_id: entry.environment_id,
        existing_version: 1,
        existing_manifest: envs[index]?.version.manifest ?? storedManifest({ name: 'x' }),
        existing_external_ref: 'trueforge-old',
      });
      expect(built.status).toBe('pending');
      expect(built.manifest).toMatchObject({ type: 'microsandbox', sandbox_provider: 'microsandbox' });
    }
  });

  it('re-creates secrets at the new provider with stored plaintext values (defensive: real stores keep values redacted)', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: 'real-value' }),
      }),
    ];
    const { asStore, written } = makeStore(envs);
    const createSecret = jest.fn().mockResolvedValue({ id: 'new-secret-id' });
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret } });

    const result = await run(asStore);

    expect(result.rebased).toEqual(['env-1']);
    expect(createSecret).toHaveBeenCalledTimes(1);
    expect(createSecret).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'real-value', hosts: ['api.example.com'] }),
    );
    expect(written[0]?.input.synced_secrets).toEqual([
      expect.objectContaining({ secret_name: 'API_TOKEN', external_secret_id: 'new-secret-id' }),
    ]);
  });

  it('leaves an environment saved during the rebase alone and deletes the secrets it just created', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: 'real-value' }),
      }),
    ];
    const { asStore, written } = makeStore(envs);
    const createSecret = jest.fn(() => {
      // A concurrent PUT lands while the gateway call is in flight.
      const current = envs[0];
      if (current !== undefined) {
        envs[0] = { ...current, version: { ...current.version, version: 2 } };
      }
      return Promise.resolve({ id: 'new-secret-id' });
    });
    const nextDeleteSecret = jest.fn();
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret, deleteSecret: nextDeleteSecret } });

    const result = await run(asStore);

    expect(result).toEqual({ rebased: [], failed: [] });
    expect(written).toHaveLength(0);
    expect(nextDeleteSecret).toHaveBeenCalledWith({ secretId: 'new-secret-id' });
  });

  it('does not rebase over an environment deleted and recreated under the same name', async () => {
    const envs = [withVersion({ id: 'env-1', name: 'custom', manifest: storedManifest({ name: 'custom' }) })];
    const { asStore, written } = makeStore(envs);
    const createSecret = jest.fn();
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret, deleteSecret: jest.fn() } });
    // The recreated row has a new id but the same latest version number.
    envs[0] = withVersion({ id: 'env-1b', name: 'custom', manifest: storedManifest({ name: 'custom' }) });
    jest.mocked(asStore.listEnvironments).mockResolvedValueOnce({
      data: [withVersion({ id: 'env-1', name: 'custom', manifest: storedManifest({ name: 'custom' }) })],
      pagination: { limit: 1 },
    });

    const result = await run(asStore);

    expect(result).toEqual({ rebased: [], failed: [] });
    expect(written).toHaveLength(0);
  });

  it('deletes old provider secrets best-effort', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: 'real-value' }),
      }),
    ];
    const { asStore } = makeStore(envs);
    const deleteSecret = jest.fn().mockRejectedValue(new Error('old provider unreachable'));
    mockProviders({ previous: { deleteSecret }, next: { createSecret: jest.fn().mockResolvedValue({ id: 'n' }) } });

    const result = await run(asStore);

    expect(deleteSecret).toHaveBeenCalledWith({ secretId: 'old-secret-id-env-1' });
    expect(result).toEqual({ rebased: ['env-1'], failed: [] });
  });

  it('rebases microsandbox environments on a gateway move and deletes old secrets through the old gateway', async () => {
    const msbManifest: StoredSandboxEnvironmentManifest = {
      ...storedManifest({ name: 'custom', secretValue: 'real-value' }),
      type: 'microsandbox',
      sandbox_provider: 'microsandbox',
      gateway_url: 'https://old-gateway.example.com',
    };
    const envs = [withVersion({ id: 'env-1', name: 'custom', manifest: msbManifest })];
    const { asStore, written } = makeStore(envs);
    const oldGateway: SandboxProviderRecord = {
      ...NEXT_RECORD,
      manifest: {
        type: 'microsandbox',
        gateway_url: 'https://old-gateway.example.com',
        auth: { api_key: 'msb-old-key' },
        exec_timeout_ms: 60_000,
        idle_timeout_minutes: 30,
        max_duration_minutes: 240,
      },
    };
    const deleteSecret = jest.fn().mockResolvedValue(undefined);
    const createSecret = jest.fn().mockResolvedValue({ id: 'new-secret-id' });
    jest
      .mocked(providerUtils.toSandboxProviderFromRecord)
      .mockImplementation(
        ({ record }) =>
          ({ envSupported: true, ...(record === oldGateway ? { deleteSecret } : { createSecret }) }) as never,
      );

    const result = await run(asStore, { previous: oldGateway });

    expect(result).toEqual({ rebased: ['env-1'], failed: [] });
    expect(deleteSecret).toHaveBeenCalledWith({ secretId: 'old-secret-id-env-1' });
    expect(createSecret).toHaveBeenCalledTimes(1);
    expect(written[0]?.external_ref).not.toBe('trueforge-old-env-1');
  });

  it('never deletes secrets through a previous gateway the environment was not built at', async () => {
    const msbManifest: StoredSandboxEnvironmentManifest = {
      ...storedManifest({ name: 'custom', secretValue: 'real-value' }),
      type: 'microsandbox',
      sandbox_provider: 'microsandbox',
      gateway_url: 'https://gateway-a.example.com',
    };
    const { asStore } = makeStore([withVersion({ id: 'env-1', name: 'custom', manifest: msbManifest })]);
    const gatewayB: SandboxProviderRecord = {
      ...NEXT_RECORD,
      manifest: {
        type: 'microsandbox',
        gateway_url: 'https://gateway-b.example.com',
        auth: { api_key: 'msb-b-key' },
        exec_timeout_ms: 60_000,
        idle_timeout_minutes: 30,
        max_duration_minutes: 240,
      },
    };
    const deleteSecret = jest.fn().mockResolvedValue(undefined);
    jest
      .mocked(providerUtils.toSandboxProviderFromRecord)
      .mockImplementation(
        () => ({ envSupported: true, deleteSecret, createSecret: jest.fn().mockResolvedValue({ id: 'n' }) }) as never,
      );

    const result = await run(asStore, { previous: gatewayB });

    expect(result).toEqual({ rebased: ['env-1'], failed: [] });
    expect(deleteSecret).not.toHaveBeenCalled();
  });

  it('marks an environment failed when secret creation fails and continues', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'broken',
        manifest: storedManifest({ name: 'broken', secretValue: 'real-value' }),
      }),
      withVersion({ id: 'env-2', name: 'plain', manifest: storedManifest({ name: 'plain' }) }),
    ];
    const { asStore, store, written } = makeStore(envs);
    const createSecret = jest.fn().mockRejectedValue(new Error('gateway down'));
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret } });

    const result = await run(asStore);

    const reason =
      'Secrets could not be created at the new sandbox provider; re-enter API_TOKEN and save the environment again.';
    expect(result).toEqual({ rebased: ['env-2'], failed: [{ environment_id: 'env-1', reason, version: 2 }] });
    // The failed status is part of the version write itself: no window where it is buildable.
    expect(store.markVersionFailed).not.toHaveBeenCalled();
    expect(written.map(entry => entry.environment_id)).toEqual(['env-1', 'env-2']);
    expect(written[0]?.input.synced_secrets).toEqual([]);
    const built = await written[0]?.input.buildVersion({
      environment_id: 'env-1',
      existing_version: 1,
      existing_manifest: storedManifest({ name: 'broken', secretValue: 'real-value' }),
      existing_external_ref: 'trueforge-old-env-1',
    });
    expect(built).toMatchObject({ status: 'failed', status_reason: reason });
    expect(built?.manifest.networking?.secrets).toEqual([]);
  });

  it('fails an environment whose stored secret values are redacted without calling the provider', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: SECRET_REDACTION }),
      }),
    ];
    const { asStore, store } = makeStore(envs);
    const createSecret = jest.fn();
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret } });

    const result = await run(asStore);

    expect(result.failed).toHaveLength(1);
    expect(createSecret).not.toHaveBeenCalled();
    expect(store.markVersionFailed).not.toHaveBeenCalled();
  });

  it('persists a failed secret-bearing environment through a real store', async () => {
    const db = createSqliteDb(':memory:');
    await migrateSqliteToLatest(db);
    const real = new SqliteSandboxEnvironmentStore(db);
    const name = NameSchema.parse('custom');
    await real.createEnvironment({
      tenant_id: TENANT,
      name,
      description: '',
      created_by_subject: SUBJECT,
      synced_secrets: [{ secret_name: 'API_TOKEN', external_secret_name: 'old', external_secret_id: 'old-id' }],
      buildVersion: () =>
        Promise.resolve({
          version: 1,
          manifest: storedManifest({ name: 'custom', secretValue: 'real-value' }),
          status: 'pending',
          status_reason: null,
          external_ref: 'trueforge-old',
          created_by_subject: SUBJECT,
        }),
    });
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret: jest.fn() } });

    const result = await run(real);

    expect(result.failed).toHaveLength(1);
    const loaded = await real.getEnvironment({ tenant_id: TENANT, name: 'custom' });
    expect(loaded?.version).toMatchObject({
      version: 2,
      status: 'failed',
      external_ref: expect.not.stringMatching('^trueforge-old$'),
    });
    expect(loaded?.version.manifest).toMatchObject({ type: 'microsandbox', sandbox_provider: 'microsandbox' });
  });

  it('names the affected secrets in the reason without leaking values or hosts', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: SECRET_REDACTION }),
      }),
    ];
    const { asStore } = makeStore(envs);
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret: jest.fn() } });

    const result = await run(asStore);

    const reason = result.failed[0]?.reason ?? '';
    expect(reason).toContain('API_TOKEN');
    expect(reason).not.toContain('api.example.com');
    expect(reason).not.toContain(SECRET_REDACTION);
  });

  it('isolates unexpected per-environment errors and continues with the next environment', async () => {
    const envs = [
      withVersion({ id: 'env-1', name: 'first', manifest: storedManifest({ name: 'first' }) }),
      withVersion({ id: 'env-2', name: 'second', manifest: storedManifest({ name: 'second' }) }),
    ];
    const { asStore, store } = makeStore(envs);
    store.upsertEnvironment.mockImplementationOnce(() => Promise.reject(new Error('version conflict secret-detail')));
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret: jest.fn() } });

    const result = await run(asStore);

    expect(result.rebased).toEqual(['env-2']);
    expect(result.failed).toEqual([
      { environment_id: 'env-1', reason: expect.not.stringContaining('secret-detail'), version: 1 },
    ]);
  });

  it('skips environments whose latest version already targets the new provider without building providers', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'done',
        manifest: { ...storedManifest({ name: 'done' }), type: 'microsandbox', sandbox_provider: 'microsandbox' },
      }),
    ];
    const { asStore, store } = makeStore(envs);

    const result = await run(asStore);

    expect(result).toEqual({ rebased: [], failed: [] });
    expect(store.upsertEnvironment).not.toHaveBeenCalled();
    expect(store.listSecretsByEnvironment).not.toHaveBeenCalled();
    expect(providerUtils.toSandboxProviderFromRecord).not.toHaveBeenCalled();
  });

  it('rebases only the leftovers of an earlier partial rebase', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'done',
        manifest: { ...storedManifest({ name: 'done' }), type: 'microsandbox', sandbox_provider: 'microsandbox' },
      }),
      withVersion({ id: 'env-2', name: 'left', manifest: storedManifest({ name: 'left' }) }),
    ];
    const { asStore, written } = makeStore(envs);
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret: jest.fn() } });

    const result = await run(asStore);

    expect(result).toEqual({ rebased: ['env-2'], failed: [] });
    expect(written.map(entry => entry.environment_id)).toEqual(['env-2']);
  });

  it('never deletes old secrets through the new provider when the previous provider is gone', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: 'real-value' }),
      }),
    ];
    const { asStore, store } = makeStore(envs);
    const nextDelete = jest.fn();
    mockProviders({
      previous: {},
      next: { createSecret: jest.fn().mockResolvedValue({ id: 'new-id' }), deleteSecret: nextDelete },
    });

    const result = await run(asStore, { previous: undefined });

    expect(result).toEqual({ rebased: ['env-1'], failed: [] });
    expect(nextDelete).not.toHaveBeenCalled();
    expect(store.listSecretsByEnvironment).not.toHaveBeenCalled();
    expect(jest.mocked(providerUtils.toSandboxProviderFromRecord).mock.calls.map(([input]) => input.record)).toEqual([
      NEXT_RECORD,
    ]);
  });

  it('logs gateway error name, status and code but never the message', async () => {
    const envs = [
      withVersion({
        id: 'env-1',
        name: 'custom',
        manifest: storedManifest({ name: 'custom', secretValue: 'real-value' }),
      }),
    ];
    const { asStore } = makeStore(envs);
    const gatewayError = new MicrosandboxGatewayError(503, 'unavailable', {
      message: 'detail-that-must-not-leak',
      cause: undefined,
    });
    mockProviders({
      previous: { deleteSecret: jest.fn().mockRejectedValue(gatewayError) },
      next: { createSecret: jest.fn().mockRejectedValue(gatewayError) },
    });
    const warn = jest.fn();
    const log = { warn, error: jest.fn(), info: jest.fn() } as unknown as Logger;

    await run(asStore, { log });

    const metas = warn.mock.calls.map(call => call[1] as Record<string, unknown>);
    // Secret calls wrap the gateway error; status/code come from its cause.
    expect(metas).toHaveLength(2);
    for (const meta of metas) {
      expect(meta).toEqual({
        environment_id: 'env-1',
        error_name: 'SandboxEnvironmentSecretSyncError',
        error_status: 503,
        error_code: 'unavailable',
      });
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain('detail-that-must-not-leak');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('real-value');
  });

  it('gives up on a hanging old-provider secret delete and skips the old provider afterwards', async () => {
    jest.useFakeTimers();
    try {
      const envs = [
        withVersion({ id: 'env-1', name: 'first', manifest: storedManifest({ name: 'first' }) }),
        withVersion({ id: 'env-2', name: 'second', manifest: storedManifest({ name: 'second' }) }),
      ];
      const { asStore } = makeStore(envs);
      const deleteSecret = jest.fn(() => new Promise(() => undefined));
      // Microsandbox deletes carry no 5 s cap of their own, only the gateway's 30 s.
      mockProviders({ previous: { type: 'microsandbox', deleteSecret }, next: { createSecret: jest.fn() } });

      const pending = run(asStore);
      await jest.advanceTimersByTimeAsync(providerUtils.DAYTONA_RPC_TIMEOUT_MS);

      await expect(pending).resolves.toEqual({ rebased: ['env-1', 'env-2'], failed: [] });
      expect(deleteSecret).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops before writing once a newer save replaced the provider, and deletes the secrets it created', async () => {
    const envs = [
      withVersion({ id: 'env-1', name: 'first', manifest: storedManifest({ name: 'first', secretValue: 'v' }) }),
      withVersion({ id: 'env-2', name: 'second', manifest: storedManifest({ name: 'second' }) }),
    ];
    const { asStore, written } = makeStore(envs);
    const nextDeleteSecret = jest.fn();
    const createSecret = jest.fn(() => {
      // Another save stores a different provider while this one talks to the gateway.
      getSandboxProvider.mockResolvedValue({ ...NEXT_RECORD, manifest: PREVIOUS_RECORD.manifest });
      return Promise.resolve({ id: 'new-secret-id' });
    });
    mockProviders({ previous: { deleteSecret: jest.fn() }, next: { createSecret, deleteSecret: nextDeleteSecret } });

    await expect(run(asStore)).rejects.toBeInstanceOf(SandboxProviderChangedError);

    expect(written).toHaveLength(0);
    expect(nextDeleteSecret).toHaveBeenCalledWith({ secretId: 'new-secret-id' });
  });
});
