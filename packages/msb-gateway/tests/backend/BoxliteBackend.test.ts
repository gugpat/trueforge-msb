import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoxliteBackend, type BoxliteRuntime } from '../../src/backend/BoxliteBackend';
import { imageLayoutPath } from '../../src/backend/boxliteBuild';
import type { GuestBox } from '../../src/backend/boxliteExec';
import type { BoxliteBoxOptions } from '../../src/backend/boxliteMapping';
import type { RunCommand } from '../../src/backend/imageBuild';
import { BackendFileError, type BackendNetwork, type BackendSandboxSpec } from '../../src/backend/SandboxBackend';
import { createCaptureTransport, createLogger } from '../../src/logging';
import { runFakeGuest, type GuestFs, type GuestOutcome } from './fakeGuest';
import { describeSandboxBackendContract } from './sandboxBackend.contract';

const ID = 'acme.0b3f8f8e-58a4-4f0e-9d55-3f4c0d1e2a77';

function spec(name: string): BackendSandboxSpec {
  return {
    name,
    image: 'img',
    cpu: 1,
    memory_mib: 512,
    disk_gib: 1,
    env: {},
    network: { mode: 'none' },
    secrets: [],
    nats_publish: { host_ip: '127.0.0.1', host_port: 40000, guest_port: 4444 },
  };
}

interface FakeBox {
  status: string;
  pid?: number;
  /** Bumped on every stop: older handles are stale, as in the SDK. */
  generation: number;
  options: BoxliteBoxOptions | undefined;
}

/** In-memory stand-in for the SDK runtime, including its traps (stale handles, `configured` after create). */
class FakeRuntime implements BoxliteRuntime {
  readonly boxes = new Map<string, FakeBox>();
  readonly gets: string[] = [];
  hangStop = false;
  failNextList = false;
  /** Stop takes effect but the call still rejects, as when the box went down concurrently. */
  rejectStop = false;
  failNextRemove = false;
  /** Rejects every exec, like an SDK that fails mid-call; the message carries path and secret sentinels. */
  execFailure: Error | undefined;
  /** Counts stdin handles that were closed. */
  stdinClosed = 0;
  /** `exec` never resolves, as with a wedged box shim. */
  hangExec = false;
  readonly guests = new Map<string, GuestFs>();

  create(options: BoxliteBoxOptions, name: string): Promise<ReturnType<FakeRuntime['handle']>> {
    if (this.boxes.has(name)) {
      return Promise.reject(new Error(`already exists: ${name}`));
    }
    this.boxes.set(name, { status: 'configured', generation: 0, options });
    return Promise.resolve(this.handle(name));
  }

  get(name: string): Promise<ReturnType<FakeRuntime['handle']> | null> {
    this.gets.push(name);
    return Promise.resolve(this.boxes.has(name) ? this.handle(name) : null);
  }

  getInfo(name: string): Promise<{ name: string; state: { status: string; running: boolean; pid?: number } } | null> {
    const box = this.boxes.get(name);
    return Promise.resolve(box === undefined ? null : this.toInfo(name, box));
  }

  listInfo(): Promise<{ name: string; state: { status: string; running: boolean; pid?: number } }[]> {
    if (this.failNextList) {
      this.failNextList = false;
      return Promise.reject(new Error('database error: locked'));
    }
    return Promise.resolve([...this.boxes].map(([name, box]) => this.toInfo(name, box)));
  }

  remove(name: string): Promise<void> {
    if (this.failNextRemove) {
      this.failNextRemove = false;
      this.boxes.delete(name);
      return Promise.reject(new Error(`not found: ${name}`));
    }
    if (!this.boxes.delete(name)) {
      return Promise.reject(new Error(`not found: ${name}`));
    }
    return Promise.resolve();
  }

  private toInfo(
    name: string,
    box: FakeBox,
  ): { name: string; state: { status: string; running: boolean; pid?: number } } {
    const running = box.status === 'running' || box.status === 'starting';
    return {
      name,
      state: box.pid === undefined ? { status: box.status, running } : { status: box.status, running, pid: box.pid },
    };
  }

  readonly execs: { argv: string[]; env: Record<string, string> }[] = [];

  private guest(name: string): GuestFs {
    const existing = this.guests.get(name);
    if (existing !== undefined) {
      return existing;
    }
    const created: GuestFs = { files: new Map(), dirs: new Set(), denied: new Set() };
    this.guests.set(name, created);
    return created;
  }

