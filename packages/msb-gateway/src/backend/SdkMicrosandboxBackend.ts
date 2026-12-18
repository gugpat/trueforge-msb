import { Image, resolveRuntime, resolveRuntimeVersion, Sandbox, type ExecEvent } from 'microsandbox';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { GatewayConfig } from '../config';
import { errorName, type Logger } from '../logging';
import { SANDBOX_ID_PATTERN } from '../sandboxes/SandboxService';
import { MAX_EXEC_OUTPUT_BYTES, TIMEOUT_EXIT_CODE, truncationNote } from './execLimits';
import { discardExecLogs, emptyExecLogs } from './execLog';
import {
  buildDockerfile,
  buildNetworkHint,
  BuildStepError,
  entrypointFromImageConfig,
  runQuiet,
  writeBuildContext,
  type RunCommand,
} from './imageBuild';
import {
  BackendFileError,
  type BackendSandboxSpec,
  type BackendSandboxState,
  type SandboxBackend,
} from './SandboxBackend';
import {
  nonFileError,
  OWNER_LABEL,
  sdkErrorCode,
  toBackendFileError,
  toBackendState,
  toSdkCreateOptions,
} from './sdkMapping';

type ExecParams = Parameters<SandboxBackend['exec']>[0];
type ExecResult = Awaited<ReturnType<SandboxBackend['exec']>>;

const LIST_PAGE_SIZE = 100;
// Must stay below the gateway's 25 s shutdown budget so an in-flight reaper stop finishes before shutdown.
// Measured on the host: a graceful stop takes about 2 s, but about 12 s when requested within the first
// seconds after boot (supervisord as PID 1 apparently misses the first SIGTERM).
const DEFAULT_STOP_GRACE_MS = 20_000;
const START_TIMEOUT_MS = 60_000;
const START_POLL_MS = 200;

// The installed runtime cannot change while the process runs; read it once per process.
let runtimeVersion: Promise<string> | undefined;

/**
 * Reads a streaming exec to its end, keeping at most `max_bytes` of output (stdout, then stderr). On timeout the process is
 * killed and the output read so far is returned.
 */
