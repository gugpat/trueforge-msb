import type { Boxlite, JsBoxInfo } from '@boxlite-ai/boxlite';
import sdkPackage from '@boxlite-ai/boxlite/package.json' with { type: 'json' };
import type { GatewayConfig } from '../config';
import { errorName, type Logger } from '../logging';
import { SANDBOX_ID_PATTERN } from '../sandboxes/SandboxService';
import { buildBoxliteImage, imageLayoutPath } from './boxliteBuild';
import { combinedOutput, readGuestFile, runGuest, writeGuestFile, type GuestBox } from './boxliteExec';
import { killablePid, toBackendState, toBoxOptions, type BoxliteBoxOptions } from './boxliteMapping';
import { openSdkRuntime } from './boxliteSdk';
import { BuildStepError, runQuiet, type RunCommand } from './imageBuild';
import type { BackendSandboxSpec, BackendSandboxState, SandboxBackend } from './SandboxBackend';

type ExecParams = Parameters<SandboxBackend['exec']>[0];

type BoxHandle = Pick<Awaited<ReturnType<Boxlite['create']>>, 'start' | 'stop'> & GuestBox;
type BoxInfo = Pick<JsBoxInfo, 'name' | 'state'>;

/** The part of the SDK runtime the adapter uses; the real `JsBoxlite` satisfies it, tests pass an in-memory one. */
export interface BoxliteRuntime {
  create(options: BoxliteBoxOptions, name: string): Promise<BoxHandle>;
  get(name: string): Promise<BoxHandle | null>;
  getInfo(name: string): Promise<BoxInfo | null>;
  listInfo(): Promise<BoxInfo[]>;
  remove(name: string, force: boolean): Promise<void>;
}

// With the kill wait this bounds a box stop at gateway shutdown; boxlite-gateway.service's TimeoutStopSec covers it.
const DEFAULT_STOP_GRACE_MS = 15_000;
const KILL_WAIT_MS = 5_000;
const START_TIMEOUT_MS = 60_000;
const POLL_MS = 200;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * BoxLite through its Node SDK (`@boxlite-ai/boxlite` 0.16.4). Boxes are not detached, so a box lives only as long
 * as its handle in this process: a gateway restart leaves every box `stopped`, and resuming happens through `start`.
 * Calls on one name are not serialized here; the gateway's per-sandbox lock does that.
 */
export class BoxliteBackend implements SandboxBackend {
  private readonly logger: Logger;
  private readonly home: string;
  private readonly stopGraceMs: number;
  private readonly buildTimeoutMs: number;
  private readonly buildNetwork: GatewayConfig['build_network'];
  private readonly runCommand: RunCommand;
  private readonly openRuntime: (home: string) => Promise<BoxliteRuntime>;
  // A handle collected by the GC stops its box, so every live box keeps one here.
  private readonly handles = new Map<string, BoxHandle>();
  private runtimePromise: Promise<BoxliteRuntime> | undefined;

  // No I/O at construction: the entry point builds the adapter before anything is called.
  constructor({
    logger,
    boxlite_home,
    stop_grace_ms = DEFAULT_STOP_GRACE_MS,
    build_timeout_ms,
    build_network,
    run_command = runQuiet,
    open_runtime = openSdkRuntime,
  }: {
    logger: Logger;
    boxlite_home: string;
    stop_grace_ms?: number;
    build_timeout_ms: number;
    build_network: GatewayConfig['build_network'];
    /** Runs docker and tar for builds; tests pass a stand-in. */
    run_command?: RunCommand;
    open_runtime?: (home: string) => Promise<BoxliteRuntime>;
  }) {
    this.logger = logger;
    this.home = boxlite_home;
    this.stopGraceMs = stop_grace_ms;
    this.buildTimeoutMs = build_timeout_ms;
    this.buildNetwork = build_network;
    this.runCommand = run_command;
    this.openRuntime = open_runtime;
  }

  version(): Promise<string> {
    return Promise.resolve(`boxlite ${sdkPackage.version}`);
  }

  async createSandbox(spec: BackendSandboxSpec): Promise<void> {
    // Image ENV, WORKDIR and ENTRYPOINT are left to BoxLite's reading of the layout; the host suite proves they apply.
    const options = toBoxOptions({
      spec,
      rootfs_path: imageLayoutPath({ boxlite_home: this.home, image: spec.image }),
    });
    const runtime = await this.runtime();
    const box = await runtime.create(options, spec.name).catch((error: unknown) => {
      throw new Error('creating the box failed', { cause: error });
    });
    this.handles.set(spec.name, box);
    // `create` leaves the box `configured`; the seam promises a booted VM.
    await box.start().catch((error: unknown) => {
      throw new Error('starting the box failed', { cause: error });
    });
    await this.waitUntilRunning({ runtime, name: spec.name });
  }

