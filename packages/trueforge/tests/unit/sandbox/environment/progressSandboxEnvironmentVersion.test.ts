import { MicrosandboxGatewayError, SANDBOX_BUILD_NOT_STARTED_REASON } from '@truefoundry/trueforge-core/core';
import { HTTPException } from 'hono/http-exception';
import { createLogger } from 'winston';
import type { ISandboxEnvironmentStore } from '../../../../src/db/sandboxEnvironmentStore';
import type { ISandboxProviderStore } from '../../../../src/db/sandboxProviderStore';
import { progressSandboxEnvironmentVersion } from '../../../../src/sandbox/environment/progressVersion';
import * as providerUtils from '../../../../src/sandbox/providerUtils';

jest.mock('../../../../src/sandbox/providerUtils', () => {
  const actual = jest.requireActual<typeof import('../../../../src/sandbox/providerUtils')>(
    '../../../../src/sandbox/providerUtils',
  );
  return { ...actual, toSandboxProviderFromRecord: jest.fn() };
});

const logger = createLogger({ silent: true });

const PENDING = {
  id: 'ver-1',
  tenant_id: 'tenant-1',
  environment_id: 'env-1',
  environment_name: 'pyjokes-env',
  version: 1,
  external_ref: 'trueforge-abc',
  manifest: {
    name: 'pyjokes-env',
    resources: { cpu: 1, memory: 1, disk: 3 },
    type: 'daytona' as const,
    sandbox_provider: 'daytona' as const,
    image: { type: 'build' as const, build_script: 'pip install pyjokes' },
  },
  internal_metadata: { secrets: [] as { key: string; id: string }[] },
};

