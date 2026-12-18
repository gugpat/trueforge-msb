import { posix } from 'node:path';
import { SANDBOX_ID_PATTERN } from '../sandboxes/SandboxService';
import {
  BackendFileError,
  type BackendSandboxSpec,
  type BackendSandboxState,
  type SandboxBackend,
} from './SandboxBackend';

type ExecParams = Parameters<SandboxBackend['exec']>[0];
type ExecResult = Awaited<ReturnType<SandboxBackend['exec']>>;

export interface FakeSandbox {
  spec: BackendSandboxSpec;
  state: BackendSandboxState;
  files: Map<string, Buffer>;
  /** Paths that readFile reports as directories. */
  directories: Set<string>;
  started_commands: string[][];
}

/** In-memory backend for tests; exposes its state for assertions. */
export class FakeSandboxBackend implements SandboxBackend {
  readonly sandboxes = new Map<string, FakeSandbox>();
  readonly builds: string[] = [];
  execHandler: (params: ExecParams) => ExecResult | Promise<ExecResult> = params => ({
    exit_code: 0,
    output: params.command,
    timed_out: false,
  });
  private nextBuildFailure: string | null = null;

  failNextBuild(reason: string): void {
    this.nextBuildFailure = reason;
  }

  version(): Promise<string> {
    return Promise.resolve('fake');
  }

  createSandbox(spec: BackendSandboxSpec): Promise<void> {
    if (this.sandboxes.has(spec.name)) {
      return Promise.reject(new Error(`sandbox exists: ${spec.name}`));
    }
    this.sandboxes.set(spec.name, {
      spec,
      state: 'running',
      files: new Map(),
      directories: new Set(),
      started_commands: [],
    });
    return Promise.resolve();
  }

  startDetached({ name, command }: { name: string; command: string[] }): Promise<void> {
    return this.withRunningSandbox(name, sandbox => {
      sandbox.started_commands.push(command);
    });
  }

  exec(params: ExecParams): Promise<ExecResult> {
    return this.withRunningSandbox(params.name, () => this.execHandler(params));
  }

  readFile({ name, path, max_bytes }: { name: string; path: string; max_bytes: number }): Promise<Buffer> {
    return this.withRunningSandbox(name, sandbox => {
      if (sandbox.directories.has(path)) {
        throw new BackendFileError('is_directory', 'Path is a directory');
      }
      const content = sandbox.files.get(path);
      if (content === undefined) {
        throw new BackendFileError('not_found', 'No such file');
      }
      if (content.length > max_bytes) {
        throw new BackendFileError('too_large', `File exceeds ${String(max_bytes)} bytes`);
      }
      return content;
    });
  }

  writeFile({ name, path, content }: { name: string; path: string; content: Buffer }): Promise<void> {
    return this.withRunningSandbox(name, sandbox => {
      sandbox.files.set(path, content);
      // Like the real adapters, a write creates the parent directories.
      for (let dir = posix.dirname(path); dir !== '/' && dir !== '.'; dir = posix.dirname(dir)) {
        sandbox.directories.add(dir);
      }
    });
  }

  stop(name: string): Promise<void> {
    const sandbox = this.sandboxes.get(name);
    if (sandbox !== undefined) {
      sandbox.state = 'stopped';
    }
    return Promise.resolve();
  }

  start(name: string): Promise<void> {
    return this.withSandbox(name, sandbox => {
      sandbox.state = 'running';
    });
  }

  remove(name: string): Promise<void> {
    this.sandboxes.delete(name);
    return Promise.resolve();
  }

  state(name: string): Promise<BackendSandboxState | undefined> {
    return Promise.resolve(this.sandboxes.get(name)?.state);
  }

  list(): Promise<{ name: string; state: BackendSandboxState }[]> {
    // Like a real adapter, only gateway-shaped names count as owned.
    return Promise.resolve(
      [...this.sandboxes]
        .filter(([name]) => SANDBOX_ID_PATTERN.test(name))
        .map(([name, sandbox]) => ({ name, state: sandbox.state })),
    );
  }

  buildImage({ image }: { image: string; image_uri: string; build_script: string | null }): Promise<{
    entrypoint: string[];
  }> {
    if (this.nextBuildFailure !== null) {
      const reason = this.nextBuildFailure;
      this.nextBuildFailure = null;
      return Promise.reject(new Error(reason));
    }
    this.builds.push(image);
    return Promise.resolve({ entrypoint: ['/usr/bin/supervisord', '-n'] });
  }

  // A stopped VM cannot serve guest operations; catches callers that skip ensureRunning.
  private withRunningSandbox<T>(name: string, fn: (sandbox: FakeSandbox) => T | Promise<T>): Promise<T> {
    return this.withSandbox(name, sandbox => {
      if (sandbox.state !== 'running') {
        throw new Error(`sandbox is stopped: ${name}`);
      }
      return fn(sandbox);
    });
  }

  // Rejects (rather than throws) so every method keeps the async contract.
  private withSandbox<T>(name: string, fn: (sandbox: FakeSandbox) => T | Promise<T>): Promise<T> {
    const sandbox = this.sandboxes.get(name);
    if (sandbox === undefined) {
      return Promise.reject(new Error(`no such sandbox: ${name}`));
    }
    return Promise.resolve().then(() => fn(sandbox));
  }
}
