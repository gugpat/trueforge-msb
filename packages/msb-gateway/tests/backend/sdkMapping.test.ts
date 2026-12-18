import type { SandboxStatus } from 'microsandbox';
import { BackendFileError, type BackendSandboxSpec, type BackendSandboxState } from '../../src/backend/SandboxBackend';
import {
  nonFileError,
  sdkErrorCode,
  toBackendFileError,
  toBackendState,
  toSdkCreateOptions,
} from '../../src/backend/sdkMapping';

const ENTRYPOINT = ['/usr/bin/supervisord', '-n'];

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

// Same shape the SDK throws: MicrosandboxError carries a string `code`.
function sdkError({ code, message }: { code: string; message: string }): Error {
  return Object.assign(new Error(message), { code });
}

describe('toSdkCreateOptions', () => {
  it('maps network none to deny-egress/allow-ingress without rules or TLS interception', () => {
    const options = toSdkCreateOptions({ spec: spec(), entrypoint: ENTRYPOINT });
    expect(options.policy).toEqual({ defaultEgress: 'deny', defaultIngress: 'allow', rules: [] });
    expect(options.intercept_tls).toBe(false);
    expect(options.rebind_protection).toBe(true);
  });

  it('maps allow list to one tcp/443 rule per host, no DNS rule, with TLS interception', () => {
    const options = toSdkCreateOptions({
      spec: spec({ network: { mode: 'allow', tcp443_hosts: ['api.github.com', '*.example.com'] } }),
      entrypoint: ENTRYPOINT,
    });
    const rule = (destination: unknown): unknown => ({
      direction: 'egress',
      destination,
      protocols: ['tcp'],
      ports: [{ start: 443, end: 443 }],
      action: 'allow',
    });
    expect(options.policy).toEqual({
      defaultEgress: 'deny',
      defaultIngress: 'allow',
      rules: [
        rule({ kind: 'domain', domain: 'api.github.com' }),
        rule({ kind: 'domainSuffix', suffix: 'example.com' }),
      ],
    });
    expect(options.intercept_tls).toBe(true);
    expect(options.rebind_protection).toBe(true);
    expect(options.policy.rules.some(rule => rule.ports.some(port => port.start === 53))).toBe(false);
  });

  it('binds secrets under the env name with all hosts unchanged', () => {
    const options = toSdkCreateOptions({
      spec: spec({
        network: { mode: 'allow', tcp443_hosts: ['api.github.com', '*.githubusercontent.com'] },
        secrets: [{ env: 'GH_TOKEN', value: 'v-1', hosts: ['api.github.com', '*.githubusercontent.com'] }],
      }),
      entrypoint: ENTRYPOINT,
    });
    expect(options.secrets).toEqual([
      { env: 'GH_TOKEN', value: 'v-1', hosts: ['api.github.com', '*.githubusercontent.com'] },
    ]);
  });

  it('publishes nats on loopback only', () => {
    const options = toSdkCreateOptions({ spec: spec(), entrypoint: ENTRYPOINT });
    expect(options.port_bind).toEqual({ bind: '127.0.0.1', host: 40007, guest: 4444 });
  });

  it('starts the image entrypoint as init and labels the sandbox as gateway-owned', () => {
    const options = toSdkCreateOptions({ spec: spec(), entrypoint: ENTRYPOINT });
    expect(options.init).toEqual({ cmd: '/usr/bin/supervisord', args: ['-n'] });
    expect(options.labels).toEqual({ owner: 'msb-gateway' });
    expect(options).toMatchObject({ name: spec().name, image: spec().image, cpus: 2, memory_mib: 4096 });
    expect(options.env).toEqual({ KEY: 'value' });
  });
});

describe('toBackendFileError', () => {
  it('maps not found with a fixed message', () => {
    const error = toBackendFileError(
      sdkError({ code: 'sandboxFsOps', message: 'sandbox fs error: open: No such file or directory (os error 2)' }),
    );
    expect(error).toBeInstanceOf(BackendFileError);
    expect(error?.kind).toBe('not_found');
  });

  it('maps is a directory with a fixed message', () => {
    const error = toBackendFileError(
      sdkError({ code: 'sandboxFsOps', message: 'sandbox fs error: read: Is a directory (os error 21)' }),
    );
    expect(error?.kind).toBe('is_directory');
  });

  it('never carries the original text into the message', () => {
    const error = toBackendFileError(
      sdkError({ code: 'sandboxFsOps', message: 'No such file or directory (os error 2) SECRETSENTINEL' }),
    );
    expect(error?.kind).toBe('not_found');
    expect(error?.message).not.toContain('SECRETSENTINEL');
  });

  it('returns undefined for unknown errors', () => {
    expect(toBackendFileError(sdkError({ code: 'sandboxFsOps', message: 'Permission denied (os error 13)' }))).toBe(
      undefined,
    );
    expect(toBackendFileError(sdkError({ code: 'io', message: 'No such file or directory (os error 2)' }))).toBe(
      undefined,
    );
    expect(toBackendFileError(new Error('No such file or directory'))).toBe(undefined);
    expect(toBackendFileError('boom')).toBe(undefined);
  });
});

describe('sdkErrorCode', () => {
  it('reads the code of SDK errors only', () => {
    expect(sdkErrorCode(sdkError({ code: 'sandboxNotFound', message: 'x' }))).toBe('sandboxNotFound');
    expect(sdkErrorCode(new Error('x'))).toBe(undefined);
    expect(sdkErrorCode(null)).toBe(undefined);
  });
});

describe('sdkErrorCode on unmapped native errors', () => {
  // The SDK maps a native error only if it is an instance of its own realm's Error (not so under Jest).
  it('reads the code from the native message prefix', () => {
    expect(sdkErrorCode(sdkError({ code: 'GenericFailure', message: '[SandboxNotFound] sandbox not found: x' }))).toBe(
      'sandboxNotFound',
    );
    expect(sdkErrorCode(sdkError({ code: 'GenericFailure', message: '[ExecTimeout] exec timed out after 2s' }))).toBe(
      'execTimeout',
    );
  });

  it('maps unmapped native file errors as well', () => {
    expect(
      toBackendFileError(
        sdkError({
          code: 'GenericFailure',
          message: '[SandboxFsOps] sandbox fs error: stat: No such file or directory (os error 2)',
        }),
      )?.kind,
    ).toBe('not_found');
  });
});

describe('toBackendState', () => {
  const cases: [SandboxStatus, BackendSandboxState][] = [
    ['running', 'running'],
    ['starting', 'running'],
    ['draining', 'running'],
    ['paused', 'running'],
    ['created', 'stopped'],
    ['stopped', 'stopped'],
    ['crashed', 'stopped'],
  ];
  it.each(cases)('maps %s to %s', (status, state) => {
    expect(toBackendState(status)).toBe(state);
  });
});

describe('nonFileError', () => {
  it('lets only regular files through', () => {
    expect(nonFileError('file')).toBeUndefined();
    expect(nonFileError('directory')).toMatchObject({ kind: 'is_directory' });
    for (const kind of ['symlink', 'other']) {
      expect(nonFileError(kind)).toMatchObject({ kind: 'not_found', message: 'Not a regular file' });
    }
  });
});
