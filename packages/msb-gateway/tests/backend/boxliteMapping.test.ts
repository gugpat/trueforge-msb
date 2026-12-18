import {
  EGRESS_SENTINEL,
  killablePid,
  toAllowNet,
  toBackendState,
  toBoxOptions,
  toSecrets,
} from '../../src/backend/boxliteMapping';
import type { BackendNetwork, BackendSandboxSpec, BackendSandboxState } from '../../src/backend/SandboxBackend';

function spec(overrides: Partial<BackendSandboxSpec> = {}): BackendSandboxSpec {
  return {
    name: 'acme.0b3f8f8e-58a4-4f0e-9d55-3f4c0d1e2a77',
    image: 'msb-gateway/acme.env1',
    cpu: 2,
    memory_mib: 4096,
    disk_gib: 10,
    env: { KEY: 'value' },
    network: { mode: 'none' },
    secrets: [],
    nats_publish: { host_ip: '127.0.0.1', host_port: 40007, guest_port: 4444 },
    ...overrides,
  };
}

describe('toAllowNet', () => {
  it('maps none to exactly the sentinel', () => {
    expect(toAllowNet({ mode: 'none' })).toEqual([EGRESS_SENTINEL]);
    expect(EGRESS_SENTINEL).toBe('192.0.2.1');
  });

  it('always appends the sentinel to an allow list', () => {
    expect(toAllowNet({ mode: 'allow', tcp443_hosts: ['example.com', '*.github.com'] })).toEqual([
      'example.com',
      '*.github.com',
      '192.0.2.1',
    ]);
  });

  it('keeps a wildcard as is, without adding the apex it does not cover', () => {
    expect(toAllowNet({ mode: 'allow', tcp443_hosts: ['*.example.com'] })).toEqual(['*.example.com', EGRESS_SENTINEL]);
  });

  it('maps an empty allow list to the sentinel only (closed egress), never to an empty list', () => {
    expect(toAllowNet({ mode: 'allow', tcp443_hosts: [] })).toEqual([EGRESS_SENTINEL]);
  });

  it.each(['1.2.3.4', '10.0.0.0/8', '*example.com', '*', 'https://example.com', 'example.com:443', '::1'])(
    'rejects %j without echoing it',
    host => {
      expect(() => toAllowNet({ mode: 'allow', tcp443_hosts: ['ok.example', host] })).toThrow(
        'invalid allow host at index 1',
      );
    },
  );
});

const ROOTFS = '/srv/boxlite/images/msb-gateway-abc';

describe('toBoxOptions', () => {
  it('publishes NATS on loopback only and never detaches', () => {
    const options = toBoxOptions({ spec: spec(), rootfs_path: ROOTFS });
    expect(options.ports).toEqual([{ hostIp: '127.0.0.1', hostPort: 40007, guestPort: 4444 }]);
    expect(options.detach).toBeUndefined();
    expect(options).toMatchObject({ rootfsPath: ROOTFS, cpus: 2, memoryMib: 4096, diskSizeGb: 10 });
    expect(options.image).toBeUndefined();
    expect(options.env).toEqual([{ key: 'KEY', value: 'value' }]);
    expect(options).toMatchObject({ autoStop: 0, autoDelete: 0 });
  });

  it('never produces an empty allow list', () => {
    const networks: BackendNetwork[] = [{ mode: 'none' }, { mode: 'allow', tcp443_hosts: ['example.com'] }];
    for (const network of networks) {
      const allowNet = toBoxOptions({ spec: spec({ network }), rootfs_path: ROOTFS }).network?.outbound?.allowNet ?? [];
      expect(allowNet).toContain(EGRESS_SENTINEL);
      expect(toBoxOptions({ spec: spec({ network }), rootfs_path: ROOTFS }).network?.outbound?.mode).toBe('enabled');
    }
  });
});