const PROVIDER_RECORD = {
  tenant_id: 'tenant-1',
  manifest: {
    type: 'daytona' as const,
    auth: { api_key: 'dtn-test' },
    exec_timeout_ms: 60_000,
    auto_stop_interval_in_minutes: 5,
    auto_archive_interval_in_minutes: 60,
    auto_delete_interval_in_minutes: 7200,
  },
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function makeStores(options?: { pending?: typeof PENDING | null; provider?: typeof PROVIDER_RECORD | null }) {
  const pending = options?.pending === null ? undefined : (options?.pending ?? PENDING);
  const provider = options?.provider === null ? undefined : (options?.provider ?? PROVIDER_RECORD);
  const sandboxEnvironmentStore = {
    getSandboxEnvironmentVersion: jest.fn().mockResolvedValue(pending),
    markVersionReady: jest.fn().mockResolvedValue(undefined),
    markVersionFailed: jest.fn().mockResolvedValue(undefined),
    listSecretsByEnvironment: jest.fn().mockResolvedValue([]),
  };
  return {
    sandboxEnvironmentStore: sandboxEnvironmentStore as unknown as ISandboxEnvironmentStore,
    sandboxProviderStore: {
      getSandboxProvider: jest.fn().mockResolvedValue(provider),
    } as unknown as ISandboxProviderStore,
    envStore: sandboxEnvironmentStore,
  };
}

function mockProvider(methods: Record<string, jest.Mock | boolean>): void {
  jest.mocked(providerUtils.toSandboxProviderFromRecord).mockReturnValue({ envSupported: true, ...methods } as never);
}

describe('progressSandboxEnvironmentVersion', () => {
  beforeEach(() => {
    jest.mocked(providerUtils.toSandboxProviderFromRecord).mockReset();
  });

  it('throws 404 when the version is missing', async () => {
    const { sandboxEnvironmentStore, sandboxProviderStore } = makeStores({ pending: null });
    const warn = jest.spyOn(logger, 'warn');
    await expect(
      progressSandboxEnvironmentVersion({
        sandboxEnvironmentStore,
        sandboxProviderStore,
        environment_version_id: 'missing',
        logger,
      }),
    ).rejects.toMatchObject({ status: 404 } satisfies Partial<HTTPException>);
    expect(warn).toHaveBeenCalledWith('Sandbox environment version not found', {
      environment_version_id: 'missing',
    });
  });

  it('marks ready when getBuildStatus reports ready', async () => {
    const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores();
    mockProvider({
      getBuildStatus: jest.fn().mockResolvedValue({ status: 'ready', reason: null, metadata: null }),
      build: jest.fn(),
    });

    await progressSandboxEnvironmentVersion({
      sandboxEnvironmentStore,
      sandboxProviderStore,
      environment_version_id: 'ver-1',
      logger,
    });

    expect(envStore.markVersionReady).toHaveBeenCalledWith({
      environment_version_id: 'ver-1',
    });
  });

  it('calls build when snapshot has not started, then marks ready', async () => {
    const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores();
    const build = jest.fn().mockResolvedValue({ status: 'ready', reason: null, metadata: null });
    mockProvider({
      getBuildStatus: jest.fn().mockResolvedValue({
        status: 'pending',
        reason: SANDBOX_BUILD_NOT_STARTED_REASON,
        metadata: null,
      }),
      build,
    });

    await progressSandboxEnvironmentVersion({
      sandboxEnvironmentStore,
      sandboxProviderStore,
      environment_version_id: 'ver-1',
      logger,
    });

    expect(build).toHaveBeenCalledTimes(1);
    expect(envStore.markVersionReady).toHaveBeenCalled();
  });

  it('marks failed when build status is failed', async () => {
    const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores();
    mockProvider({
      getBuildStatus: jest.fn().mockResolvedValue({
        status: 'failed',
        reason: 'pip blew up',
        metadata: null,
      }),
      build: jest.fn(),
    });

    await progressSandboxEnvironmentVersion({
      sandboxEnvironmentStore,
      sandboxProviderStore,
      environment_version_id: 'ver-1',
      logger,
    });

    expect(envStore.markVersionFailed).toHaveBeenCalledWith({
      environment_version_id: 'ver-1',
      status_reason: 'pip blew up',
    });
  });

  describe('microsandbox provider', () => {
    const MICROSANDBOX_RECORD = {
      ...PROVIDER_RECORD,
      manifest: {
        type: 'microsandbox' as const,
        gateway_url: 'https://msb-gateway.example.com',
        auth: { api_key: 'msb-test' },
        exec_timeout_ms: 60_000,
        idle_timeout_minutes: 30,
        max_duration_minutes: 240,
      },
    };
    const MICROSANDBOX_PENDING = {
      ...PENDING,
      manifest: {
        ...PENDING.manifest,
        type: 'microsandbox' as const,
        sandbox_provider: 'microsandbox' as const,
        gateway_url: MICROSANDBOX_RECORD.manifest.gateway_url,
      },
    };

    it('fails a version stamped for another gateway instead of building it at the current one', async () => {
      const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores({
        provider: MICROSANDBOX_RECORD as never,
        pending: {
          ...MICROSANDBOX_PENDING,
          manifest: { ...MICROSANDBOX_PENDING.manifest, gateway_url: 'https://old-gateway.example.com' },
        } as never,
      });
      const build = jest.fn();
      mockProvider({ getBuildStatus: jest.fn(), build });

      await progressSandboxEnvironmentVersion({
        sandboxEnvironmentStore,
        sandboxProviderStore,
        environment_version_id: 'ver-1',
        logger,
      });

      expect(build).not.toHaveBeenCalled();
      expect(envStore.markVersionFailed).toHaveBeenCalledWith({
        environment_version_id: 'ver-1',
        status_reason: expect.stringContaining('different sandbox provider'),
      });
    });

    it('builds when not started, then marks ready', async () => {
      const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores({
        provider: MICROSANDBOX_RECORD as never,
        pending: MICROSANDBOX_PENDING as never,
      });
      const build = jest.fn().mockResolvedValue({ status: 'ready', reason: null, metadata: null });
      mockProvider({
        getBuildStatus: jest.fn().mockResolvedValue({
          status: 'pending',
          reason: SANDBOX_BUILD_NOT_STARTED_REASON,
          metadata: null,
        }),
        build,
      });

      await progressSandboxEnvironmentVersion({
        sandboxEnvironmentStore,
        sandboxProviderStore,
        environment_version_id: 'ver-1',
        logger,
      });

      expect(providerUtils.toSandboxProviderFromRecord).toHaveBeenCalledWith(
        expect.objectContaining({ record: MICROSANDBOX_RECORD, tenant_id: 'tenant-1' }),
      );
      expect(build).toHaveBeenCalledTimes(1);
      expect(envStore.markVersionReady).toHaveBeenCalledWith({ environment_version_id: 'ver-1' });
    });

    it('marks ready without building when the gateway already reports ready', async () => {
      const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores({
        provider: MICROSANDBOX_RECORD as never,
        pending: MICROSANDBOX_PENDING as never,
      });
      const build = jest.fn();
      mockProvider({
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'ready', reason: null, metadata: null }),
        build,
      });

      await progressSandboxEnvironmentVersion({
        sandboxEnvironmentStore,
        sandboxProviderStore,
        environment_version_id: 'ver-1',
        logger,
      });

      expect(build).not.toHaveBeenCalled();
      expect(envStore.markVersionReady).toHaveBeenCalled();
    });

    it('marks the version failed on a gateway 4xx build rejection without the gateway text', async () => {
      const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores({
        provider: MICROSANDBOX_RECORD as never,
        pending: MICROSANDBOX_PENDING as never,
      });
      mockProvider({
        getBuildStatus: jest
          .fn()
          .mockRejectedValue(
            new MicrosandboxGatewayError(422, 'invalid_build', { message: 'bad script', cause: undefined }),
          ),
        build: jest.fn(),
      });

      await progressSandboxEnvironmentVersion({
        sandboxEnvironmentStore,
        sandboxProviderStore,
        environment_version_id: 'ver-1',
        logger,
      });

      expect(envStore.markVersionFailed).toHaveBeenCalledWith({
        environment_version_id: 'ver-1',
        status_reason: 'Sandbox gateway rejected the request (invalid_build)',
      });
    });

    it('rethrows retryable gateway errors (429)', async () => {
      const { sandboxEnvironmentStore, sandboxProviderStore, envStore } = makeStores({
        provider: MICROSANDBOX_RECORD as never,
        pending: MICROSANDBOX_PENDING as never,
      });
      mockProvider({
        getBuildStatus: jest
          .fn()
          .mockRejectedValue(new MicrosandboxGatewayError(429, 'busy', { message: undefined, cause: undefined })),
        build: jest.fn(),
      });

      await expect(
        progressSandboxEnvironmentVersion({
          sandboxEnvironmentStore,
          sandboxProviderStore,
          environment_version_id: 'ver-1',
          logger,
        }),
      ).rejects.toBeInstanceOf(MicrosandboxGatewayError);
      expect(envStore.markVersionFailed).not.toHaveBeenCalled();
    });
  });

  it('rejects a provider that is not environment-capable', async () => {
    const { sandboxEnvironmentStore, sandboxProviderStore } = makeStores();
    mockProvider({ envSupported: false });

    await expect(
      progressSandboxEnvironmentVersion({
        sandboxEnvironmentStore,
        sandboxProviderStore,
        environment_version_id: 'ver-1',
        logger,
      }),
    ).rejects.toThrow('requires an environment-capable sandbox provider');
  });
});