  /**
   * The runtime starts the image entrypoint as the box's main command on every boot (spike G2: exactly one supervisord
   * after stop/start), so `command` is ignored; this only confirms the box runs. The host suite proves the claim.
   */
  async startDetached({ name }: { name: string; command: string[] }): Promise<void> {
    await this.runningBox(name);
  }

  async exec({ name, command, cwd, env, timeout_ms }: ExecParams): ReturnType<SandboxBackend['exec']> {
    const box = await this.runningBox(name);
    // Output belongs to the guest: it is returned, never logged.
    const run = await runGuest({ box, argv: ['/bin/sh', '-c', command], env, cwd, timeout_ms });
    return { exit_code: run.exit_code, output: combinedOutput(run), timed_out: run.timed_out };
  }

  async readFile({ name, path, max_bytes }: { name: string; path: string; max_bytes: number }): Promise<Buffer> {
    return readGuestFile({ box: await this.runningBox(name), path, max_bytes });
  }

  async writeFile({ name, path, content }: { name: string; path: string; content: Buffer }): Promise<void> {
    await writeGuestFile({ box: await this.runningBox(name), path, content });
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
      const entrypoint = await buildBoxliteImage({
        image,
        image_uri,
        build_script,
        boxlite_home: this.home,
        timeout_ms: this.buildTimeoutMs,
        network: this.buildNetwork,
        run: this.runCommand,
      });
      return { entrypoint };
    } catch (error) {
      // The reason reaches API clients: only fixed texts, never fs paths, docker output or the script.
      this.logger.warn('image build step failed', { image, error_name: errorName(error) });
      throw error instanceof BuildStepError ? error : new BuildStepError('image build failed', { cause: error });
    }
  }

  async start(name: string): Promise<void> {
    const runtime = await this.runtime();
    const info = await this.info({ runtime, name });
    if (info === null) {
      throw new Error('sandbox does not exist');
    }
    if (info.state.status === 'running' && this.handles.has(name)) {
      return;
    }
    // Handles go stale after a stop; `configured`, `stopped` and `failed` all boot from a fresh one.
    const box = await this.freshHandle({ runtime, name });
    this.handles.set(name, box);
    // A box already on its way up (e.g. `starting`) is only waited for.
    if (toBackendState(info.state) !== 'running') {
      await box.start().catch((error: unknown) => {
        throw new Error('starting the box failed', { cause: error });
      });
    }
    await this.waitUntilRunning({ runtime, name });
  }

  async stop(name: string): Promise<void> {
    const runtime = await this.runtime();
    const info = await this.info({ runtime, name });
    if (info === null || toBackendState(info.state) === 'stopped') {
      this.handles.delete(name);
      return;
    }
    const box = this.handles.get(name) ?? (await this.freshHandle({ runtime, name }));
    let timer: NodeJS.Timeout | undefined;
    const graceOver = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, this.stopGraceMs);
    });
    try {
      const outcome = await Promise.race([
        box.stop().catch(async (error: unknown) => {
          // The box may have gone down concurrently.
          const after = await this.info({ runtime, name });
          if (after !== null && toBackendState(after.state) === 'running') {
            throw new Error('stopping the box failed', { cause: error });
          }
        }),
        graceOver,
      ]);
      // A resolved stop is confirmed too, so a following start never reads a transient state.
      if (
        outcome === 'timeout' ||
        !(await this.waitFor({ runtime, name, state: 'stopped', timeout_ms: KILL_WAIT_MS }))
      ) {
        await this.kill({ runtime, name });
      }
    } finally {
      clearTimeout(timer);
      // The handle is invalid after a stop either way.
      this.handles.delete(name);
    }
  }

  async remove(name: string): Promise<void> {
    const runtime = await this.runtime();
    this.handles.delete(name);
    if ((await this.info({ runtime, name })) === null) {
      return;
    }
    try {
      // Forced: also removes running and crashed boxes.
      await runtime.remove(name, true);
    } catch (error) {
      // A concurrent removal won the race.
      if ((await this.info({ runtime, name })) === null) {
        return;
      }
      throw new Error('removing the box failed', { cause: error });
    }
  }

  async state(name: string): Promise<BackendSandboxState | undefined> {
    const info = await this.info({ runtime: await this.runtime(), name });
    return info === null ? undefined : toBackendState(info.state);
  }

  async list(): Promise<{ name: string; state: BackendSandboxState }[]> {
    return (await this.ownedBoxes(await this.runtime())).map(({ name, info }) => ({
      name,
      state: toBackendState(info.state),
    }));
  }

  /** Re-acquires handles of owned boxes that are already running; also runs once when the runtime opens. */
  async adoptRunning(): Promise<void> {
    await this.adopt(await this.runtime());
  }

  private async adopt(runtime: BoxliteRuntime): Promise<void> {
    for (const { name, info } of await this.ownedBoxes(runtime)) {
      if (toBackendState(info.state) === 'running' && !this.handles.has(name)) {
        this.handles.set(name, await this.freshHandle({ runtime, name }));
      }
    }
  }

  // One runtime per adapter: BoxLite locks its home against a second runtime.
  private runtime(): Promise<BoxliteRuntime> {
    this.runtimePromise ??= this.openRuntime(this.home).then(
      async runtime => {
        // Best effort: an opened runtime holds the home lock and must be kept; start/stop re-acquire missing handles.
        await this.adopt(runtime).catch((error: unknown) => {
          this.logger.warn('adopting running boxes failed', { error_name: errorName(error) });
        });
        return runtime;
      },
      (error: unknown) => {
        // A failed open must not stick for the rest of the process.
        this.runtimePromise = undefined;
        throw new Error('opening the boxlite runtime failed', { cause: error });
      },
    );
    return this.runtimePromise;
  }

  // Ownership is the name shape: BoxLite boxes carry no labels.
  private async ownedBoxes(runtime: BoxliteRuntime): Promise<{ name: string; info: BoxInfo }[]> {
    const infos = await runtime.listInfo().catch((error: unknown) => {
      throw new Error('listing boxes failed', { cause: error });
    });
    return infos.flatMap(info =>
      info.name !== undefined && SANDBOX_ID_PATTERN.test(info.name) ? [{ name: info.name, info }] : [],
    );
  }

  private info({ runtime, name }: { runtime: BoxliteRuntime; name: string }): Promise<BoxInfo | null> {
    return runtime.getInfo(name).catch((error: unknown) => {
      throw new Error('reading the box state failed', { cause: error });
    });
  }

  // A stopped box must not be started implicitly: the SDK's exec would boot it attached to this process.
  private async runningBox(name: string): Promise<BoxHandle> {
    const runtime = await this.runtime();
    const info = await this.info({ runtime, name });
    if (info === null) {
      throw new Error('sandbox does not exist');
    }
    if (info.state.status !== 'running') {
      throw new Error('sandbox is not running');
    }
    let box = this.handles.get(name);
    if (box === undefined) {
      box = await this.freshHandle({ runtime, name });
      this.handles.set(name, box);
    }
    return box;
  }

  private async freshHandle({ runtime, name }: { runtime: BoxliteRuntime; name: string }): Promise<BoxHandle> {
    const box = await runtime.get(name).catch((error: unknown) => {
      throw new Error('opening the box failed', { cause: error });
    });
    if (box === null) {
      throw new Error('sandbox does not exist');
    }
    return box;
  }

  // Guest operations need `running`, so resolve only once the VM got there.
  private async waitUntilRunning({ runtime, name }: { runtime: BoxliteRuntime; name: string }): Promise<void> {
    const reached = await this.waitFor({ runtime, name, state: 'running', timeout_ms: START_TIMEOUT_MS });
    if (!reached) {
      throw new Error('sandbox did not reach running');
    }
  }

  // shortcut: SIGKILL on the box's host process (spike G7: the box then reports stopped); unverified for a hung stop.
  private async kill({ runtime, name }: { runtime: BoxliteRuntime; name: string }): Promise<void> {
    this.logger.warn('graceful stop timed out, killing the sandbox', { sandbox_id: name });
    const info = await this.info({ runtime, name });
    const pid = info === null ? undefined : killablePid({ state: info.state, own_pid: process.pid });
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        // Already gone (ESRCH) is fine; the state check below decides.
        this.logger.warn('killing the sandbox process failed', { sandbox_id: name, error_name: errorName(error) });
      }
    }
    if (!(await this.waitFor({ runtime, name, state: 'stopped', timeout_ms: KILL_WAIT_MS }))) {
      throw new Error('sandbox did not stop');
    }
  }

  /** Polls until the box reports `state` or is gone; false on timeout. */
  private async waitFor({
    runtime,
    name,
    state,
    timeout_ms,
  }: {
    runtime: BoxliteRuntime;
    name: string;
    state: BackendSandboxState;
    timeout_ms: number;
  }): Promise<boolean> {
    const deadline = Date.now() + timeout_ms;
    for (;;) {
      const info = await this.info({ runtime, name });
      if (info === null) {
        return state === 'stopped';
      }
      // Transitional states count as running in list(), but only a real `running` serves guest operations.
      if (state === 'running' ? info.state.status === 'running' : toBackendState(info.state) === 'stopped') {
        return true;
      }
      // A failed boot will not turn into running by waiting.
      if (state === 'running' && info.state.status === 'failed') {
        return false;
      }
      if (Date.now() > deadline) {
        return false;
      }
      await delay(POLL_MS);
    }
  }
}
