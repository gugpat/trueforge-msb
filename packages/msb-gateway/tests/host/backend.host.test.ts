import { Image } from 'microsandbox';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BackendFileError, type SandboxBackend } from '../../src/backend/SandboxBackend';
import { SdkMicrosandboxBackend } from '../../src/backend/SdkMicrosandboxBackend';
import { openStateDb } from '../../src/state/db';
import {
  captureLogger,
  eventually,
  msbCli,
  natsHandshakeStatus,
  newSandboxName,
  nextNatsPort,
  requireMsbHome,
  requireTestImage,
  sandboxSpec,
} from './support';

const IMAGE = requireTestImage(process.env);
const MSB_HOME = requireMsbHome(process.env);
const run = promisify(execFile);

// Exercised through the seam, as the gateway uses it.
const backend: SandboxBackend = new SdkMicrosandboxBackend({
  logger: captureLogger(),
  msb_home: MSB_HOME,
  build_timeout_ms: 30 * 60_000,
  build_network: 'none',
});
const created: string[] = [];
const builtImages: string[] = [];

async function create(overrides: Parameters<typeof sandboxSpec>[0]['overrides'] = {}): Promise<string> {
  const name = newSandboxName();
  created.push(name);
  await backend.createSandbox(sandboxSpec({ name, image: IMAGE, overrides }));
  return name;
}

async function sh({
  name,
  command,
}: {
  name: string;
  command: string;
}): Promise<{ exit_code: number; output: string }> {
  const { exit_code, output } = await backend.exec({ name, command, cwd: null, env: {}, timeout_ms: 60_000 });
  return { exit_code, output };
}

// The image has no ps/pgrep; count processes by their command line from /proc. `2>/dev/null` comes first so the
// error for a process that exits between glob and read is silenced too.
const countSupervisord = String.raw`for f in /proc/[0-9]*/cmdline; do tr '\0' ' ' 2>/dev/null < "$f"; echo; done | grep -c '^/usr/bin/python3 /usr/bin/supervisord -n'`;

afterEach(async () => {
  for (const name of created.splice(0)) {
    await backend.remove(name);
  }
  for (const image of builtImages.splice(0)) {
    // The load registers the tag and the archive's `:latest` reference.
    for (const reference of [image, `${image}:latest`]) {
      await Image.remove(reference, { force: true }).catch(() => undefined);
    }
    await run('docker', ['rmi', '--force', image]).catch(() => undefined);
  }
});

it('reports the pinned microsandbox version', async () => {
  await expect(backend.version()).resolves.toBe('0.8.5');
});

it('create -> exec -> stop -> start -> exec keeps state; stop twice and remove of unknown resolve', async () => {
  const name = await create();
  expect(await sh({ name, command: 'echo kept > /tmp/state.txt; echo -n ok' })).toEqual({ exit_code: 0, output: 'ok' });

  await backend.stop(name);
  await backend.stop(name);
  // A stopped VM is never booted implicitly (that would attach it to this process).
  await expect(sh({ name, command: 'true' })).rejects.toThrow('sandbox is not running');
  expect(await backend.list()).toContainEqual({ name, state: 'stopped' });
  expect(await backend.state(name)).toBe('stopped');
  expect(await backend.state(newSandboxName())).toBeUndefined();

  await backend.start(name);
  await backend.start(name);
  await backend.startDetached({ name, command: ['/usr/bin/supervisord', '-n'] });
  expect(await sh({ name, command: 'cat /tmp/state.txt' })).toEqual({ exit_code: 0, output: 'kept\n' });

  await backend.remove(newSandboxName());
  await backend.stop(newSandboxName());
});

it('list reports running and stopped, also after an out-of-band msb stop', async () => {
  const [first, second] = await Promise.all([create(), create()]);
  await backend.stop(first);
  const listed = await backend.list();
  expect(listed).toContainEqual({ name: first, state: 'stopped' });
  expect(listed).toContainEqual({ name: second, state: 'running' });

  await msbCli(['stop', second]);
  expect(await backend.list()).toContainEqual({ name: second, state: 'stopped' });
});