  private handle(name: string): {
    start(): Promise<void>;
    stop(): Promise<void>;
    exec: GuestBox['exec'];
  } {
    const generation = this.boxes.get(name)?.generation;
    const live = (): FakeBox => {
      const box = this.boxes.get(name);
      if (box === undefined || box.generation !== generation) {
        throw new Error('invalid state: stale handle');
      }
      return box;
    };
    return {
      start: () =>
        Promise.resolve().then(() => {
          live().status = 'running';
        }),
      stop: () =>
        Promise.resolve().then(() => {
          const box = live();
          if (this.hangStop) {
            return new Promise<void>(() => undefined);
          }
          box.status = 'stopped';
          box.generation += 1;
          if (this.rejectStop) {
            throw new Error('invalid state: already stopping');
          }
          return undefined;
        }),
      exec: (command, args, env, _tty, _user, _timeout, cwd) =>
        Promise.resolve().then(() => {
          if (live().status !== 'running') {
            throw new Error('invalid state: not running');
          }
          if (this.execFailure !== undefined) {
            throw this.execFailure;
          }
          if (this.hangExec) {
            return new Promise<never>(() => undefined);
          }
          this.execs.push({ argv: [command, ...(args ?? [])], env: Object.fromEntries(env ?? []) });
          return this.execution({
            argv: [command, ...(args ?? [])],
            env: Object.fromEntries(env ?? []),
            cwd: cwd ?? null,
            fs: this.guest(name),
          });
        }),
    };
  }

  /** Runs lazily, after stdin was closed when it was requested; a hanging process ends with `kill`. */
  private execution({
    argv,
    env,
    cwd,
    fs,
  }: {
    argv: string[];
    env: Record<string, string>;
    cwd: string | null;
    fs: GuestFs;
  }): Awaited<ReturnType<GuestBox['exec']>> {
    const input: Buffer[] = [];
    let stdinUsed = false;
    let closeStdin: () => void = () => undefined;
    const stdinClosed = new Promise<void>(resolve => {
      closeStdin = resolve;
    });
    let kill: () => void = () => undefined;
    const killed = new Promise<void>(resolve => {
      kill = resolve;
    });
    let started: Promise<GuestOutcome> | undefined;
    const outcome = (): Promise<GuestOutcome> =>
      (started ??= (async () => {
        if (stdinUsed) {
          await stdinClosed;
        }
        return runFakeGuest({ argv, env, cwd, stdin: Buffer.concat(input), fs });
      })());
    const stream = (pick: 'stdout' | 'stderr'): { next(): Promise<string | null> } => {
      let offset = 0;
      return {
        next: async () => {
          const result = await outcome();
          const part = result[pick].slice(offset, offset + 100_000);
          offset += part.length;
          if (part === '' && result.hang === true) {
            await killed;
          }
          return part === '' ? null : part;
        },
      };
    };
    return {
      stdin: () => {
        stdinUsed = true;
        return Promise.resolve({
          write: (data: Buffer) => {
            input.push(data);
            return Promise.resolve();
          },
          writeString: (text: string) => {
            input.push(Buffer.from(text));
            return Promise.resolve();
          },
          close: () => {
            this.stdinClosed += 1;
            closeStdin();
            return Promise.resolve();
          },
        });
      },
      stdout: () => Promise.resolve(stream('stdout')),
      stderr: () => Promise.resolve(stream('stderr')),
      wait: async () => {
        const result = await outcome();
        if (result.hang === true) {
          await killed;
          return { exitCode: 137 };
        }
        return { exitCode: result.code };
      },
      kill: () => {
        kill();
        return Promise.resolve();
      },
    };
  }
}

function makeBackend(
  runtime = new FakeRuntime(),
  run: RunCommand = () => Promise.reject(new Error('no command runs in this test')),
): {
  backend: BoxliteBackend;
  runtime: FakeRuntime;
  opened: string[];
  lines: string[];
} {
  const opened: string[] = [];
  const lines: string[] = [];
  const backend = new BoxliteBackend({
    logger: createLogger({ transports: [createCaptureTransport(lines)] }),
    boxlite_home: '/srv/boxlite',
    stop_grace_ms: 20,
    build_timeout_ms: 60_000,
    build_network: 'none',
    run_command: run,
    open_runtime: home => {
      opened.push(home);
      return Promise.resolve(runtime);
    },
  });
  return { backend, runtime, opened, lines };
}