describe('secret bindings', () => {
  const VALUE = 'sk-live-0123456789';
  const allowSpec = (overrides: Partial<BackendSandboxSpec> = {}): BackendSandboxSpec =>
    spec({
      network: { mode: 'allow', tcp443_hosts: ['api.example.com', 'other.example.com'] },
      secrets: [{ env: 'TOKEN', value: VALUE, hosts: ['api.example.com'] }],
      ...overrides,
    });

  it('gives the guest a placeholder and the proxy the value, hosts only from the binding', () => {
    const options = toBoxOptions({ spec: allowSpec(), rootfs_path: ROOTFS });
    expect(options.secrets).toEqual([
      {
        name: 'secret0',
        value: VALUE,
        hosts: ['api.example.com'],
        placeholder: '<BOXLITE_SECRET:secret0>',
        headers: { Authorization: 'Bearer {value}' },
      },
    ]);
    expect(options.env).toEqual([
      { key: 'KEY', value: 'value' },
      { key: 'TOKEN', value: '<BOXLITE_SECRET:secret0>' },
    ]);
    expect(JSON.stringify(options.env)).not.toContain(VALUE);
    expect(options.network?.outbound?.allowNet).toEqual(['api.example.com', 'other.example.com', EGRESS_SENTINEL]);
  });

  it('names placeholders by position, unique per sandbox and free of the value or env name', () => {
    const { secrets, env } = toSecrets(
      allowSpec({
        secrets: [
          { env: 'A', value: VALUE, hosts: ['api.example.com'] },
          { env: 'B', value: VALUE, hosts: ['other.example.com'] },
        ],
      }),
    );
    expect(secrets.map(secret => secret.placeholder)).toEqual(['<BOXLITE_SECRET:secret0>', '<BOXLITE_SECRET:secret1>']);
    expect([...env.values()].join()).not.toContain(VALUE);
  });

  it('lets the placeholder win over a plain variable of the same name', () => {
    const options = toBoxOptions({ spec: allowSpec({ env: { TOKEN: 'plain' } }), rootfs_path: ROOTFS });
    expect(options.env).toEqual([{ key: 'TOKEN', value: '<BOXLITE_SECRET:secret0>' }]);
  });

  it('passes no secrets option without bindings', () => {
    expect(toBoxOptions({ spec: spec(), rootfs_path: ROOTFS }).secrets).toBeUndefined();
  });

  it('refuses secrets on network mode none', () => {
    const none = allowSpec({ network: { mode: 'none' } });
    expect(() => toBoxOptions({ spec: none, rootfs_path: ROOTFS })).toThrow(
      'network mode none cannot carry secret bindings',
    );
  });

  it.each<[string, BackendSandboxSpec, string]>([
    [
      'an IP host',
      allowSpec({ secrets: [{ env: 'T', value: VALUE, hosts: ['1.2.3.4'] }] }),
      'invalid host in secret binding at index 0',
    ],
    [
      'a CIDR host',
      allowSpec({ secrets: [{ env: 'T', value: VALUE, hosts: ['10.0.0.0/8'] }] }),
      'invalid host in secret binding at index 0',
    ],
    ['no host', allowSpec({ secrets: [{ env: 'T', value: VALUE, hosts: [] }] }), 'needs at least one host'],
    [
      'a host outside the allow list',
      allowSpec({ secrets: [{ env: 'T', value: VALUE, hosts: ['evil.example.net'] }] }),
      'has a host outside the allow list',
    ],
    [
      'a duplicate env name',
      allowSpec({
        secrets: [
          { env: 'T', value: VALUE, hosts: ['api.example.com'] },
          { env: 'T', value: VALUE, hosts: ['api.example.com'] },
        ],
      }),
      'duplicate secret binding at index 1',
    ],
  ])('refuses %s without echoing the value', (_label, bad, message) => {
    expect(() => toBoxOptions({ spec: bad, rootfs_path: ROOTFS })).toThrow(message);
    expect(() => toBoxOptions({ spec: bad, rootfs_path: ROOTFS })).not.toThrow(new RegExp(VALUE));
  });
});

describe('toBackendState', () => {
  const cases: [string, boolean, BackendSandboxState][] = [
    ['running', true, 'running'],
    ['configured', false, 'stopped'],
    ['stopped', false, 'stopped'],
    ['failed', false, 'stopped'],
    ['starting', true, 'running'],
    ['something-new', false, 'stopped'],
  ];
  it.each(cases)('maps %s (running=%s) to %s', (status, running, expected) => {
    expect(toBackendState({ status, running })).toBe(expected);
  });
});

describe('killablePid', () => {
  const OWN = 4000;
  const running = (pid?: number): { status: string; running: boolean; pid?: number } =>
    pid === undefined ? { status: 'running', running: true } : { status: 'running', running: true, pid };

  it('returns the pid of a box that still runs', () => {
    expect(killablePid({ state: running(4242), own_pid: OWN })).toBe(4242);
  });

  it.each([
    ['no pid', running()],
    ['init', running(1)],
    ['zero', running(0)],
    ['negative (process group)', running(-5)],
    ['fractional', running(42.5)],
    ['not a number', running(Number.NaN)],
    ['the gateway itself', running(OWN)],
    ['a stopped box', { status: 'stopped', running: false, pid: 4242 }],
    ['a failed box', { status: 'failed', running: false, pid: 4242 }],
  ])('refuses %s', (_label, state) => {
    expect(killablePid({ state, own_pid: OWN })).toBeUndefined();
  });
});
