import { JsBoxlite } from '@boxlite-ai/boxlite';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BoxliteBackend } from '../../src/backend/BoxliteBackend';
import { imageLayoutPath } from '../../src/backend/boxliteBuild';
import { hardenBoxliteHome } from '../../src/backend/boxliteHardening';
import { toBoxOptions } from '../../src/backend/boxliteMapping';
import { purgeSecretResidue } from '../../src/backend/boxlitePurge';
import { BackendFileError } from '../../src/backend/SandboxBackend';
import { describeSandboxBackendContract } from '../backend/sandboxBackend.contract';
import { captureLogger, eventually, natsHandshakeStatus, newSandboxName, nextNatsPort, sandboxSpec } from './support';

// BoxLite counterparts of backend/gateway/logs host tests (same names). Registered only with
// MSB_E2E_BACKEND=boxlite (plus MSB_GATEWAY_BOXLITE_HOME and MSB_HOST_TEST_IMAGE, the TrueForge sandbox image in the
// host's docker); the msb host runs skip them. The suite first builds that image into the BoxLite store.
const boxlite = process.env['MSB_E2E_BACKEND'] === 'boxlite';
const suite = boxlite ? describe : describe.skip;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set for the boxlite host tests`);
  }
  return value;
}

const BUILD_TIMEOUT_MS = 30 * 60_000;
const execFileAsync = promisify(execFile);

// One adapter for the whole file: BoxLite allows a single runtime per home.
let shared: BoxliteBackend | undefined;
function backend(): BoxliteBackend {
  shared ??= new BoxliteBackend({
    logger: captureLogger(),
    boxlite_home: requireEnv('MSB_GATEWAY_BOXLITE_HOME'),
    build_timeout_ms: BUILD_TIMEOUT_MS,
    build_network: 'none',
  });
  return shared;
}

/** The TrueForge sandbox image, built into the store once per run; every box of the suite boots from it. */
const HOST_IMAGE = 'msb-gateway/hosttest-boxlite';

if (boxlite) {
  beforeAll(async () => {
    await backend().buildImage({ image: HOST_IMAGE, image_uri: requireEnv('MSB_HOST_TEST_IMAGE'), build_script: null });
  }, BUILD_TIMEOUT_MS);
}

function spec(name: string): ReturnType<typeof sandboxSpec> {
  return sandboxSpec({ name, image: HOST_IMAGE });
}

// The contract names its sandboxes `contract.<uuid>` and removes foreign ones itself.
async function removeContractSandboxes(): Promise<void> {
  for (const { name } of await backend().list()) {
    if (name.startsWith('contract.')) {
      await backend().remove(name);
    }
  }
}

async function sh({
  name,
  command,
}: {
  name: string;
  command: string;
}): Promise<{ exit_code: number; output: string }> {
  const { exit_code, output } = await backend().exec({ name, command, cwd: null, env: {}, timeout_ms: 60_000 });
  return { exit_code, output };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Pids of host processes (other than this one) holding files open under `dir`: the VM of a box. */
function processesHolding(dir: string): number[] {
  return readdirSync('/proc')
    .filter(entry => /^\d+$/.test(entry) && Number(entry) !== process.pid)
    .filter(entry => {
      try {
        return readdirSync(`/proc/${entry}/fd`).some(fd => {
          try {
            return readlinkSync(`/proc/${entry}/fd/${fd}`).startsWith(dir);
          } catch {
            return false;
          }
        });
      } catch {
        return false;
      }
    })
    .map(Number);
}

function filesContaining({ dir, value }: { dir: string; value: string }): string[] {
  const hits: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      hits.push(...filesContaining({ dir: path, value }));
    } else if (entry.isFile() && statSync(path).size > 0 && readFileSync(path).includes(value)) {
      hits.push(path);
    }
  }
  return hits;
}

// The image has no ps/pgrep; count processes by their command line from /proc.
const countSupervisord = String.raw`for f in /proc/[0-9]*/cmdline; do tr '\0' ' ' 2>/dev/null < "$f"; echo; done | grep -c '^/usr/bin/python3 /usr/bin/supervisord -n'`;

if (boxlite) {
  describeSandboxBackendContract('BoxliteBackend (host)', () =>
    Promise.resolve({ backend: backend(), spec, cleanup: removeContractSandboxes }),
  );
}

suite('boxlite host tests', () => {
  it('reports the pinned boxlite version', async () => {
    expect(await backend().version()).toBe('boxlite 0.16.4');
  });

  it('create -> stop -> start keeps the sandbox; stop twice and remove of unknown resolve', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      await backend().stop(name);
      await backend().stop(name);
      await backend().start(name);
      expect(await backend().state(name)).toBe('running');
      await expect(backend().remove(newSandboxName())).resolves.toBeUndefined();
    } finally {
      await backend().remove(name);
    }
  });

  it('list reports running and stopped', async () => {
    const running = newSandboxName();
    const stopped = newSandboxName();
    try {
      await backend().createSandbox(spec(running));
      await backend().createSandbox(spec(stopped));
      await backend().stop(stopped);
      const listed = await backend().list();
      expect(listed).toContainEqual({ name: running, state: 'running' });
      expect(listed).toContainEqual({ name: stopped, state: 'stopped' });
    } finally {
      await backend().remove(running);
      await backend().remove(stopped);
    }
  });

  it('start resolves only once the VM runs', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      await backend().stop(name);
      await backend().start(name);
      expect(await backend().state(name)).toBe('running');
    } finally {
      await backend().remove(name);
    }
  });

  it('resumes after an out-of-band stop with exactly one supervisord and NATS listening', async () => {
    const port = nextNatsPort();
    const name = newSandboxName();
    try {
      await backend().createSandbox(
        sandboxSpec({
          name,
          image: HOST_IMAGE,
          overrides: { nats_publish: { host_ip: '127.0.0.1', host_port: port, guest_port: 4444 } },
        }),
      );
      await backend().startDetached({ name, command: ['/usr/bin/supervisord', '-n'] });
      expect(await eventually({ probe: () => natsHandshakeStatus(port), until: status => status === 101 })).toBe(101);

      // No second runtime may open the home, so "out of band" is the adapter's own stop; the entrypoint must
      // come back on its own at the next boot.
      await backend().stop(name);
      expect(await natsHandshakeStatus(port)).not.toBe(101);

      await backend().start(name);
      await backend().startDetached({ name, command: ['/usr/bin/supervisord', '-n'] });
      expect(await sh({ name, command: countSupervisord })).toEqual({ exit_code: 0, output: '1\n' });
      expect(await sh({ name, command: "tr '\\0' ' ' < /proc/1/cmdline" })).toEqual({
        exit_code: 0,
        output: '/usr/bin/python3 /usr/bin/supervisord -n ',
      });
      expect(await eventually({ probe: () => natsHandshakeStatus(port), until: status => status === 101 })).toBe(101);
    } finally {
      await backend().remove(name);
    }
  });

  it('exec after start succeeds', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      expect(await sh({ name, command: 'echo kept > /var/tmp/state.txt; echo -n ok' })).toEqual({
        exit_code: 0,
        output: 'ok',
      });
      await backend().stop(name);
      // A stopped box is never booted implicitly by exec.
      await expect(sh({ name, command: 'true' })).rejects.toThrow('sandbox is not running');
      expect(await backend().state(name)).toBe('stopped');
      await backend().start(name);
      expect(await sh({ name, command: 'cat /var/tmp/state.txt' })).toEqual({ exit_code: 0, output: 'kept\n' });
    } finally {
      await backend().remove(name);
    }
  });
  it('secret stays a placeholder; allowed host reachable, other hosts refused', async () => {
    const value = `hosttest-${randomBytes(8).toString('hex')}`;
    const name = newSandboxName();
    try {
      await backend().createSandbox(
        sandboxSpec({
          name,
          image: HOST_IMAGE,
          overrides: {
            network: { mode: 'allow', tcp443_hosts: ['api.github.com'] },
            secrets: [{ env: 'API_TOKEN', value, hosts: ['api.github.com'] }],
          },
        }),
      );
      expect(await sh({ name, command: 'echo "$API_TOKEN"' })).toEqual({
        exit_code: 0,
        output: '<BOXLITE_SECRET:secret0>\n',
      });
      // Neither environments nor the guest filesystem carry the value (spike G6 scan).
      const scan = await sh({
        name,
        command: `cat /proc/[0-9]*/environ 2>/dev/null | grep -c ${value}; grep -rls ${value} /etc /root /tmp /home 2>/dev/null | wc -l`,
      });
      expect(scan.output).toBe('0\n0\n');

      // The secret host is intercepted with the box CA, which the system store trusts.
      const allowed = await sh({
        name,
        command: `curl -s -o /dev/null -w '%{http_code}' --retry 2 -m 30 -H "Authorization: Bearer $API_TOKEN" https://api.github.com/`,
      });
      expect(allowed.output).toMatch(/^[24]\d\d$/);

      // BoxLite resolves every name, so refusal shows as a failed connection, not as rc=6.
      const other = await sh({
        name,
        command: `curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $API_TOKEN" https://www.github.com/; echo " rc=$?"`,
      });
      expect(other.output).toMatch(/^000 rc=[1-9]\d*\n$/);
    } finally {
      await backend().remove(name);
    }
  });

  // Establishes the guest path for SSL_CERT_FILE/REQUESTS_CA_BUNDLE; the adapter sets neither until this passes.
  it('the guest system bundle trusts the BoxLite MITM CA', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(
        sandboxSpec({
          name,
          image: HOST_IMAGE,
          overrides: {
            network: { mode: 'allow', tcp443_hosts: ['api.github.com'] },
            secrets: [{ env: 'API_TOKEN', value: 'hosttest-ca', hosts: ['api.github.com'] }],
          },
        }),
      );
      const probe = await sh({
        name,
        command: `curl -s --retry 2 -m 30 -o /dev/null -w '%{http_code}' --cacert /etc/ssl/certs/ca-certificates.crt https://api.github.com/`,
      });
      expect(probe.output).toMatch(/^[24]\d\d$/);
    } finally {
      await backend().remove(name);
    }
  });

  it('network none denies egress', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      const result = await sh({
        name,
        command: `curl -s -m 20 -o /dev/null -w '%{http_code}' https://api.github.com/; echo " rc=$?"`,
      });
      expect(result.output).toMatch(/^000 rc=[1-9]\d*\n$/);
    } finally {
      await backend().remove(name);
    }
  });

  // Own home and runtime: the purge needs a stopped runtime, and the shared adapter keeps its runtime open.
  // Boots from the shared home's layout; assumes a fresh home boots under the loaded AppArmor profile (spike G1).
  it('no secret remains in the boxlite home after remove and purge', async () => {
    const value = `hosttest-${randomBytes(8).toString('hex')}`;
    const home = mkdtempSync(join(tmpdir(), 'boxlite-purge-'));
    const scan = (): string[] => {
      const hits: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(path);
          } else if (entry.isFile() && statSync(path).size > 0 && readFileSync(path).includes(value)) {
            hits.push(path);
          }
        }
      };
      walk(home);
      return hits;
    };
    await hardenBoxliteHome({ home });
    const runtime = new JsBoxlite({ homeDir: home });
    let shutDown = false;
    try {
      const name = newSandboxName();
      const box = await runtime.create(
        toBoxOptions({
          spec: sandboxSpec({
            name,
            image: HOST_IMAGE,
            overrides: {
              network: { mode: 'allow', tcp443_hosts: ['example.com'] },
              secrets: [{ env: 'API_TOKEN', value, hosts: ['example.com'] }],
            },
          }),
          rootfs_path: imageLayoutPath({ boxlite_home: requireEnv('MSB_GATEWAY_BOXLITE_HOME'), image: HOST_IMAGE }),
        }),
        name,
      );
      await box.start();
      await box.stop();
      await runtime.remove(name, true);
      await runtime.shutdown();
      shutDown = true;
      // Non-vacuous: the value is stored in plaintext until the purge (spike G6/G7b); also pins the DB path.
      expect(scan().some(path => path.endsWith(join('db', 'boxlite.db')) || path.includes('boxlite.db-wal'))).toBe(
        true,
      );

      purgeSecretResidue({ home });
      expect(scan()).toEqual([]);
    } finally {
      if (!shutDown) {
        await runtime.shutdown();
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
  it('binary round trip of 10 MiB; file errors carry fixed texts', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      const content = Buffer.alloc(256 * 40960);
      for (let index = 0; index < content.length; index += 1) {
        content[index] = index % 256;
      }
      await backend().writeFile({ name, path: '/tmp/deep/er/blob.bin', content });
      const read = await backend().readFile({ name, path: '/tmp/deep/er/blob.bin', max_bytes: 26_214_400 });
      expect(read.equals(content)).toBe(true);

      await expect(backend().readFile({ name, path: '/tmp/deep/er/blob.bin', max_bytes: 1000 })).rejects.toEqual(
        new BackendFileError('too_large', 'File exceeds 1000 bytes'),
      );
      await expect(backend().readFile({ name, path: '/tmp/nope', max_bytes: 1000 })).rejects.toMatchObject({
        kind: 'not_found',
        message: 'No such file',
      });
      await expect(backend().readFile({ name, path: '/tmp/deep', max_bytes: 1000 })).rejects.toMatchObject({
        kind: 'is_directory',
        message: 'Path is a directory',
      });
    } finally {
      await backend().remove(name);
    }
  });

  it('timeout kills the guest process', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      const started = Date.now();
      const result = await backend().exec({ name, command: 'sleep 100', cwd: null, env: {}, timeout_ms: 2000 });
      expect(result).toMatchObject({ timed_out: true });
      expect(Date.now() - started).toBeLessThan(30_000);
      // The kill lands asynchronously, shortly after the timeout.
      const left = await eventually({
        probe: () =>
          sh({ name, command: 'for f in /proc/[0-9]*/comm; do cat "$f" 2>/dev/null; done | grep -cx sleep' }),
        until: probe => probe.exit_code === 1,
        timeout_ms: 10_000,
      });
      expect(left).toEqual({ exit_code: 1, output: '0\n' });
    } finally {
      await backend().remove(name);
    }
  });

  it('exec passes cwd and env', async () => {
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      const result = await backend().exec({
        name,
        command: 'pwd; echo "$GREETING"',
        cwd: '/tmp',
        env: { GREETING: 'hi there' },
        timeout_ms: 60_000,
      });
      expect(result).toEqual({ exit_code: 0, output: '/tmp\nhi there\n', timed_out: false });
      expect(await sh({ name, command: 'echo out; echo err >&2; exit 3' })).toEqual({
        exit_code: 3,
        output: 'out\nerr\n',
      });
    } finally {
      await backend().remove(name);
    }
  });
  it('parallel creates all come up running', async () => {
    const names = [newSandboxName(), newSandboxName(), newSandboxName()];
    try {
      await Promise.all(names.map(name => backend().createSandbox(spec(name))));
      for (const name of names) {
        expect(await backend().state(name)).toBe('running');
        expect(await sh({ name, command: 'echo -n up' })).toEqual({ exit_code: 0, output: 'up' });
      }
    } finally {
      await Promise.all(names.map(name => backend().remove(name)));
    }
  });
  it('TrueForge sandbox image is in the store and startable', async () => {
    const layout = imageLayoutPath({ boxlite_home: requireEnv('MSB_GATEWAY_BOXLITE_HOME'), image: HOST_IMAGE });
    expect(statSync(layout).mode & 0o777).toBe(0o700);
    expect(statSync(join(layout, 'index.json')).isFile()).toBe(true);
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      expect(await backend().state(name)).toBe('running');
    } finally {
      await backend().remove(name);
    }
  });

  it(
    'builds an image from a base plus script, and reports failures with fixed texts',
    async () => {
      const image = `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`;
      await expect(
        backend().buildImage({
          image,
          image_uri: requireEnv('MSB_HOST_TEST_IMAGE'),
          build_script: 'echo built > /etc/hosttest-marker',
        }),
      ).resolves.toEqual({ entrypoint: ['/usr/bin/supervisord', '-n'] });
      const name = newSandboxName();
      try {
        await backend().createSandbox(sandboxSpec({ name, image }));
        expect(await sh({ name, command: 'cat /etc/hosttest-marker' })).toEqual({ exit_code: 0, output: 'built\n' });
      } finally {
        await backend().remove(name);
      }

      const failure = backend().buildImage({
        image: `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`,
        image_uri: requireEnv('MSB_HOST_TEST_IMAGE'),
        build_script: 'echo BUILDSCRIPTMARK; exit 3',
      });
      await expect(failure).rejects.toThrow(
        new Error('build script failed; build network is disabled, see MSB_GATEWAY_BUILD_NETWORK'),
      );
      const missing = backend().buildImage({
        image: `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`,
        image_uri: `localhost:1/msb-gateway-hosttest-missing:${randomBytes(4).toString('hex')}`,
        build_script: null,
      });
      await expect(missing).rejects.toThrow(new Error('base image not found or cannot be pulled'));
    },
    BUILD_TIMEOUT_MS,
  );

  it('a build past its timeout fails with a fixed text', async () => {
    // Builds open no runtime, so a second adapter on the same home is fine here.
    const impatient = new BoxliteBackend({
      logger: captureLogger(),
      boxlite_home: requireEnv('MSB_GATEWAY_BOXLITE_HOME'),
      build_timeout_ms: 5000,
      build_network: 'none',
    });
    const started = Date.now();
    await expect(
      impatient.buildImage({
        image: `msb-gateway/hosttest-${randomBytes(4).toString('hex')}`,
        image_uri: requireEnv('MSB_HOST_TEST_IMAGE'),
        build_script: 'sleep 600',
      }),
    ).rejects.toThrow(new Error('image build timed out'));
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  // Spike G2 proved only ENTRYPOINT for rootfsPath; the adapter passes no image ENV/WORKDIR itself.
  it('applies the image ENV, WORKDIR and ENTRYPOINT to PID 1', async () => {
    const { stdout } = await execFileAsync('docker', [
      'image',
      'inspect',
      '--format',
      '{{json .Config}}',
      '--',
      requireEnv('MSB_HOST_TEST_IMAGE'),
    ]);
    const config: unknown = JSON.parse(stdout);
    const field = (key: string): unknown =>
      typeof config === 'object' && config !== null && key in config ? Reflect.get(config, key) : undefined;
    const envValue = field('Env');
    const env = Array.isArray(envValue) ? envValue.filter((entry): entry is string => typeof entry === 'string') : [];
    const workdirValue = field('WorkingDir');
    const workdir = typeof workdirValue === 'string' && workdirValue !== '' ? workdirValue : '/';
    const name = newSandboxName();
    try {
      await backend().createSandbox(spec(name));
      const pid1 = await sh({ name, command: "readlink /proc/1/cwd; tr '\\0' '\\n' < /proc/1/environ" });
      const [cwd, ...pid1Env] = pid1.output.split('\n');
      expect(cwd).toBe(workdir);
      expect(pid1Env).toEqual(expect.arrayContaining(env));
      expect(await sh({ name, command: "tr '\\0' ' ' < /proc/1/cmdline" })).toEqual({
        exit_code: 0,
        output: '/usr/bin/python3 /usr/bin/supervisord -n ',
      });
    } finally {
      await backend().remove(name);
    }
  });

  // A frozen VM process cannot stop gracefully, so the adapter falls back to SIGKILL after its grace period.
  it('stop kills a box that cannot stop gracefully once the grace period is over', async () => {
    const name = newSandboxName();
    try {
      const boxes = join(requireEnv('MSB_GATEWAY_BOXLITE_HOME'), 'boxes');
      const before = new Set(readdirSync(boxes));
      await backend().createSandbox(spec(name));
      const created = readdirSync(boxes).filter(entry => !before.has(entry));
      expect(created).toHaveLength(1);
      const pids = processesHolding(join(boxes, created[0] ?? ''));
      expect(pids.length).toBeGreaterThan(0);
      // A frozen VM cannot confirm a graceful stop.
      const vm = pids.find(pid => readFileSync(`/proc/${pid}/comm`, 'utf8').startsWith('libkrun'));
      expect(vm).toBeDefined();
      process.kill(vm ?? 0, 'SIGSTOP');
      const started = Date.now();
      await backend().stop(name);
      expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
      expect(await backend().state(name)).toBe('stopped');
      // The kill also takes the jail and the VM with it.
      expect(
        await eventually({
          probe: () => Promise.resolve(pids.filter(isAlive)),
          until: alive => alive.length === 0,
          timeout_ms: 20_000,
        }),
      ).toEqual([]);
    } finally {
      await backend().remove(name);
    }
  });

  it('state db is 0600', () => {
    const db = join(requireEnv('MSB_GATEWAY_BOXLITE_HOME'), 'db');
    const files = readdirSync(db).filter(file => file.startsWith('boxlite.db'));
    expect(files).toContain('boxlite.db');
    for (const file of files) {
      expect(statSync(join(db, file)).mode & 0o777).toBe(0o600);
    }
  });

  // Own home, written by a child process that exits like a stopping gateway; BoxLite allows one runtime per home.
  it('survives a gateway restart: the same sandbox id still executes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'boxlite-restart-'));
    const name = newSandboxName();
    try {
      await execFileAsync(
        'corepack',
        [
          'pnpm',
          'exec',
          'tsx',
          'tests/host/boxliteRestartChild.ts',
          home,
          imageLayoutPath({ boxlite_home: requireEnv('MSB_GATEWAY_BOXLITE_HOME'), image: HOST_IMAGE }),
          name,
        ],
        { timeout: 120_000 },
      );
      const second = new BoxliteBackend({
        logger: captureLogger(),
        boxlite_home: home,
        build_timeout_ms: BUILD_TIMEOUT_MS,
        build_network: 'none',
      });
      await second.adoptRunning();
      expect(await second.state(name)).toBe('stopped');
      await second.start(name);
      const read = await second.exec({
        name,
        command: 'cat /var/tmp/restart.txt',
        cwd: null,
        env: {},
        timeout_ms: 60_000,
      });
      expect(read).toMatchObject({ exit_code: 0, output: 'kept\n' });
      await second.stop(name);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('no exec output persists in plaintext', async () => {
    const name = newSandboxName();
    const value = `hosttest-${randomBytes(8).toString('hex')}`;
    try {
      await backend().createSandbox(spec(name));
      expect(await sh({ name, command: `echo ${value}` })).toEqual({ exit_code: 0, output: `${value}\n` });
      await backend().stop(name);
      expect(filesContaining({ dir: requireEnv('MSB_GATEWAY_BOXLITE_HOME'), value })).toEqual([]);
    } finally {
      await backend().remove(name);
    }
  });
});