describeSandboxBackendContract('BoxliteBackend (mocked SDK)', () =>
  Promise.resolve({ backend: makeBackend().backend, spec }),
);

describe('BoxliteBackend', () => {
  it('reports the pinned SDK version without opening the runtime', async () => {
    const { backend, opened } = makeBackend();
    expect(await backend.version()).toBe('boxlite 0.16.4');
    expect(opened).toEqual([]);
  });

  it('opens exactly one runtime on the configured home, lazily', async () => {
    const { backend, opened } = makeBackend();
    expect(opened).toEqual([]);
    await Promise.all([backend.list(), backend.state(ID), backend.list()]);
    expect(opened).toEqual(['/srv/boxlite']);
  });

  it('keeps the opened runtime when adopting fails, so the home lock is never requested twice', async () => {
    const runtime = new FakeRuntime();
    runtime.failNextList = true;
    const { backend, opened, lines } = makeBackend(runtime);
    await backend.state(ID);
    await backend.list();
    expect(opened).toHaveLength(1);
    expect(lines.join('\n')).toContain('adopting running boxes failed');
  });

  it('creates with the mapped options and boots the configured box', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    const box = runtime.boxes.get(ID);
    expect(box?.status).toBe('running');
    expect(box?.options?.ports).toEqual([{ hostIp: '127.0.0.1', hostPort: 40000, guestPort: 4444 }]);
    expect(box?.options?.network?.outbound?.allowNet).toEqual(['192.0.2.1']);
  });

  it('hands the runtime a non-empty allow list with the sentinel for every kind of spec', async () => {
    const network: BackendNetwork = { mode: 'allow', tcp443_hosts: ['api.example.com'] };
    const variants: Partial<BackendSandboxSpec>[] = [
      {},
      { network },
      { network, secrets: [{ env: 'TOKEN', value: 'sk-test', hosts: ['api.example.com'] }] },
    ];
    const { backend, runtime } = makeBackend();
    for (const [index, overrides] of variants.entries()) {
      const name = `acme.00000000-0000-4000-8000-00000000000${String(index)}`;
      await backend.createSandbox({ ...spec(name), ...overrides });
      const outbound = runtime.boxes.get(name)?.options?.network?.outbound;
      expect(outbound?.mode).toBe('enabled');
      expect(outbound?.allowNet?.length ?? 0).toBeGreaterThan(0);
      expect(outbound?.allowNet).toContain('192.0.2.1');
    }
  });

  it('never creates a box for secrets on network none', async () => {
    const { backend, runtime } = makeBackend();
    await expect(
      backend.createSandbox({ ...spec(ID), secrets: [{ env: 'TOKEN', value: 'sk-test', hosts: ['api.example.com'] }] }),
    ).rejects.toThrow('network mode none cannot carry secret bindings');
    expect(runtime.boxes.size).toBe(0);
  });

  it('starts failed and configured boxes from a fresh handle', async () => {
    const runtime = new FakeRuntime();
    runtime.boxes.set(ID, { status: 'failed', generation: 3, options: undefined });
    const { backend } = makeBackend(runtime);
    expect(await backend.state(ID)).toBe('stopped');
    await backend.start(ID);
    expect(runtime.boxes.get(ID)?.status).toBe('running');
  });

  it('resumes after a stop even though the old handle went stale', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    await backend.stop(ID);
    await backend.start(ID);
    expect(runtime.boxes.get(ID)?.status).toBe('running');
  });

  it('adopts boxes already running when the runtime opens', async () => {
    const runtime = new FakeRuntime();
    runtime.boxes.set(ID, { status: 'running', generation: 0, options: undefined });
    runtime.boxes.set('foreign-box', { status: 'running', generation: 0, options: undefined });
    const { backend } = makeBackend(runtime);
    await backend.list();
    expect(runtime.gets).toEqual([ID]);
    // Already adopted: starting a running box needs no further handle.
    await backend.start(ID);
    expect(runtime.gets).toEqual([ID]);
  });

  it('never drops a box in a transitional state from the list', async () => {
    const runtime = new FakeRuntime();
    runtime.boxes.set(ID, { status: 'starting', generation: 0, options: undefined });
    const { backend } = makeBackend(runtime);
    expect(await backend.list()).toEqual([{ name: ID, state: 'running' }]);
  });

  it('kills a box whose graceful stop outlasts the grace period', async () => {
    const { backend, runtime, lines } = makeBackend();
    await backend.createSandbox(spec(ID));
    runtime.hangStop = true;
    const stopping = backend.stop(ID);
    // Stands in for the box's host process dying from the kill.
    setTimeout(() => {
      const box = runtime.boxes.get(ID);
      if (box !== undefined) {
        box.status = 'stopped';
      }
    }, 100);
    await expect(stopping).resolves.toBeUndefined();
    expect(lines.join('\n')).toContain('graceful stop timed out');
  });

  it('sends SIGKILL to a guarded pid only, and never to the gateway itself', async () => {
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      for (const pid of [4242, process.pid]) {
        const { backend, runtime } = makeBackend();
        await backend.createSandbox(spec(ID));
        const box = runtime.boxes.get(ID);
        if (box !== undefined) {
          box.pid = pid;
        }
        runtime.hangStop = true;
        const stopping = backend.stop(ID);
        setTimeout(() => {
          if (box !== undefined) {
            box.status = 'stopped';
          }
        }, 100);
        await stopping;
      }
      expect(kill.mock.calls).toEqual([[4242, 'SIGKILL']]);
    } finally {
      kill.mockRestore();
    }
  });

  it('waits for a starting box to be truly running', async () => {
    const runtime = new FakeRuntime();
    runtime.boxes.set(ID, { status: 'starting', generation: 0, options: undefined });
    const { backend } = makeBackend(runtime);
    let running = false;
    setTimeout(() => {
      const box = runtime.boxes.get(ID);
      if (box !== undefined) {
        box.status = 'running';
        running = true;
      }
    }, 100);
    await backend.start(ID);
    expect(running).toBe(true);
  });

  it('treats a stop that lost a race as done', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    runtime.rejectStop = true;
    await expect(backend.stop(ID)).resolves.toBeUndefined();
  });

  it('treats a remove that lost a race as done', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    runtime.failNextRemove = true;
    await expect(backend.remove(ID)).resolves.toBeUndefined();
  });

  it('wraps SDK failures in fixed texts and keeps the cause', async () => {
    const runtime = new FakeRuntime();
    runtime.boxes.set(ID, { status: 'configured', generation: 0, options: undefined });
    const { backend } = makeBackend(runtime);
    const failure = await backend.createSandbox(spec(ID)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message : '').toBe('creating the box failed');
    expect(failure instanceof Error && failure.cause instanceof Error ? failure.cause.message : '').toContain(ID);
  });

  it('reports build failures with fixed texts and logs only the error class', async () => {
    const { backend, lines } = makeBackend(new FakeRuntime(), ({ args }) =>
      Promise.resolve(args[0] === 'version' ? 0 : 1),
    );
    const failure = backend.buildImage({ image: 'msb-gateway/x', image_uri: 'base', build_script: 'echo SCRIPTMARK' });
    await expect(failure).rejects.toThrow(new Error('base image not found or cannot be pulled'));
    expect(lines.join('\n')).toContain('BuildStepError');
    expect(lines.join('\n')).not.toContain('SCRIPTMARK');
  });

  it('wraps unexpected build errors (fs paths) in a fixed text', async () => {
    // A home below a regular file cannot be created, so the failure is an fs error carrying a path.
    const dir = mkdtempSync(join(tmpdir(), 'boxlite-backend-'));
    const file = join(dir, 'file');
    writeFileSync(file, '');
    const backend = new BoxliteBackend({
      logger: createLogger({ transports: [createCaptureTransport([])] }),
      boxlite_home: join(file, 'home'),
      build_timeout_ms: 60_000,
      build_network: 'none',
      run_command: () => Promise.resolve(0),
      open_runtime: () => Promise.resolve(new FakeRuntime()),
    });
    const failure = backend.buildImage({ image: 'msb-gateway/x', image_uri: 'base', build_script: null });
    await expect(failure).rejects.toMatchObject({ name: 'BuildStepError', message: 'image build failed' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('boots boxes from the stored layout of their image', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    expect(runtime.boxes.get(ID)?.options?.rootfsPath).toBe(
      imageLayoutPath({ boxlite_home: '/srv/boxlite', image: 'img' }),
    );
  });

  it('startDetached resolves for a running box and rejects otherwise', async () => {
    const { backend } = makeBackend();
    await backend.createSandbox(spec(ID));
    await expect(backend.startDetached({ name: ID, command: ['/x'] })).resolves.toBeUndefined();
    await backend.stop(ID);
    await expect(backend.startDetached({ name: ID, command: ['/x'] })).rejects.toThrow('sandbox is not running');
  });

  it('rejects guest operations on a missing or stopped box without starting it', async () => {
    const { backend, runtime } = makeBackend();
    await expect(backend.exec({ name: ID, command: 'true', cwd: null, env: {}, timeout_ms: 100 })).rejects.toThrow(
      'sandbox does not exist',
    );
    await backend.createSandbox(spec(ID));
    await backend.stop(ID);
    await expect(backend.exec({ name: ID, command: 'true', cwd: null, env: {}, timeout_ms: 100 })).rejects.toThrow(
      'sandbox is not running',
    );
    expect(runtime.boxes.get(ID)?.status).toBe('stopped');
  });

  it('keeps guest and path content out of error texts', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    const path = '/home/secret-path-sentinel/file.txt';
    const failure = async (promise: Promise<unknown>): Promise<Error> => {
      const error: unknown = await promise.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      if (!(error instanceof Error)) {
        throw new Error('expected a rejection');
      }
      return error;
    };
    // The SDK itself fails with path and secret in its message.
    runtime.execFailure = new Error(`failed on ${path}: token=SECRET-SENTINEL`);
    const errors = [
      await failure(backend.exec({ name: ID, command: 'true', cwd: null, env: {}, timeout_ms: 100 })),
      await failure(backend.readFile({ name: ID, path, max_bytes: 10 })),
      await failure(backend.writeFile({ name: ID, path, content: Buffer.from('x') })),
    ];
    runtime.execFailure = undefined;
    // Guest stderr names the path and a secret; only fixed texts may come back.
    runtime.guests.set(ID, { files: new Map(), dirs: new Set(), denied: new Set([path]) });
    const denied = await failure(backend.readFile({ name: ID, path, max_bytes: 10 }));
    expect(denied.message).toBe('reading the file failed');
    errors.push(denied);
    const missing = await failure(backend.readFile({ name: ID, path: `${path}.missing`, max_bytes: 10 }));
    expect(missing).toBeInstanceOf(BackendFileError);
    expect(missing).toMatchObject({ kind: 'not_found', message: 'No such file' });
    errors.push(missing);
    for (const error of errors) {
      expect(error.message).not.toContain('sentinel');
      expect(error.message).not.toContain('SENTINEL');
      expect(error.message).not.toContain('/home');
    }
    expect(errors.slice(0, 3).map(error => error.message)).toEqual([
      'running the command in the box failed',
      'running the command in the box failed',
      'running the command in the box failed',
    ]);
    expect(errors.slice(0, 3).every(error => error.cause instanceof Error)).toBe(true);
  });

  it('kills a command that outlasts its timeout and keeps the output so far', async () => {
    const { backend } = makeBackend();
    await backend.createSandbox(spec(ID));
    const result = await backend.exec({
      name: ID,
      command: 'echo before; sleep 100',
      cwd: null,
      env: {},
      timeout_ms: 100,
    });
    expect(result).toEqual({ exit_code: 124, output: 'before\n', timed_out: true });
  });

  it('reaps the whole process tree of a command that timed out, found by its exec marker', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    await backend.exec({ name: ID, command: 'sleep 100', cwd: null, env: {}, timeout_ms: 100 });
    const [first, reaper] = runtime.execs;
    const marker = first?.env['MSB_EXEC_ID'];
    expect(marker).toEqual(expect.any(String));
    expect(reaper?.argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(reaper?.argv[2]).toContain(`MSB_EXEC_ID=${marker ?? ''}`);
    expect(reaper?.argv[2]).toContain('kill -9');
    expect(reaper?.env['MSB_EXEC_ID']).toBeUndefined();
  });

  it('closes stdin of a plain exec so stdin-reading commands see EOF', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    // The mock only starts the process once stdin was closed, as a real `cat` only ends at EOF.
    const result = await backend.exec({ name: ID, command: 'echo done', cwd: null, env: {}, timeout_ms: 2000 });
    expect(result).toMatchObject({ output: 'done\n', timed_out: false });
    expect(runtime.stdinClosed).toBe(1);
  });

  it('bounds a hung exec setup by the deadline', async () => {
    const { backend, runtime } = makeBackend();
    await backend.createSandbox(spec(ID));
    runtime.hangExec = true;
    const result = await backend.exec({ name: ID, command: 'true', cwd: null, env: {}, timeout_ms: 100 });
    expect(result).toMatchObject({ exit_code: 124, timed_out: true });
  });
});
