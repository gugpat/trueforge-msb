import {
  SandboxFileNotFoundError,
  SandboxFileTooLargeError,
  SandboxNotAvailableError,
  SandboxPathIsDirectoryError,
} from '../../../../src/core/sandbox/SandboxErrors';
import type { DaytonaSandboxEnvironment } from '../../../../src/core/sandbox/provider/DaytonaSandboxEnvironment';
import {
  MicrosandboxGatewayError,
  MicrosandboxSandboxProvider,
} from '../../../../src/core/sandbox/provider/MicrosandboxProvider';
import { SANDBOX_BUILD_NOT_STARTED_REASON } from '../../../../src/core/sandbox/provider/Provider';
import { makeSilentLogger } from '../../harnessMocks';

const GATEWAY_URL = 'http://gateway.example';
const API_KEY = 'gateway-key';
const SANDBOX_ID = 'acme.00000000-0000-0000-0000-000000000001';

function makeProvider(): MicrosandboxSandboxProvider {
  return new MicrosandboxSandboxProvider({
    gatewayUrl: `${GATEWAY_URL}/`,
    apiKey: API_KEY,
    tenantName: 'acme',
    timeoutMs: 120_000,
    idleTimeoutMinutes: 30,
    maxDurationMinutes: 240,
    fileMaxBytesForDownload: 1024,
    logger: makeSilentLogger(),
  });
}