it('resumes after an out-of-band stop with exactly one supervisord and NATS listening', async () => {
  const port = nextNatsPort();
  const name = newSandboxName();
  created.push(name);
  await backend.createSandbox(
    sandboxSpec({
      name,
      image: IMAGE,
      overrides: { nats_publish: { host_ip: '127.0.0.1', host_port: port, guest_port: 4444 } },
    }),
  );
  await backend.startDetached({ name, command: ['/usr/bin/supervisord', '-n'] });
  expect(await eventually({ probe: () => natsHandshakeStatus(port), until: status => status === 101 })).toBe(101);

  await msbCli(['stop', name]);
  expect(await natsHandshakeStatus(port)).not.toBe(101);

  await backend.start(name);
  await backend.startDetached({ name, command: ['/usr/bin/supervisord', '-n'] });
  expect(await sh({ name, command: countSupervisord })).toEqual({ exit_code: 0, output: '1\n' });
  expect(await sh({ name, command: "tr '\\0' ' ' < /proc/1/cmdline" })).toEqual({
    exit_code: 0,
    output: '/usr/bin/python3 /usr/bin/supervisord -n ',
  });
  expect(await eventually({ probe: () => natsHandshakeStatus(port), until: status => status === 101 })).toBe(101);
});

it('secret stays a placeholder; allowed host reachable, other hosts refused', async () => {
  const value = `hosttest-${randomBytes(8).toString('hex')}`;
  const name = await create({
    network: { mode: 'allow', tcp443_hosts: ['api.github.com', 'example.com'] },
    secrets: [{ env: 'GH_TOKEN', value, hosts: ['api.github.com'] }],
  });

  const env = await sh({ name, command: 'env' });
  expect(env.output).not.toContain(value);
  expect(env.output).toContain('GH_TOKEN=$MSB_GH_TOKEN');

  const allowed = await sh({ name, command: "curl -s -o /dev/null -w '%{http_code}' https://api.github.com/" });
  expect(allowed.output).toBe('200');

  // The placeholder only travels to the secret's own hosts.
  const foreignSecretHost = await sh({
    name,
    command: 'curl -s -H "Authorization: Bearer $GH_TOKEN" https://example.com/',
  });
  expect(foreignSecretHost.output).toContain('secret_policy_denied');
  expect(foreignSecretHost.output).not.toContain(value);

  // Names outside the allow list do not even resolve.
  const other = await sh({
    name,
    command: 'curl -s -o /dev/null -w \'%{http_code}\' https://www.google.com/; echo " rc=$?"',
  });
  expect(other.output).toBe('000 rc=6\n');
});

it('network none denies egress', async () => {
  const name = await create();
  const result = await sh({
    name,
    command: 'curl -s -o /dev/null -w \'%{http_code}\' https://api.github.com/; echo " rc=$?"',
  });
  expect(result.output).not.toMatch(/^200/);
});

it('binary round trip of 10 MiB; file errors carry fixed texts', async () => {
  const name = await create();
  const content = Buffer.alloc(256 * 40960);
  for (let index = 0; index < content.length; index += 1) {
    content[index] = index % 256;
  }
  await backend.writeFile({ name, path: '/tmp/deep/er/blob.bin', content });
  const read = await backend.readFile({ name, path: '/tmp/deep/er/blob.bin', max_bytes: 26_214_400 });
  expect(read.equals(content)).toBe(true);

  await expect(backend.readFile({ name, path: '/tmp/deep/er/blob.bin', max_bytes: 1000 })).rejects.toEqual(
    new BackendFileError('too_large', 'File exceeds 1000 bytes'),
  );
  await expect(backend.readFile({ name, path: '/tmp/nope', max_bytes: 1000 })).rejects.toMatchObject({
    kind: 'not_found',
    message: 'No such file',
  });
  await expect(backend.readFile({ name, path: '/tmp/deep', max_bytes: 1000 })).rejects.toMatchObject({
    kind: 'is_directory',
    message: 'Path is a directory',
  });
});

it('timeout kills the guest process', async () => {
  const name = await create();
  const started = Date.now();
  const result = await backend.exec({ name, command: 'sleep 100', cwd: null, env: {}, timeout_ms: 2000 });
  expect(result).toMatchObject({ timed_out: true });
  expect(Date.now() - started).toBeLessThan(30_000);
  // The kill lands asynchronously, shortly after the timeout error.
  const left = await eventually({
    probe: () => sh({ name, command: 'for f in /proc/[0-9]*/comm; do cat "$f" 2>/dev/null; done | grep -cx sleep' }),
    until: result => result.exit_code === 1,
    timeout_ms: 10_000,
  });
  expect(left).toEqual({ exit_code: 1, output: '0\n' });
});

