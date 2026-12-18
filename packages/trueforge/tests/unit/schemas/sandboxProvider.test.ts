import {
  MicrosandboxSandboxProviderSchema,
  SandboxProviderManifestSchema,
  StoredSandboxProviderManifestSchema,
  UpdateSandboxProviderRequestSchema,
  toDaytonaSandboxProviderInput,
  toMicrosandboxSandboxProviderInput,
  type SandboxProviderManifest,
} from '../../../src/schemas/sandboxProvider';

describe('toDaytonaSandboxProviderInput', () => {
  it('maps a Daytona wire/DB manifest to apiKey plus provider settings', () => {
    const manifest: SandboxProviderManifest = {
      type: 'daytona',
      auth: { api_key: 'dtn-test' },
      exec_timeout_ms: 60_000,
      auto_stop_interval_in_minutes: 5,
      auto_archive_interval_in_minutes: 60,
      auto_delete_interval_in_minutes: 7200,
    };

    expect(toDaytonaSandboxProviderInput(manifest)).toEqual({
      apiKey: 'dtn-test',
      timeoutMs: 60_000,
      autoStopIntervalInMinutes: 5,
      autoArchiveIntervalInMinutes: 60,
      autoDeleteIntervalInMinutes: 7200,
    });
  });
});

describe('StoredSandboxProviderManifestSchema', () => {
  it('parses a truefoundry manifest for internal store use', () => {
    expect(
      StoredSandboxProviderManifestSchema.parse({
        type: 'truefoundry',
        server_url: 'http://sandbox-server',
        nats_bridge_url: 'ws://nats-bridge',
        exec_timeout_ms: 60_000,
      }),
    ).toEqual({
      type: 'truefoundry',
      server_url: 'http://sandbox-server',
      nats_bridge_url: 'ws://nats-bridge',
      exec_timeout_ms: 60_000,
    });
  });
});

describe('UpdateSandboxProviderRequestSchema', () => {
  it('rejects a truefoundry manifest (settings PUT is Daytona-only)', () => {
    expect(() =>
      UpdateSandboxProviderRequestSchema.parse({
        manifest: {
          type: 'truefoundry',
          server_url: 'http://sandbox-server',
          nats_bridge_url: 'ws://nats-bridge',
          exec_timeout_ms: 60_000,
        },
      }),
    ).toThrow();
  });
});

describe('microsandbox manifest', () => {
  const valid = {
    type: 'microsandbox',
    gateway_url: 'https://msb.example.com',
    auth: { api_key: 'msb-test' },
    exec_timeout_ms: 120_000,
    idle_timeout_minutes: 30,
    max_duration_minutes: 1440,
  } as const;

  it('accepts a valid manifest in the settings and stored schemas', () => {
    expect(SandboxProviderManifestSchema.parse(valid)).toEqual(valid);
    expect(StoredSandboxProviderManifestSchema.parse(valid)).toEqual(valid);
    expect(UpdateSandboxProviderRequestSchema.parse({ manifest: valid }).manifest).toEqual(valid);
  });

  it.each(['http://127.0.0.1:5555', 'http://[::1]:5555', 'HTTPS://msb.example.com'])(
    'accepts gateway_url %s',
    gateway_url => {
      expect(SandboxProviderManifestSchema.safeParse({ ...valid, gateway_url }).success).toBe(true);
    },
  );

  it('accepts 0 for idle and max duration (never) and localhost http URLs', () => {
    expect(
      SandboxProviderManifestSchema.safeParse({
        ...valid,
        gateway_url: 'http://localhost:5555',
        idle_timeout_minutes: 0,
        max_duration_minutes: 0,
      }).success,
    ).toBe(true);
  });

  it.each([
    ['missing gateway_url', { gateway_url: undefined }],
    ['non-http gateway_url scheme', { gateway_url: 'ftp://msb.example.com' }],
    ['plain http gateway_url to a remote host', { gateway_url: 'http://msb.example.com' }],
    ['non-URL gateway_url', { gateway_url: 'not a url' }],
    ['negative idle_timeout_minutes', { idle_timeout_minutes: -1 }],
    ['negative max_duration_minutes', { max_duration_minutes: -1 }],
    ['zero exec_timeout_ms', { exec_timeout_ms: 0 }],
    ['exec_timeout_ms above the gateway limit of one hour', { exec_timeout_ms: 3_600_001 }],
    ['empty api_key', { auth: { api_key: '' } }],
    ['unknown field', { unexpected: true }],
  ])('rejects %s', (_label, override) => {
    expect(SandboxProviderManifestSchema.safeParse({ ...valid, ...override }).success).toBe(false);
  });

  it('accepts exec_timeout_ms of exactly one hour (the gateway maximum)', () => {
    expect(SandboxProviderManifestSchema.safeParse({ ...valid, exec_timeout_ms: 3_600_000 }).success).toBe(true);
  });

  it('keeps Daytona exec_timeout_ms unbounded', () => {
    const daytona = {
      type: 'daytona',
      auth: { api_key: 'dtn-test' },
      exec_timeout_ms: 7_200_000,
      auto_stop_interval_in_minutes: 5,
      auto_archive_interval_in_minutes: 60,
      auto_delete_interval_in_minutes: 7200,
    };
    expect(SandboxProviderManifestSchema.safeParse(daytona).success).toBe(true);
  });

  it('keeps an existing Daytona manifest valid', () => {
    const daytona = {
      type: 'daytona',
      auth: { api_key: 'dtn-test' },
      exec_timeout_ms: 60_000,
      auto_stop_interval_in_minutes: 5,
      auto_archive_interval_in_minutes: 60,
      auto_delete_interval_in_minutes: 7200,
    };
    expect(SandboxProviderManifestSchema.parse(daytona)).toEqual(daytona);
  });

  it('maps to provider input', () => {
    expect(toMicrosandboxSandboxProviderInput(MicrosandboxSandboxProviderSchema.parse(valid))).toEqual({
      gatewayUrl: 'https://msb.example.com',
      apiKey: 'msb-test',
      timeoutMs: 120_000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
    });
  });
});