function makeEnvironment(overrides: Partial<DaytonaSandboxEnvironment> = {}): DaytonaSandboxEnvironment {
  return {
    snapshot_ref: 'trueforge-env-1',
    image_uri: 'registry.example/sandbox:1',
    resources: { cpu: 2, memory: 4, disk: 10 },
    ...overrides,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function gatewayError(status: number, code: string, message = 'msg'): Response {
  return json(status, { error: { code, message } });
}

function mockFetch(...responses: Response[]): jest.SpiedFunction<typeof globalThis.fetch> {
  const spy = jest.spyOn(globalThis, 'fetch');
  for (const response of responses) {
    spy.mockResolvedValueOnce(response);
  }
  return spy;
}

function callAt(spy: jest.SpiedFunction<typeof globalThis.fetch>, index: number): { url: string; init: RequestInit } {
  const [url, init] = spy.mock.calls[index] ?? [];
  return { url: String(url), init: init ?? {} };
}

function bodyAt(spy: jest.SpiedFunction<typeof globalThis.fetch>, index: number): unknown {
  const raw = callAt(spy, index).init.body;
  return JSON.parse(typeof raw === 'string' ? raw : '');
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('MicrosandboxSandboxProvider', () => {
  it('exposes provider identity and default exec timeout', () => {
    const provider = makeProvider();
    expect(provider.type).toBe('microsandbox');
    expect(provider.envSupported).toBe(true);
    expect(provider.defaultExecTimeoutSeconds).toBe(120);
  });

  describe('createSandbox', () => {
    it('posts the environment as gateway create body', async () => {
      const fetchMock = mockFetch(json(201, { sandbox_id: SANDBOX_ID }));

      const result = await makeProvider().createSandbox(
        makeEnvironment({
          environment_variables: { FOO: 'bar' },
          mounted_secrets: { GH_TOKEN: 'github-token' },
          networking: { domain_allow_list: 'a.com, b.com' },
        }),
      );

      expect(result).toEqual({ sandboxId: SANDBOX_ID });
      const { url, init } = callAt(fetchMock, 0);
      expect(url).toBe(`${GATEWAY_URL}/v1/sandboxes`);
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
      // A redirect must not carry the bearer token to another host.
      expect(init.redirect).toBe('manual');
      expect(bodyAt(fetchMock, 0)).toEqual({
        tenant: 'acme',
        build_ref: 'trueforge-env-1',
        resources: { cpu: 2, memory_gib: 4, disk_gib: 10 },
        environment_variables: { FOO: 'bar' },
        network: { block_all: false, allow_domains: ['a.com', 'b.com'] },
        mounted_secrets: { GH_TOKEN: 'github-token' },
        idle_timeout_minutes: 30,
        max_duration_minutes: 240,
      });
    });

    it('defaults optional environment fields', async () => {
      const fetchMock = mockFetch(json(201, { sandbox_id: SANDBOX_ID }));

      await makeProvider().createSandbox(makeEnvironment({ networking: { network_block_all: true } }));

      expect(bodyAt(fetchMock, 0)).toMatchObject({
        environment_variables: {},
        mounted_secrets: {},
        network: { block_all: true, allow_domains: [] },
      });
    });

    it('requires an environment', async () => {
      const fetchMock = mockFetch();
      await expect(makeProvider().createSandbox()).rejects.toThrow('requires a DaytonaSandboxEnvironment');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('normalizes allow_domains: trims, lowercases, strips trailing dot', async () => {
      const fetchMock = mockFetch(json(201, { sandbox_id: SANDBOX_ID }));

      await makeProvider().createSandbox(makeEnvironment({ networking: { domain_allow_list: ' A.com. , b.com,, ' } }));

      expect(bodyAt(fetchMock, 0)).toMatchObject({ network: { allow_domains: ['a.com', 'b.com'] } });
    });

    it('maps gateway 400 validation to MicrosandboxGatewayError naming the field', async () => {
      mockFetch(gatewayError(400, 'validation', 'Invalid request: network.allow_domains.0: invalid_format'));

      const error: unknown = await makeProvider()
        .createSandbox(makeEnvironment())
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(MicrosandboxGatewayError);
      expect(error).toMatchObject({ status: 400, code: 'validation' });
      expect(error instanceof Error && error.message).toContain('network.allow_domains.0');
    });
  });

  describe('exec', () => {
    it('maps 200 to ExecSuccessResult', async () => {
      const fetchMock = mockFetch(json(200, { exit_code: 2, output: 'out', timed_out: false }));

      const result = await makeProvider().exec({
        sandboxId: SANDBOX_ID,
        command: 'ls',
        cwd: '/opt/tf',
        env: { A: '1' },
        timeoutSeconds: 10,
      });

      expect(result).toEqual({ success: true, response: { exitCode: 2, result: 'out' } });
      const { url, init } = callAt(fetchMock, 0);
      expect(url).toBe(`${GATEWAY_URL}/v1/sandboxes/${SANDBOX_ID}/exec`);
      expect(init.headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
      expect(bodyAt(fetchMock, 0)).toEqual({
        command: 'ls',
        cwd: '/opt/tf',
        env: { A: '1' },
        timeout_seconds: 10,
      });
    });

    it('defaults cwd to null, env to empty and timeout to the provider default', async () => {
      const fetchMock = mockFetch(json(200, { exit_code: 0, output: '', timed_out: false }));

      await makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'true' });

      expect(bodyAt(fetchMock, 0)).toEqual({ command: 'true', cwd: null, env: {}, timeout_seconds: 120 });
    });

    it('sets the client timeout to timeout plus 5 seconds', async () => {
      const timeout = jest.spyOn(AbortSignal, 'timeout');
      mockFetch(json(200, { exit_code: 0, output: '', timed_out: false }));

      await makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'true', timeoutSeconds: 10 });

      expect(timeout).toHaveBeenCalledWith(15_000);
    });

    it('throws SandboxNotAvailableError on 404', async () => {
      mockFetch(gatewayError(404, 'not_found'));

      await expect(makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'ls' })).rejects.toBeInstanceOf(
        SandboxNotAvailableError,
      );
    });

    it('rejects a sandbox id of another tenant', async () => {
      const fetchMock = mockFetch();

      await expect(
        makeProvider().exec({ sandboxId: 'other.00000000-0000-0000-0000-000000000001', command: 'ls' }),
      ).rejects.toMatchObject({ name: 'SandboxTenantMismatchError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns a failure result for gateway errors', async () => {
      mockFetch(gatewayError(500, 'internal', 'boom'));

      const result = await makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'ls' });

      expect(result).toMatchObject({ success: false });
      expect(result.success === false && result.error).toContain('500');
    });

    it('returns a failure result when the client times out', async () => {
      jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'));

      const result = await makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'ls', timeoutSeconds: 7 });

      expect(result).toMatchObject({ success: false });
      expect(result.success === false && result.error).toContain('timed out after 7s');
    });

    it('returns a failure result when the command timed out in the sandbox', async () => {
      mockFetch(json(200, { exit_code: 124, output: 'partial', timed_out: true }));

      const result = await makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'sleep 99', timeoutSeconds: 3 });

      expect(result).toMatchObject({ success: false });
      expect(result.success === false && result.error).toContain('timed out after 3s');
    });

    it('makes cwd-relative env paths absolute against the layout root', async () => {
      const fetchMock = mockFetch(json(200, { exit_code: 0, output: '', timed_out: false }));

      await makeProvider().exec({ sandboxId: SANDBOX_ID, command: 'true', env: { TFY_SKILLS_DIR: 'skills' } });

      expect(bodyAt(fetchMock, 0)).toMatchObject({ env: { TFY_SKILLS_DIR: '/opt/tf/skills' } });
    });
  });

  describe('files', () => {
    it('uploads raw bytes with an absolute path', async () => {
      const fetchMock = mockFetch(json(200, {}));
      const content = Buffer.from([0, 255, 10]);

      await makeProvider().uploadFile({ sandboxId: SANDBOX_ID, remotePath: 'uploads/a b.bin', content });

      const { url, init } = callAt(fetchMock, 0);
      expect(url).toBe(`${GATEWAY_URL}/v1/sandboxes/${SANDBOX_ID}/files?path=%2Fopt%2Ftf%2Fuploads%2Fa+b.bin`);
      expect(init.method).toBe('PUT');
      expect(init.headers).toMatchObject({
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/octet-stream',
      });
      expect(init.body).toEqual(content);
    });

    it('maps upload errors', async () => {
      mockFetch(gatewayError(413, 'too_large'), gatewayError(404, 'not_found'));
      const provider = makeProvider();
      const params = { sandboxId: SANDBOX_ID, remotePath: '/opt/tf/a', content: Buffer.from('xyz') };

      await expect(provider.uploadFile(params)).rejects.toBeInstanceOf(SandboxFileTooLargeError);
      await expect(provider.uploadFile(params)).rejects.toBeInstanceOf(SandboxNotAvailableError);
    });

    it('downloadFile returns the raw bytes', async () => {
      const fetchMock = mockFetch(new Response(Buffer.from('hello'), { status: 200 }));

      const bytes = await makeProvider().downloadFile({ sandboxId: SANDBOX_ID, path: '/opt/tf/x.txt' });

      expect(bytes.toString()).toBe('hello');
      const { url, init } = callAt(fetchMock, 0);
      expect(url).toBe(`${GATEWAY_URL}/v1/sandboxes/${SANDBOX_ID}/files?path=%2Fopt%2Ftf%2Fx.txt`);
      expect(init.method).toBe('GET');
    });

    it('downloadFile maps typed gateway errors', async () => {
      mockFetch(
        gatewayError(404, 'file_not_found'),
        gatewayError(409, 'is_directory'),
        gatewayError(413, 'too_large'),
        gatewayError(404, 'not_found'),
        gatewayError(500, 'internal'),
      );
      const provider = makeProvider();
      const params = { sandboxId: SANDBOX_ID, path: '/opt/tf/x' };

      await expect(provider.downloadFile(params)).rejects.toBeInstanceOf(SandboxFileNotFoundError);
      await expect(provider.downloadFile(params)).rejects.toBeInstanceOf(SandboxPathIsDirectoryError);
      await expect(provider.downloadFile(params)).rejects.toBeInstanceOf(SandboxFileTooLargeError);
      await expect(provider.downloadFile(params)).rejects.toBeInstanceOf(SandboxNotAvailableError);
      await expect(provider.downloadFile(params)).rejects.toMatchObject({
        name: 'MicrosandboxGatewayError',
        status: 500,
      });
    });

    it('downloadFile rejects bytes above the provider limit', async () => {
      mockFetch(new Response(Buffer.alloc(2048), { status: 200 }));

      await expect(makeProvider().downloadFile({ sandboxId: SANDBOX_ID, path: '/opt/tf/x' })).rejects.toBeInstanceOf(
        SandboxFileTooLargeError,
      );
    });

    it('downloadFile rejects a sandbox id of another tenant', async () => {
      const fetchMock = mockFetch();

      await expect(
        makeProvider().downloadFile({ sandboxId: 'other.00000000-0000-0000-0000-000000000001', path: '/opt/tf/x' }),
      ).rejects.toMatchObject({ name: 'SandboxTenantMismatchError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves relative paths against the layout', async () => {
      const fetchMock = mockFetch(new Response('x', { status: 200 }));

      await makeProvider().downloadFile({ sandboxId: SANDBOX_ID, path: 'artifacts/o.txt' });

      expect(callAt(fetchMock, 0).url).toContain('path=%2Fopt%2Ftf%2Fartifacts%2Fo.txt');
    });
  });

  describe('builds', () => {
    it('build posts tenant, image and script', async () => {
      const fetchMock = mockFetch(json(202, { build_ref: 'trueforge-env-1', status: 'pending', reason: null }));

      const build = await makeProvider().build(makeEnvironment({ image: { type: 'build', build_script: 'echo hi' } }));

      const { url, init } = callAt(fetchMock, 0);
      expect(url).toBe(`${GATEWAY_URL}/v1/environments/trueforge-env-1/build`);
      expect(init.method).toBe('POST');
      expect(bodyAt(fetchMock, 0)).toEqual({
        tenant: 'acme',
        image_uri: 'registry.example/sandbox:1',
        build_script: 'echo hi',
      });
      expect(build.status).toBe('pending');
    });

    it('build sends a null script without an image build', async () => {
      const fetchMock = mockFetch(json(202, { build_ref: 'trueforge-env-1', status: 'pending', reason: null }));

      await makeProvider().build(makeEnvironment());

      expect(bodyAt(fetchMock, 0)).toMatchObject({ build_script: null });
    });

    it('getBuildStatus maps gateway 404 to not-started pending', async () => {
      mockFetch(gatewayError(404, 'not_found'));

      await expect(makeProvider().getBuildStatus(makeEnvironment())).resolves.toEqual({
        status: 'pending',
        reason: SANDBOX_BUILD_NOT_STARTED_REASON,
        metadata: { build_ref: 'trueforge-env-1', image_uri: 'registry.example/sandbox:1' },
      });
    });

    it('getBuildStatus maps building→pending, ready→ready, failed→failed with reason', async () => {
      const fetchMock = mockFetch(
        json(200, { build_ref: 'trueforge-env-1', status: 'pending', reason: null }),
        json(200, { build_ref: 'trueforge-env-1', status: 'building', reason: null }),
        json(200, { build_ref: 'trueforge-env-1', status: 'ready', reason: null }),
        json(200, { build_ref: 'trueforge-env-1', status: 'failed', reason: 'script exited 1' }),
      );
      const provider = makeProvider();
      const environment = makeEnvironment();
      const metadata = { build_ref: 'trueforge-env-1', image_uri: 'registry.example/sandbox:1' };

      const pending = await provider.getBuildStatus(environment);
      const building = await provider.getBuildStatus(environment);
      const ready = await provider.getBuildStatus(environment);
      const failed = await provider.getBuildStatus(environment);

      expect(pending).toMatchObject({ status: 'pending', metadata });
      expect(building).toMatchObject({ status: 'pending', metadata });
      expect(ready).toEqual({ status: 'ready', reason: null, metadata });
      expect(failed).toEqual({ status: 'failed', reason: 'script exited 1', metadata });
      expect(callAt(fetchMock, 0).init.method).toBe('GET');
      expect(callAt(fetchMock, 0).url).toBe(`${GATEWAY_URL}/v1/environments/trueforge-env-1/build`);
    });
  });

  describe('secrets', () => {
    it('createSecret returns gateway id and name and never logs the value', async () => {
      const fetchMock = mockFetch(json(201, { id: 'acme.s1', name: 'GH' }));
      const logger = makeSilentLogger();
      const child = makeSilentLogger();
      jest.spyOn(logger, 'child').mockReturnValue(child);
      const logged: string[] = [];
      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        jest.spyOn(child, level).mockImplementation((...args: unknown[]) => {
          logged.push(JSON.stringify(args));
          return child;
        });
      }
      const provider = new MicrosandboxSandboxProvider({
        gatewayUrl: GATEWAY_URL,
        apiKey: API_KEY,
        tenantName: 'acme',
        timeoutMs: 1000,
        idleTimeoutMinutes: 1,
        maxDurationMinutes: 1,
        fileMaxBytesForDownload: 1,
        logger,
      });

      const result = await provider.createSecret({
        name: 'GH',
        value: 'super-secret-value',
        description: 'd',
        hosts: [' API.GitHub.com. '],
      });

      expect(result).toEqual({ id: 'acme.s1', name: 'GH' });
      expect(callAt(fetchMock, 0).url).toBe(`${GATEWAY_URL}/v1/secrets`);
      expect(bodyAt(fetchMock, 0)).toEqual({
        tenant: 'acme',
        name: 'GH',
        value: 'super-secret-value',
        hosts: ['api.github.com'],
      });
      expect(logged.join('')).not.toContain('super-secret-value');
    });

    it('createSecret maps gateway 400 validation', async () => {
      mockFetch(gatewayError(400, 'validation', 'Invalid request: hosts.0: invalid_format'));

      await expect(
        makeProvider().createSecret({ name: 'GH', value: 'v', description: 'd', hosts: ['bad host'] }),
      ).rejects.toMatchObject({ status: 400, code: 'validation' });
    });

    it('updateSecret patches hosts and only sends a non-empty value', async () => {
      const fetchMock = mockFetch(json(200, { id: 'acme.s1', name: 'GH' }), json(200, { id: 'acme.s1', name: 'GH' }));
      const provider = makeProvider();

      await provider.updateSecret({ secretId: 'acme.s1', hosts: ['B.com'], value: 'new' });
      await provider.updateSecret({ secretId: 'acme.s1', hosts: ['b.com'] });

      expect(callAt(fetchMock, 0).url).toBe(`${GATEWAY_URL}/v1/secrets/acme.s1`);
      expect(callAt(fetchMock, 0).init.method).toBe('PATCH');
      expect(bodyAt(fetchMock, 0)).toEqual({ hosts: ['b.com'], value: 'new' });
      expect(bodyAt(fetchMock, 1)).toEqual({ hosts: ['b.com'] });
    });

    it('updateSecret sends empty hosts so the gateway can reject them', async () => {
      const fetchMock = mockFetch(gatewayError(400, 'validation', 'Invalid request: hosts: too_small'));

      await expect(makeProvider().updateSecret({ secretId: 'acme.s1', hosts: [' . '] })).rejects.toMatchObject({
        status: 400,
        code: 'validation',
      });
      expect(bodyAt(fetchMock, 0)).toEqual({ hosts: [] });
    });

    it('deleteSecret deletes and surfaces 404 as MicrosandboxGatewayError', async () => {
      const fetchMock = mockFetch(json(200, {}), gatewayError(404, 'not_found'));
      const provider = makeProvider();

      await provider.deleteSecret({ secretId: 'acme.s1' });
      await expect(provider.deleteSecret({ secretId: 'acme.s1' })).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
      });
      expect(callAt(fetchMock, 0).init.method).toBe('DELETE');
      expect(callAt(fetchMock, 0).url).toBe(`${GATEWAY_URL}/v1/secrets/acme.s1`);
    });
  });

  describe('resolveHostUrl via createCodeModeTransport', () => {
    async function resolveHostUrl(provider: MicrosandboxSandboxProvider): Promise<string> {
      const transport = provider.createCodeModeTransport();
      const resolver: unknown = Reflect.get(transport, 'resolveHostUrl');
      if (typeof resolver !== 'function') {
        throw new Error('transport has no resolveHostUrl');
      }
      const url: unknown = await Reflect.apply(resolver, transport, [SANDBOX_ID]);
      return String(url);
    }

    it('returns the tokenized gateway ws url', async () => {
      const fetchMock = mockFetch(
        json(200, { url: `ws://gateway.example/v1/sandboxes/${SANDBOX_ID}/nats?token=t`, expires_at: 'x' }),
      );

      await expect(resolveHostUrl(makeProvider())).resolves.toBe(
        `ws://gateway.example/v1/sandboxes/${SANDBOX_ID}/nats?token=t`,
      );
      expect(callAt(fetchMock, 0).url).toBe(`${GATEWAY_URL}/v1/sandboxes/${SANDBOX_ID}/nats-token`);
      expect(callAt(fetchMock, 0).init.method).toBe('POST');
    });

    it('rejects a sandbox id of another tenant without calling the gateway', async () => {
      const fetchMock = mockFetch();
      const transport = makeProvider().createCodeModeTransport();
      const resolver: unknown = Reflect.get(transport, 'resolveHostUrl');
      if (typeof resolver !== 'function') {
        throw new Error('transport has no resolveHostUrl');
      }

      await expect(
        Reflect.apply(resolver, transport, ['other.00000000-0000-0000-0000-000000000001']),
      ).rejects.toMatchObject({ name: 'SandboxTenantMismatchError' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws SandboxNotAvailableError when nats-token returns 404', async () => {
      mockFetch(gatewayError(404, 'not_found'));

      await expect(resolveHostUrl(makeProvider())).rejects.toBeInstanceOf(SandboxNotAvailableError);
    });
  });

  describe('validateAccess', () => {
    it('treats 404 as access ok and reports an unknown backend for an older gateway', async () => {
      const fetchMock = mockFetch(json(200, { status: 'ok' }), gatewayError(404, 'not_found'));

      await expect(makeProvider().validateAccess()).resolves.toBeNull();
      expect(callAt(fetchMock, 0).url).toBe(`${GATEWAY_URL}/healthz`);
      expect(callAt(fetchMock, 1).url).toBe(`${GATEWAY_URL}/v1/sandboxes/acme.00000000-0000-0000-0000-000000000000`);
      expect(callAt(fetchMock, 1).init.headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
    });

    it('reports the backend named by /healthz', async () => {
      mockFetch(
        json(200, { status: 'ok', gateway_version: '0.1.0', backend: 'boxlite', backend_version: '0.16.4' }),
        gatewayError(404, 'not_found'),
      );

      await expect(makeProvider().validateAccess()).resolves.toEqual({ name: 'boxlite', version: '0.16.4' });
    });

    it('reports the backend when the authenticated probe answers 200', async () => {
      mockFetch(
        json(200, { status: 'ok', backend: 'microsandbox', backend_version: '0.8.5' }),
        json(200, { sandbox_id: 'acme.x' }),
      );

      await expect(makeProvider().validateAccess()).resolves.toEqual({ name: 'microsandbox', version: '0.8.5' });
    });

    it('drops the backend name the gateway puts in front of the version', async () => {
      mockFetch(
        json(200, { status: 'ok', backend: 'boxlite', backend_version: 'boxlite 0.16.4' }),
        gatewayError(404, 'not_found'),
      );

      await expect(makeProvider().validateAccess()).resolves.toEqual({ name: 'boxlite', version: '0.16.4' });
    });

    it.each([
      ['a backend without a version', json(200, { status: 'ok', backend: 'boxlite' })],
      ['an unknown runtime version', json(200, { status: 'ok', backend: 'microsandbox', backend_version: 'unknown' })],
      ['a version that only repeats the name', json(200, { status: 'ok', backend: 'fake', backend_version: 'fake' })],
      ['a name with no version after it', json(200, { status: 'ok', backend: 'boxlite', backend_version: 'boxlite ' })],
      ['an empty backend name', json(200, { status: 'ok', backend: '', backend_version: '1' })],
      ['an oversized version', json(200, { status: 'ok', backend: 'boxlite', backend_version: 'x'.repeat(65) })],
      ['a non-JSON body', new Response('ok', { status: 200 })],
      [
        'a version with spaces',
        json(200, { status: 'ok', backend: 'boxlite', backend_version: '0.16.4 key verified' }),
      ],
      [
        'a version with a separator dot',
        json(200, { status: 'ok', backend: 'boxlite', backend_version: '0.16.4 · ok' }),
      ],
      [
        'a version with a control character',
        json(200, { status: 'ok', backend: 'boxlite', backend_version: '0.16\u202e4' }),
      ],
      ['a backend name with spaces', json(200, { status: 'ok', backend: 'box lite', backend_version: '0.16.4' })],
      [
        'a body over the size cap without a length header',
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const padding = 'x'.repeat(5000);
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ backend: 'boxlite', backend_version: '0.16.4', padding })),
              );
              controller.close();
            },
          }),
          { status: 200 },
        ),
      ],
      [
        'a body whose declared length is over the size cap',
        new Response(JSON.stringify({ backend: 'boxlite', backend_version: '0.16.4' }), {
          status: 200,
          headers: { 'Content-Length': '1000000' },
        }),
      ],
    ])('treats %s as an unknown backend without failing', async (_case, health) => {
      const fetchMock = mockFetch(health, gatewayError(404, 'not_found'));

      await expect(makeProvider().validateAccess()).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('rejects a tenant name the gateway would refuse without calling it', async () => {
      const fetchMock = mockFetch();
      const provider = new MicrosandboxSandboxProvider({
        gatewayUrl: GATEWAY_URL,
        apiKey: API_KEY,
        tenantName: 'Acme_Corp',
        timeoutMs: 120_000,
        idleTimeoutMinutes: 30,
        maxDurationMinutes: 240,
        fileMaxBytesForDownload: 1024,
        logger: makeSilentLogger(),
      });

      await expect(provider.validateAccess()).rejects.toMatchObject({ code: 'invalid_tenant' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('maps 401 to MicrosandboxGatewayError', async () => {
      mockFetch(json(200, { status: 'ok' }), gatewayError(401, 'unauthorized'));

      await expect(makeProvider().validateAccess()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    });

    it('wraps network failures with a cause', async () => {
      const cause = new TypeError('fetch failed');
      jest.spyOn(globalThis, 'fetch').mockRejectedValueOnce(cause);

      await expect(makeProvider().validateAccess()).rejects.toMatchObject({ cause });
    });
  });

  describe('layout', () => {
    it('matches the Daytona image layout', () => {
      const provider = makeProvider();
      expect(provider.getToolResultDumpDir()).toBe('/opt/tf/tool-results');
      expect(provider.getGitCredentialsPath()).toBe('/opt/tf/.git-credentials');
      expect(provider.getFileUploadsDir()).toBe('/opt/tf/uploads');
      expect(provider.getSkillsDir()).toBe('/opt/tf/skills');
      expect(provider.getSkillDownloaderPath()).toBe('/opt/tf/skill_downloader.py');
      expect(provider.getArtifactTransferPath()).toBe('/opt/tf/artifact_transfer_v1.py');
      expect(provider.getArtifactsDir()).toBe('/opt/tf/artifacts');
      expect(provider.getAdditionalInstructions()).toBeUndefined();
    });
  });
});