it('exec passes cwd and env', async () => {
  const name = await create();
  const result = await backend.exec({
    name,
    command: 'pwd; echo "$GREETING"',
    cwd: '/tmp',
    env: { GREETING: 'hi there' },
    timeout_ms: 60_000,
  });
  expect(result).toEqual({ exit_code: 0, output: '/tmp\nhi there\n', timed_out: false });
  expect(await sh({ name, command: 'echo out; echo err >&2; exit 3' })).toEqual({ exit_code: 3, output: 'out\nerr\n' });
});

it('parallel creates all come up running', async () => {
  const names = await Promise.all(Array.from({ length: 5 }, () => create()));
  const listed = await backend.list();
  for (const name of names) {
    expect(listed).toContainEqual({ name, state: 'running' });
  }
});

it('builds an image from a base plus script, and reports failures with fixed texts', async () => {
  const image = `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`;
  builtImages.push(image);
  await expect(
    backend.buildImage({ image, image_uri: IMAGE, build_script: 'echo built > /etc/hosttest-marker' }),
  ).resolves.toEqual({ entrypoint: ['/usr/bin/supervisord', '-n'] });

  const name = newSandboxName();
  created.push(name);
  await backend.createSandbox(sandboxSpec({ name, image }));
  expect(await sh({ name, command: 'cat /etc/hosttest-marker' })).toEqual({ exit_code: 0, output: 'built\n' });

  const failing = `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`;
  builtImages.push(failing);
  const failure = backend.buildImage({
    image: failing,
    image_uri: IMAGE,
    build_script: 'echo BUILDSCRIPTMARK; exit 3',
  });
  await expect(failure).rejects.toThrow('image build failed (docker build exit 1)');
  await expect(failure).rejects.not.toThrow('BUILDSCRIPTMARK');
});

it('start resolves only once the VM runs, so exec right after it succeeds', async () => {
  const name = await create();
  await backend.stop(name);
  await backend.start(name);
  expect(await sh({ name, command: 'echo -n up' })).toEqual({ exit_code: 0, output: 'up' });

  await msbCli(['stop', name]);
  await backend.start(name);
  expect(await sh({ name, command: 'echo -n again' })).toEqual({ exit_code: 0, output: 'again' });
});

it('stop kills a guest whose PID 1 ignores SIGTERM once the grace period is over', async () => {
  const graceMs = 3000;
  const impatient: SandboxBackend = new SdkMicrosandboxBackend({
    logger: captureLogger(),
    msb_home: MSB_HOME,
    stop_grace_ms: graceMs,
    build_timeout_ms: 30 * 60_000,
    build_network: 'none',
  });
  const image = `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`;
  builtImages.push(image);
  // `sleep` as PID 1 has no SIGTERM handler, and the kernel never delivers default-action signals to PID 1.
  await backend.buildImage({
    image,
    image_uri: IMAGE,
    build_script:
      "printf '#!/bin/sh\\nexec sleep infinity\\n' > /usr/bin/supervisord && chmod 755 /usr/bin/supervisord",
  });
  const name = newSandboxName();
  created.push(name);
  await impatient.createSandbox(sandboxSpec({ name, image }));
  expect(await sh({ name, command: "tr '\\0' ' ' < /proc/1/cmdline" })).toEqual({
    exit_code: 0,
    output: 'sleep infinity ',
  });

  const started = Date.now();
  await impatient.stop(name);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(graceMs);
  expect(elapsed).toBeLessThan(graceMs + 15_000);
  expect(await impatient.list()).toContainEqual({ name, state: 'stopped' });
});

it('state db is 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'msb-gateway-host-'));
  try {
    const fresh = join(dir, 'fresh.db');
    openStateDb(fresh).close();
    expect(statSync(fresh).mode & 0o777).toBe(0o600);

    const existing = join(dir, 'existing.db');
    writeFileSync(existing, '', { mode: 0o644 });
    openStateDb(existing).close();
    expect(statSync(existing).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
