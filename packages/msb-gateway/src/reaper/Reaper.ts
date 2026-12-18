import type { BackendSandboxState, SandboxBackend } from '../backend/SandboxBackend';
import type { Logger } from '../logging';
import type { ActivityTracker } from '../sandboxes/ActivityTracker';
import type { SandboxLocks } from '../sandboxes/SandboxLocks';
import { SANDBOX_ID_PATTERN } from '../sandboxes/SandboxService';
import type { StateStore } from '../state/StateStore';

export interface ReaperDeps {
  store: StateStore;
  backend: SandboxBackend;
  logger: Logger;
  clock: () => Date;
  activity: ActivityTracker;
  locks: SandboxLocks;
}

export interface ReaperReport {
  stopped: string[];
  removed: string[];
  orphans_removed: string[];
  /** Rows aligned with the backend: deleted (VM gone), marked stopped, or whose VM was stopped. */
  reconciled: string[];
}

type VmStates = ReadonlyMap<string, BackendSandboxState>;

const MINUTE_MS = 60_000;

export class Reaper {
  private inflight: Promise<ReaperReport> | undefined;

  constructor(private readonly deps: ReaperDeps) {}

  /** Overlapping calls share the tick in progress. */
  tick(): Promise<ReaperReport> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async run(): Promise<ReaperReport> {
    const report: ReaperReport = { stopped: [], removed: [], orphans_removed: [], reconciled: [] };
    report.reconciled = await this.reconcile();
    const now = this.deps.clock().getTime();
    for (const row of this.deps.store.listSandboxes()) {
      await this.reapRow({ id: row.id, now, report });
    }
    // Listed after the rows are handled so VMs removed above are not seen again.
    await this.reapOrphans(report);
    return report;
  }

  /**
   * Aligns rows with the VM states the backend reports: VM gone -> row deleted (clients get 404 and
   * recreate), row running but VM stopped -> row stopped, row stopped but VM running -> VM stopped.
   * Skipped entirely when list() fails. Returns the reconciled ids.
   */
  async reconcile(): Promise<string[]> {
    let snapshot: VmStates;
    try {
      snapshot = await this.listGatewayVms();
    } catch (error) {
      this.logFailure({ sandbox_id: null, error });
      return [];
    }
    const reconciled: string[] = [];
    for (const { id } of this.deps.store.listSandboxes()) {
      try {
        if (await this.deps.locks.withLock(id, () => this.reconcileRow({ id, snapshot }))) {
          reconciled.push(id);
        }
      } catch (error) {
        this.logFailure({ sandbox_id: id, error });
      }
    }
    return reconciled;
  }

  // Runs under the row's lock. The snapshot predates the lock (a create or resume may have finished
  // since), so a mismatch is only acted on after a fresh query of that one VM confirms it.
  private async reconcileRow({ id, snapshot }: { id: string; snapshot: VmStates }): Promise<boolean> {
    const { store, backend } = this.deps;
    const row = store.getSandbox(id);
    if (row === undefined || snapshot.get(id) === row.state) {
      return false;
    }
    const vm = await backend.state(id);
    if (vm === undefined) {
      store.deleteSandbox(id);
      return true;
    }
    if (vm === row.state) {
      return false;
    }
    if (vm === 'stopped') {
      store.updateSandboxState({ id, state: 'stopped' });
    } else {
      await backend.stop(id);
    }
    return true;
  }

  // Only names shaped like gateway sandbox ids; other VMs on the host are never touched.
  private async listGatewayVms(): Promise<VmStates> {
    const vms = await this.deps.backend.list();
    return new Map(vms.filter(vm => SANDBOX_ID_PATTERN.test(vm.name)).map(vm => [vm.name, vm.state]));
  }

  private async reapRow({ id, now, report }: { id: string; now: number; report: ReaperReport }): Promise<void> {
    const { store, backend, activity, locks } = this.deps;
    try {
      await locks.withLock(id, async () => {
        // The tick-start snapshot may be stale: re-read under the lock.
        const row = store.getSandbox(id);
        if (row === undefined) {
          return;
        }
        // Hard limit first; it applies even to a sandbox with work in progress.
        if (isDue({ since: row.created_at, limit_minutes: row.max_duration_minutes, now })) {
          await backend.remove(id);
          store.deleteSandbox(id);
          report.removed.push(id);
          return;
        }
        // A request calls begin before ensureRunning, so it is either seen busy here or waits for this lock.
        if (
          row.state === 'running' &&
          !activity.isBusy(id) &&
          isDue({ since: row.last_activity_at, limit_minutes: row.idle_timeout_minutes, now })
        ) {
          await backend.stop(id);
          store.updateSandboxState({ id, state: 'stopped' });
          report.stopped.push(id);
        }
      });
    } catch (error) {
      this.logFailure({ sandbox_id: id, error });
    }
  }

  private async reapOrphans(report: ReaperReport): Promise<void> {
    const { store, backend } = this.deps;
    let names: string[];
    try {
      names = [...(await this.listGatewayVms()).keys()];
    } catch (error) {
      this.logFailure({ sandbox_id: null, error });
      return;
    }
    for (const name of names) {
      // Re-check per name: a sandbox being created has its row before its VM.
      if (store.getSandbox(name) !== undefined) {
        continue;
      }
      try {
        await backend.remove(name);
        report.orphans_removed.push(name);
      } catch (error) {
        this.logFailure({ sandbox_id: name, error });
      }
    }
  }

  // Name only: error messages may carry guest output.
  private logFailure({ sandbox_id, error }: { sandbox_id: string | null; error: unknown }): void {
    this.deps.logger.warn('reaper action failed', {
      sandbox_id,
      error_name: error instanceof Error ? error.name : 'unknown',
    });
  }
}

function isDue({ since, limit_minutes, now }: { since: string; limit_minutes: number; now: number }): boolean {
  return limit_minutes > 0 && now - Date.parse(since) >= limit_minutes * MINUTE_MS;
}
