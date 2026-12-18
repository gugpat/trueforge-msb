import { GatewayError } from '../api/errors';
import type { Build, BuildRequest } from '../api/schemas';
import type { SandboxBackend } from '../backend/SandboxBackend';
import type { Logger } from '../logging';
import type { BuildRow, StateStore } from '../state/StateStore';

export interface BuildServiceDeps {
  backend: SandboxBackend;
  store: StateStore;
  logger: Logger;
  clock: () => Date;
}

const REASON_MAX_CHARS = 2000;
const RESTART_REASON = 'Gateway restarted during build';

function toBuild(row: BuildRow): Build {
  return { build_ref: row.build_ref, status: row.status, reason: row.reason };
}

export class BuildService {
  private readonly queue: string[] = [];
  private running = false;
  private stopped = false;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: BuildServiceDeps) {}

  /** Queues a build unless one for this build_ref already exists in a non-failed state. */
  request({ build_ref, request }: { build_ref: string; request: BuildRequest }): Build {
    const { store, clock } = this.deps;
    const { row, enqueue } = store.transaction(() => {
      const at = clock().toISOString();
      const existing = store.getBuild(build_ref);
      if (existing !== undefined && existing.tenant !== request.tenant) {
        throw new GatewayError('not_found', 'Build not found');
      }
      if (existing === undefined) {
        store.upsertBuild({
          build_ref,
          tenant: request.tenant,
          image_uri: request.image_uri,
          build_script: request.build_script,
          status: 'pending',
          reason: null,
          image: null,
          entrypoint_json: null,
          updated_at: at,
        });
      } else if (existing.status === 'failed') {
        store.resetBuildToPending({
          build_ref,
          image_uri: request.image_uri,
          build_script: request.build_script,
          at,
        });
      }
      const current = store.getBuild(build_ref);
      if (current === undefined) {
        throw new GatewayError('internal', 'Build row vanished during request');
      }
      return { row: current, enqueue: current.status === 'pending' };
    });
    const build = toBuild(row);
    if (enqueue) {
      this.queue.push(build_ref);
      this.start();
    }
    return build;
  }

  get(buildRef: string): Build {
    const row = this.deps.store.getBuild(buildRef);
    if (row === undefined) {
      throw new GatewayError('not_found', 'Build not found');
    }
    return toBuild(row);
  }

  /** Resolves once the queue is empty and no job runs. */
  drain(): Promise<void> {
    if (!this.running && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  /**
   * Stops starting jobs and resolves once the running one has finished. Queued builds stay
   * `pending` and are failed by failInterruptedBuilds at the next boot.
   */
  stop(): Promise<void> {
    this.stopped = true;
    this.queue.length = 0;
    return this.drain();
  }

  /** The in-memory queue is lost on restart, so pending rows would never run either. */
  failInterruptedBuilds(): number {
    return this.deps.store.failUnfinishedBuilds({
      reason: RESTART_REASON,
      at: this.deps.clock().toISOString(),
    });
  }

  private start(): void {
    if (this.running || this.stopped) {
      return;
    }
    this.running = true;
    void this.runLoop();
  }

  private async runLoop(): Promise<void> {
    // Yield first so the POST response reports the freshly queued `pending` state.
    await Promise.resolve();
    try {
      for (let ref = this.queue.shift(); ref !== undefined; ref = this.queue.shift()) {
        await this.runJob(ref);
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private async runJob(buildRef: string): Promise<void> {
    const { store, backend, logger, clock } = this.deps;
    try {
      // A duplicate enqueue of the same ref loses the claim and is skipped.
      if (!store.claimBuild(buildRef)) {
        return;
      }
      const row = store.getBuild(buildRef);
      if (row === undefined) {
        return;
      }
      const image = `msb-gateway/${buildRef}`;
      try {
        const { entrypoint } = await backend.buildImage({
          image,
          image_uri: row.image_uri,
          build_script: row.build_script,
        });
        store.markBuildReady({ build_ref: buildRef, image, entrypoint, at: clock().toISOString() });
      } catch (error) {
        // Reason and script stay out of logs; only the error class is recorded.
        logger.warn('build failed', {
          build_ref: buildRef,
          error_name: error instanceof Error ? error.name : 'unknown',
        });
        const message = error instanceof Error ? error.message : String(error);
        store.markBuildFailed({
          build_ref: buildRef,
          reason: message.slice(0, REASON_MAX_CHARS),
          at: clock().toISOString(),
        });
      }
    } catch (error) {
      logger.error('build bookkeeping failed', {
        build_ref: buildRef,
        error_name: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}
