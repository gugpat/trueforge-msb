import { isTrueFoundryModeEnabled } from '../../../../src/config';
import {
  buildNextVersion,
  isBuiltElsewhere,
  reservedSandboxEnvironmentStoredManifest,
  resolveSandboxEnvironmentIdentity,
} from '../../../../src/sandbox/environment/version';
import {
  SandboxEnvironmentManifestSchema,
  SandboxEnvironmentSchema,
  UpdateSandboxEnvironmentRequestSchema,
} from '../../../../src/schemas/sandboxEnvironment';

jest.mock('../../../../src/config', () => {
  const actual = jest.requireActual<typeof import('../../../../src/config')>('../../../../src/config');
  return {
    __esModule: true,
    ...actual,
    isTrueFoundryModeEnabled: jest.fn(() => false),
  };
});

describe('resolveSandboxEnvironmentIdentity', () => {
  afterEach(() => {
    jest.mocked(isTrueFoundryModeEnabled).mockReturnValue(false);
  });

  it('uses the provider type as type outside TrueFoundry mode', () => {
    expect(resolveSandboxEnvironmentIdentity({ type: 'daytona' })).toEqual({
      type: 'daytona',
      sandbox_provider: 'daytona',
    });
  });

  it('records type truefoundry and keeps the backing provider in TrueFoundry mode', () => {
    jest.mocked(isTrueFoundryModeEnabled).mockReturnValue(true);
    expect(resolveSandboxEnvironmentIdentity({ type: 'daytona' })).toEqual({
      type: 'truefoundry',
      sandbox_provider: 'daytona',
    });
  });
});

describe('isBuiltElsewhere', () => {
  const manifest = (gateway_url?: string) => ({
    name: 'env',
    resources: { cpu: 1, memory: 1, disk: 3 },
    type: 'microsandbox' as const,
    sandbox_provider: 'microsandbox' as const,
    ...(gateway_url === undefined ? {} : { gateway_url }),
  });
  const identity = resolveSandboxEnvironmentIdentity({ type: 'microsandbox', gateway_url: 'https://b.example.com' });

  it('compares the gateway stamp, ignoring a trailing slash and host case', () => {
    expect(isBuiltElsewhere({ manifest: manifest('https://a.example.com'), identity })).toBe(true);
    expect(isBuiltElsewhere({ manifest: manifest('https://B.example.com/'), identity })).toBe(false);
  });

  it('treats an unstamped version as built on the current gateway', () => {
    expect(isBuiltElsewhere({ manifest: manifest(), identity })).toBe(false);
  });

  it('treats another provider as elsewhere', () => {
    expect(
      isBuiltElsewhere({
        manifest: { ...manifest(), type: 'daytona', sandbox_provider: 'daytona' },
        identity,
      }),
    ).toBe(true);
  });
});

describe('buildNextVersion', () => {
  const previous = reservedSandboxEnvironmentStoredManifest({ type: 'daytona', sandbox_provider: 'daytona' });

  it('allocates a new external_ref when resources change without a build image', () => {
    const next = buildNextVersion({
      existing_version: 1,
      previous_manifest: previous,
      previous_external_ref: 'trueforge-old',
      manifest: {
        name: 'trueforge-sandbox-env',
        resources: { cpu: 2, memory: 4, disk: 8 },
      },
      identity: { type: 'daytona', sandbox_provider: 'daytona' },
      force_new_external_ref: false,
    });

    expect(next.external_ref).not.toBe('trueforge-old');
    expect(next.version).toBe(2);
    expect(next.status).toBe('pending');
    expect(next.manifest.resources).toEqual({ cpu: 2, memory: 4, disk: 8 });
  });

  it('stores the given identity on the manifest', () => {
    const next = buildNextVersion({
      manifest: { name: 'custom-env', resources: previous.resources },
      identity: { type: 'truefoundry', sandbox_provider: 'daytona' },
      force_new_external_ref: false,
    });

    expect(next.manifest).toMatchObject({ type: 'truefoundry', sandbox_provider: 'daytona' });
  });

  it('keeps the ref with force_new_external_ref false and replaces it with true', () => {
    const base = {
      existing_version: 1,
      previous_manifest: previous,
      previous_external_ref: 'trueforge-old',
      manifest: { name: 'trueforge-sandbox-env', resources: previous.resources },
      identity: { type: 'daytona', sandbox_provider: 'daytona' },
    } as const;

    expect(buildNextVersion({ ...base, force_new_external_ref: false }).external_ref).toBe('trueforge-old');
    expect(buildNextVersion({ ...base, force_new_external_ref: true }).external_ref).not.toBe('trueforge-old');
  });

  it('reuses previous_external_ref when only networking changes', () => {
    const next = buildNextVersion({
      existing_version: 1,
      previous_manifest: previous,
      previous_external_ref: 'trueforge-old',
      manifest: {
        name: 'trueforge-sandbox-env',
        resources: previous.resources,
        networking: { network_block_all: true },
      },
      identity: { type: 'daytona', sandbox_provider: 'daytona' },
      force_new_external_ref: false,
    });

    expect(next.external_ref).toBe('trueforge-old');
  });

  it('allocates a new external_ref when build_script changes', () => {
    const withBuild = {
      ...previous,
      image: { type: 'build' as const, build_script: 'pip install httpx' },
    };
    const next = buildNextVersion({
      existing_version: 1,
      previous_manifest: withBuild,
      previous_external_ref: 'trueforge-old',
      manifest: {
        name: 'custom-env',
        resources: withBuild.resources,
        image: { type: 'build', build_script: 'pip install pyjokes' },
      },
      identity: { type: 'daytona', sandbox_provider: 'daytona' },
      force_new_external_ref: false,
    });

    expect(next.external_ref).not.toBe('trueforge-old');
  });
});

describe('sandbox environment wire schemas', () => {
  const baseEnv = {
    id: 'env-1',
    name: 'trueforge-sandbox-env',
    description: '',
    lifecycle_stage: 'active' as const,
    enabled: true,
    is_default: true,
    status: 'ready' as const,
    status_reason: null,
    build: { provider_type: 'daytona' as const, gateway_url: null, build_ref: 'trueforge-test' },
    manifest: {
      name: 'trueforge-sandbox-env',
      resources: { cpu: 1, memory: 1, disk: 3 },
    },
    created_by_subject: {
      subject_id: 'user-1',
      subject_type: 'user' as const,
      subject_display_name: 'User',
    },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  it('allows the reserved name on SandboxEnvironment responses', () => {
    expect(SandboxEnvironmentSchema.parse(baseEnv).manifest.name).toBe('trueforge-sandbox-env');
    expect(SandboxEnvironmentManifestSchema.parse(baseEnv.manifest).name).toBe('trueforge-sandbox-env');
  });

  it('rejects the reserved name on update requests', () => {
    expect(() =>
      UpdateSandboxEnvironmentRequestSchema.parse({
        manifest: { name: 'trueforge-sandbox-env' },
      }),
    ).toThrow(/trueforge-sandbox-env/);
  });
});