export async function collectExecOutput({
  stream,
  timeout_ms,
  max_bytes,
}: {
  stream: { recv(): Promise<ExecEvent | null>; wait(): Promise<{ code: number }>; kill(): Promise<void> };
  timeout_ms: number;
  max_bytes: number;
}): Promise<ExecResult> {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  let exit_code: number | undefined;
  const output = () =>
    Buffer.concat([...stdout, ...stderr]).toString('utf8') + (truncated ? truncationNote(max_bytes) : '');
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, timeout_ms);
  });
  try {
    for (;;) {
      const event = await Promise.race([stream.recv(), deadline]);
      if (event === 'timeout') {
        await stream.kill().catch(() => undefined);
        return { exit_code: TIMEOUT_EXIT_CODE, output: output(), timed_out: true };
      }
      if (event === null) {
        break;
      }
      if (event.kind === 'exited') {
        exit_code = event.code;
      } else if (event.kind === 'stdout' || event.kind === 'stderr') {
        const room = max_bytes - size;
        truncated ||= event.data.byteLength > room;
        if (room > 0) {
          const kept = event.data.subarray(0, room);
          (event.kind === 'stdout' ? stdout : stderr).push(kept);
          size += kept.byteLength;
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return { exit_code: exit_code ?? (await stream.wait()).code, output: output(), timed_out: false };
}

/** microsandbox through its Node SDK (`microsandbox` 0.8.5); image builds go through the docker CLI. */
export class SdkMicrosandboxBackend implements SandboxBackend {
  private readonly logger: Logger;
  private readonly msbHome: string;
  private readonly stopGraceMs: number;
  private readonly buildTimeoutMs: number;
  private readonly buildNetwork: GatewayConfig['build_network'];
  private readonly runCommand: RunCommand;

  // No I/O at import or construction: the entry point imports this module even when it runs the fake.
  // `stop_grace_ms` exists for the host suite, which proves the kill fallback without a 20 s wait.
  constructor({
    logger,
    msb_home,
    stop_grace_ms = DEFAULT_STOP_GRACE_MS,
    build_timeout_ms,
    build_network,
    run_command = runQuiet,
  }: {
    logger: Logger;
    /** microsandbox's `MSB_HOME`, where each sandbox's plaintext exec.log lives. */
    msb_home: string;
    stop_grace_ms?: number;
    build_timeout_ms: number;
    build_network: GatewayConfig['build_network'];
    run_command?: RunCommand;
  }) {
    this.logger = logger;
    this.msbHome = msb_home;
    this.stopGraceMs = stop_grace_ms;
    this.buildTimeoutMs = build_timeout_ms;
    this.buildNetwork = build_network;
    this.runCommand = run_command;
  }

  version(): Promise<string> {
    runtimeVersion ??= Promise.resolve()
      .then(() => resolveRuntimeVersion(resolveRuntime().msbPath))
      .then(version => version ?? 'unknown')
      .catch((error: unknown) => {
        // A transient failure must not stick for the rest of the process.
        runtimeVersion = undefined;
        throw error;
      });
    return runtimeVersion;
  }

  async createSandbox(spec: BackendSandboxSpec): Promise<void> {
    // The spec carries no command: the entrypoint comes from the loaded image and runs as init on every boot.
    const detail = await Image.inspect(spec.image);
    const entrypoint = entrypointFromImageConfig({
      entrypoint: detail.config?.entrypoint ?? null,
      cmd: detail.config?.cmd ?? null,
    });
    const options = toSdkCreateOptions({ spec, entrypoint });
    let builder = Sandbox.builder(options.name)
      .image(options.image)
      .cpus(options.cpus)
      .memory(options.memory_mib)
      .envs(options.env)
      .labels(options.labels)
      .detached(true)
      .init(options.init.cmd, options.init.args)
      .portBind(options.port_bind.bind, options.port_bind.host, options.port_bind.guest);
    if (options.intercept_tls) {
      builder = builder.interceptTls();
    }
    builder = builder.network(network => {
      let configured = network.policy(options.policy).dns(dns => dns.rebindProtection(options.rebind_protection));
      for (const secret of options.secrets) {
        configured = configured.secret(binding =>
          secret.hosts.reduce((current, host) => current.allow(host), binding.env(secret.env).value(secret.value)),
        );
      }
      return configured;
    });
    await builder.create();
    await this.emptyExecLog(options.name);
  }

  // The init process set at create already starts the entrypoint on every boot; starting it here would duplicate it.
  startDetached(): Promise<void> {
    return Promise.resolve();
  }

  async exec({ name, command, cwd, env, timeout_ms }: ExecParams): Promise<ExecResult> {
    try {
      return await this.execInGuest({ name, command, cwd, env, timeout_ms });
    } finally {
      // Also after a timeout or failure: whatever the guest printed so far is already on disk.
      await this.emptyExecLog(name);
    }
  }

  private async execInGuest({ name, command, cwd, env, timeout_ms }: ExecParams): Promise<ExecResult> {
    const sandbox = await this.runningSandbox(name);
    // The deadline is enforced here rather than by the SDK, so a timed-out exec still returns its output.
    const stream = await sandbox.execStreamWith('/bin/sh', options => {
      const configured = options.args(['-c', command]).envs(env);
      return cwd === null ? configured : configured.cwd(cwd);
    });
    return collectExecOutput({ stream, timeout_ms, max_bytes: MAX_EXEC_OUTPUT_BYTES });
  }

  async readFile({ name, path, max_bytes }: { name: string; path: string; max_bytes: number }): Promise<Buffer> {
    const sandbox = await this.runningSandbox(name);
    const fs = sandbox.fs();
    // Kind and size are decided from stat, so no SDK message (or file content) reaches the client.
    const statPath = (target: string) =>
      fs.stat(target).catch((error: unknown) => {
        throw toBackendFileError(error) ?? error;
      });
    let resolved = path;
    let metadata = await statPath(resolved);
    // `stat` does not follow symlinks; resolve in the guest so symlinked files (e.g. /etc/os-release) stay readable.
    if (metadata.kind === 'symlink') {
      const link = await sandbox
        .execWith('readlink', options => options.args(['-f', '--', path]))
        .finally(() => this.emptyExecLog(name));
      const target = link.stdout().trim();
      if (link.code !== 0 || target === '') {
        throw new BackendFileError('not_found', 'No such file');
      }
      resolved = target;
      metadata = await statPath(resolved);
    }
    const kindError = nonFileError(metadata.kind);
    if (kindError !== undefined) {
      throw kindError;
    }
    if (metadata.size > max_bytes) {
      throw new BackendFileError('too_large', `File exceeds ${String(max_bytes)} bytes`);
    }
    const content = await fs.read(resolved).catch((error: unknown) => {
      throw toBackendFileError(error) ?? error;
    });
    // The file may have grown between stat and read.
    if (content.byteLength > max_bytes) {
      throw new BackendFileError('too_large', `File exceeds ${String(max_bytes)} bytes`);
    }
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }

  async writeFile({ name, path, content }: { name: string; path: string; content: Buffer }): Promise<void> {
    const sandbox = await this.runningSandbox(name);
    // fs.write does not create parents. Argument array, so the client-chosen path is never shell-parsed.
    const mkdir = await sandbox
      .execWith('mkdir', options => options.args(['-p', '--', posix.dirname(path)]))
      .finally(() => this.emptyExecLog(name));
    if (mkdir.code !== 0) {
      throw new Error(`creating the parent directory failed (exit ${String(mkdir.code)})`);
    }
    await sandbox.fs().write(path, content);
  }

  async stop(name: string): Promise<void> {
    let sandbox: Sandbox;
    try {
      sandbox = await Sandbox.get(name);
    } catch (error) {
      if (sdkErrorCode(error) === 'sandboxNotFound') {
        return;
      }
      throw error;
    }
    try {
      await sandbox.stopWithTimeout(this.stopGraceMs);
    } catch (error) {
      // An unbounded graceful stop never returns if PID 1 ignores SIGTERM, which would hold the
      // sandbox lock (and the reaper) forever; past the grace period the VM is killed.
      if (sdkErrorCode(error) !== 'stopTimeout') {
        throw error;
      }
      this.logger.warn('graceful stop timed out, killing the sandbox', { sandbox_id: name });
      await sandbox.kill();
    }
    await this.discardExecLog(name);
  }

  async start(name: string): Promise<void> {
    const sandbox = await Sandbox.get(name);
    const { status } = await sandbox.info();
    if (status !== 'running' && status !== 'starting') {
      try {
        // Detached: a VM started implicitly (exec, getRunning) would die with this process.
        await Sandbox.startDetached(name);
      } catch (error) {
        if (sdkErrorCode(error) !== 'sandboxStillRunning') {
          throw error;
        }
      }
    }
    // Guest operations refuse anything but `running`, so resolve only once the VM got there.
    await this.waitUntilRunning(sandbox);
    // A booted VM opens a fresh exec.log for the init's output.
    await this.emptyExecLog(name);
  }

  async remove(name: string): Promise<void> {
    // microsandbox deletes the logs with the sandbox; a VM that refuses removal keeps none either.
    await this.discardExecLog(name);
    try {
      await Sandbox.remove(name);
    } catch (error) {
      const code = sdkErrorCode(error);
      if (code === 'sandboxNotFound') {
        return;
      }
      if (code !== 'sandboxStillRunning') {
        throw error;
      }
      // Removal discards the VM anyway; a graceful stop right after boot exceeds destroy's 10 s budget.
      await (await Sandbox.get(name)).destroy({ force: true });
    }
  }

  async state(name: string): Promise<BackendSandboxState | undefined> {
    let sandbox: Sandbox;
    try {
      sandbox = await Sandbox.get(name);
    } catch (error) {
      if (sdkErrorCode(error) === 'sandboxNotFound') {
        return undefined;
      }
      throw error;
    }
    return toBackendState((await sandbox.info()).status);
  }

  async list(): Promise<{ name: string; state: BackendSandboxState }[]> {
    const result: { name: string; state: BackendSandboxState }[] = [];
    let cursor: string | undefined;
    do {
      const pageCursor = cursor;
      const page = await Sandbox.listWith(list => {
        const configured = list.labels(OWNER_LABEL).limit(LIST_PAGE_SIZE);
        return pageCursor === undefined ? configured : configured.cursor(pageCursor);
      });
      for (const sandbox of page.sandboxes) {
        if (SANDBOX_ID_PATTERN.test(sandbox.name)) {
          const { status } = await sandbox.info();
          result.push({ name: sandbox.name, state: toBackendState(status) });
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return result;
  }

  async buildImage({
    image,
    image_uri,
    build_script,
  }: {
    image: string;
    image_uri: string;
    build_script: string | null;
  }): Promise<{ entrypoint: string[] }> {
    try {
      return await this.buildAndLoad({ image, image_uri, build_script });
    } catch (error) {
      // The reason reaches API clients: only our fixed texts, never docker or SDK output (build script, guest content).
      this.logger.warn('image build step failed', { image, error_name: errorName(error) });
      throw error instanceof BuildStepError ? error : new BuildStepError('image build failed', { cause: error });
    }
  }

  private async buildAndLoad({
    image,
    image_uri,
    build_script,
  }: {
    image: string;
    image_uri: string;
    build_script: string | null;
  }): Promise<{ entrypoint: string[] }> {
    let dockerfile: string;
    try {
      dockerfile = buildDockerfile({ image_uri, build_script });
    } catch (error) {
      throw new BuildStepError('invalid image_uri', { cause: error });
    }
    // One deadline for build and export: builds run one at a time, so a hung step would block every later build.
    const deadline = Date.now() + this.buildTimeoutMs;
    const run = async (args: string[]): Promise<number> => {
      const left = deadline - Date.now();
      const exit = left > 0 ? await this.runCommand({ command: 'docker', args, timeout_ms: left }) : 'timeout';
      if (exit === 'timeout') {
        throw new BuildStepError('image build timed out');
      }
      return exit;
    };
    const dir = await mkdtemp(join(tmpdir(), 'msb-gateway-build-'));
    try {
      const buildArgs = await writeBuildContext({
        context: join(dir, 'context'),
        dockerfile,
        build_script,
        tag: image,
        network: this.buildNetwork,
      });
      const buildExit = await run(buildArgs);
      if (buildExit !== 0) {
        throw new BuildStepError(
          `image build failed (docker build exit ${String(buildExit)})${buildNetworkHint({
            network: this.buildNetwork,
            build_script,
          })}`,
        );
      }
      const archive = join(dir, 'image.tar');
      const saveExit = await run(['save', '--output', archive, image]);
      if (saveExit !== 0) {
        throw new BuildStepError(`image export failed (docker save exit ${String(saveExit)})`);
      }
      await Image.load(archive, { tag: image }).catch((error: unknown) => {
        throw new BuildStepError('image load into microsandbox failed', { cause: error });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const detail = await Image.inspect(image).catch((error: unknown) => {
      throw new BuildStepError('loaded image cannot be inspected', { cause: error });
    });
    try {
      return {
        entrypoint: entrypointFromImageConfig({
          entrypoint: detail.config?.entrypoint ?? null,
          cmd: detail.config?.cmd ?? null,
        }),
      };
    } catch (error) {
      throw new BuildStepError('image has no entrypoint', { cause: error });
    }
  }

  // While the VM runs it keeps exec.log open, so the file is only emptied; deleting waits for stop/remove.
  private emptyExecLog(name: string): Promise<void> {
    return this.scrubExecLog({ name, scrub: emptyExecLogs });
  }

  private discardExecLog(name: string): Promise<void> {
    return this.scrubExecLog({ name, scrub: discardExecLogs });
  }

  // A failure leaves plaintext output on disk but must not fail the guest operation; the warning makes it visible.
  private async scrubExecLog({
    name,
    scrub,
  }: {
    name: string;
    scrub: (target: { msb_home: string; name: string }) => Promise<void>;
  }): Promise<void> {
    try {
      await scrub({ msb_home: this.msbHome, name });
    } catch (error) {
      this.logger.warn('scrubbing exec.log failed', { sandbox_id: name, error_name: errorName(error) });
    }
  }

  private async waitUntilRunning(sandbox: Sandbox): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      const { status } = await sandbox.info();
      if (status === 'running') {
        return;
      }
      if (status !== 'starting' || Date.now() > deadline) {
        throw new Error(`sandbox did not reach running (${status})`);
      }
      await new Promise(resolve => setTimeout(resolve, START_POLL_MS));
    }
  }

  // A stopped VM must not be started implicitly: exec/fs on it would boot it attached to this process.
  private async runningSandbox(name: string): Promise<Sandbox> {
    const sandbox = await Sandbox.get(name);
    const { status } = await sandbox.info();
    if (status !== 'running') {
      throw new Error(`sandbox is not running (${status})`);
    }
    return sandbox;
  }
}
