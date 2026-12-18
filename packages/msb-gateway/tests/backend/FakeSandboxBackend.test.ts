import { FakeSandboxBackend } from '../../src/backend/FakeSandboxBackend';
import { BackendFileError, type BackendSandboxSpec } from '../../src/backend/SandboxBackend';
import { fakeExecHandler } from './fakeGuest';
import { describeSandboxBackendContract } from './sandboxBackend.contract';

const spec: BackendSandboxSpec = {
  name: 'acme.0b3f8f8e-58a4-4f0e-9d55-3f4c0d1e2a77',
  image: 'img',
  cpu: 1,
  memory_mib: 512,
  disk_gib: 1,
  env: {},
  network: { mode: 'none' },
  secrets: [],
  nats_publish: { host_ip: '127.0.0.1', host_port: 40000, guest_port: 4444 },
};

async function fileError(promise: Promise<unknown>): Promise<BackendFileError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof BackendFileError) {
      return err;
    }
    throw err;
  }
  throw new Error('expected BackendFileError');
}

describeSandboxBackendContract('FakeSandboxBackend', () =>
  Promise.resolve({
    backend: Object.assign(new FakeSandboxBackend(), { execHandler: fakeExecHandler }),
    spec: (name: string) => ({ ...spec, name }),
  }),
);

describe('FakeSandboxBackend', () => {
  it('reports version fake', async () => {
    expect(await new FakeSandboxBackend().version()).toBe('fake');
  });

  it('records detached commands and executes through the overridable handler', async () => {
    const backend = new FakeSandboxBackend();
    await backend.createSandbox(spec);
    await backend.startDetached({ name: spec.name, command: ['a', 'b'] });
    expect(backend.sandboxes.get(spec.name)?.started_commands).toEqual([['a', 'b']]);
    const params = { name: spec.name, command: 'echo hi', cwd: null, env: {}, timeout_ms: 1000 };
    expect(await backend.exec(params)).toEqual({ exit_code: 0, output: 'echo hi', timed_out: false });
    backend.execHandler = () => ({ exit_code: 3, output: 'x', timed_out: false });
    expect((await backend.exec(params)).exit_code).toBe(3);
  });

  it('round-trips files and raises typed file errors', async () => {
    const backend = new FakeSandboxBackend();
    await backend.createSandbox(spec);
    await backend.writeFile({ name: spec.name, path: '/a.txt', content: Buffer.from('hello') });
    const read = await backend.readFile({ name: spec.name, path: '/a.txt', max_bytes: 100 });
    expect(read.toString()).toBe('hello');
    const missing = await fileError(backend.readFile({ name: spec.name, path: '/nope', max_bytes: 100 }));
    expect(missing.kind).toBe('not_found');
    const large = await fileError(backend.readFile({ name: spec.name, path: '/a.txt', max_bytes: 2 }));
    expect(large.kind).toBe('too_large');
  });

  it('builds images, records them and can be told to fail once', async () => {
    const backend = new FakeSandboxBackend();
    const params = { image: 'img-1', image_uri: 'registry/x:1', build_script: null };
    expect(await backend.buildImage(params)).toEqual({ entrypoint: ['/usr/bin/supervisord', '-n'] });
    expect(backend.builds).toEqual(['img-1']);
    backend.failNextBuild('boom');
    await expect(backend.buildImage(params)).rejects.toThrow('boom');
    await expect(backend.buildImage(params)).resolves.toBeDefined();
  });
});
