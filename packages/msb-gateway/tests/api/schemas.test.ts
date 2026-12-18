import {
  BuildRefSchema,
  BuildRequestSchema,
  CreateSandboxRequestSchema,
  CreateSecretRequestSchema,
  ExecRequestSchema,
  UpdateSecretRequestSchema,
} from '../../src/api/schemas';

const REJECTED_HOSTS = [
  '*',
  'a b',
  'x=y',
  'host:443',
  'https://x',
  'x/y',
  'a\0b',
  '',
  '*.',
  'a..b',
  '*.*.x',
  'a'.repeat(64),
  // IP literals in any inet_aton spelling, and CIDR ranges: an allowed address opens host/LAN services.
  '1.2.3.4',
  '10.0.0.0/8',
  '127.1',
  '2130706433',
  '0x7f000001',
  '::1',
  '*.1.2.3.4',
];
const ACCEPTED_HOSTS = [
  'api.github.com',
  'API.GitHub.com',
  'localhost',
  '*.pypi.org',
  'my-host-1.example',
  'a'.repeat(63),
  '1password.com',
  'xn--bcher-kva.example',
];

const REJECTED_ENV_NAMES = ['1A', 'A-B', 'A=B', 'A B', '', 'A\0'];
const ACCEPTED_ENV_NAMES = ['FOO', '_x1', 'gh_token'];

function sandboxRequest({
  allow_domains = [],
  environment_variables = {},
  mounted_secrets = {},
  resources = { cpu: 1, memory_gib: 1, disk_gib: 1 },
}: {
  resources?: { cpu: number; memory_gib: number; disk_gib: number };
  allow_domains?: string[];
  environment_variables?: Record<string, string>;
  mounted_secrets?: Record<string, string>;
}): unknown {
  return {
    tenant: 'acme',
    build_ref: 'acme.env1',
    resources,
    environment_variables,
    network: { block_all: false, allow_domains },
    mounted_secrets,
    idle_timeout_minutes: 0,
    max_duration_minutes: 0,
  };
}

function execRequest(env: Record<string, string>): unknown {
  return { command: 'true', cwd: null, env, timeout_seconds: 1 };
}

describe('hostname fields', () => {
  it.each(REJECTED_HOSTS)('rejects %j in allow_domains and secret hosts', host => {
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ allow_domains: [host] })).success).toBe(false);
    expect(CreateSecretRequestSchema.safeParse({ tenant: 'acme', name: 'n', value: 'v', hosts: [host] }).success).toBe(
      false,
    );
    expect(UpdateSecretRequestSchema.safeParse({ hosts: [host] }).success).toBe(false);
  });

  it.each(ACCEPTED_HOSTS)('accepts %j in allow_domains and secret hosts', host => {
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ allow_domains: [host] })).success).toBe(true);
    expect(CreateSecretRequestSchema.safeParse({ tenant: 'acme', name: 'n', value: 'v', hosts: [host] }).success).toBe(
      true,
    );
    expect(UpdateSecretRequestSchema.safeParse({ hosts: [host] }).success).toBe(true);
  });

  it('rejects a hostname longer than 253 characters', () => {
    const long = Array.from({ length: 5 }, () => 'a'.repeat(63)).join('.');
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ allow_domains: [long] })).success).toBe(false);
  });
});

describe('environment variable fields', () => {
  it.each(REJECTED_ENV_NAMES)('rejects the name %j', name => {
    expect(
      CreateSandboxRequestSchema.safeParse(sandboxRequest({ environment_variables: { [name]: 'v' } })).success,
    ).toBe(false);
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ mounted_secrets: { [name]: 's' } })).success).toBe(
      false,
    );
    expect(ExecRequestSchema.safeParse(execRequest({ [name]: 'v' })).success).toBe(false);
  });

  it.each(ACCEPTED_ENV_NAMES)('accepts the name %j', name => {
    expect(
      CreateSandboxRequestSchema.safeParse(sandboxRequest({ environment_variables: { [name]: 'v' } })).success,
    ).toBe(true);
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ mounted_secrets: { [name]: 's' } })).success).toBe(
      true,
    );
    expect(ExecRequestSchema.safeParse(execRequest({ [name]: 'v' })).success).toBe(true);
  });

  it('rejects values containing NUL and accepts other values, including empty ones', () => {
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ environment_variables: { A: 'x\0y' } })).success).toBe(
      false,
    );
    expect(ExecRequestSchema.safeParse(execRequest({ A: 'x\0y' })).success).toBe(false);
    expect(
      CreateSandboxRequestSchema.safeParse(sandboxRequest({ environment_variables: { A: '', B: 'a=b c' } })).success,
    ).toBe(true);
  });
});

describe('build_ref', () => {
  it.each(['trueforge-0b3f8f8e-58a4-4f0e-9d55-3f4c0d1e2a77', 'acme.env1', 'a__b', 'a'.repeat(128)])(
    'accepts %j',
    ref => {
      expect(BuildRefSchema.safeParse(ref).success).toBe(true);
    },
  );

  // Each would be an invalid Docker repository name in `msb-gateway/<build_ref>`.
  it.each(['Upper', '.lead', '-lead', 'trail-', 'a..b', 'a___b', '', 'a'.repeat(129)])('rejects %j', ref => {
    expect(BuildRefSchema.safeParse(ref).success).toBe(false);
  });
});

describe('image_uri', () => {
  it.each(['msb-gateway/acme.env1', 'docker.io/msb-gateway/x', 'index.docker.io/msb-gateway/x@sha256:00'])(
    'rejects the gateway image %j as base',
    image_uri => {
      expect(BuildRequestSchema.safeParse({ tenant: 'acme', image_uri, build_script: null }).success).toBe(false);
    },
  );

  it('accepts other registries and repositories', () => {
    for (const image_uri of ['ghcr.io/msb-gateway/x', 'docker.io/library/node:22', 'msb-gateway-base:1']) {
      expect(BuildRequestSchema.safeParse({ tenant: 'acme', image_uri, build_script: null }).success).toBe(true);
    }
  });
});

describe('resources', () => {
  it.each([
    { cpu: 65, memory_gib: 1, disk_gib: 1 },
    { cpu: 1, memory_gib: 257, disk_gib: 1 },
    { cpu: 1, memory_gib: 0.0001, disk_gib: 1 },
    { cpu: 1, memory_gib: 0, disk_gib: 1 },
    { cpu: 1, memory_gib: 1, disk_gib: 2049 },
    { cpu: 1, memory_gib: 1, disk_gib: 0 },
  ])('rejects %j', resources => {
    expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ resources })).success).toBe(false);
  });

  it('accepts the limits and fractional memory and disk', () => {
    for (const resources of [
      { cpu: 64, memory_gib: 256, disk_gib: 2048 },
      { cpu: 1, memory_gib: 0.5, disk_gib: 2.5 },
    ]) {
      expect(CreateSandboxRequestSchema.safeParse(sandboxRequest({ resources })).success).toBe(true);
    }
  });
});
