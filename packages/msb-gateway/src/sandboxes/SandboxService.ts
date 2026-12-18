import { randomUUID } from 'node:crypto';
import { GatewayError, type GatewayErrorCode } from '../api/errors';
import type { CreateSandboxRequest, ExecRequest, ExecResponse, Sandbox } from '../api/schemas';
import {
  BackendFileError,
  type BackendNetwork,
  type BackendSandboxSpec,
  type BackendSecretBinding,
  type SandboxBackend,
} from '../backend/SandboxBackend';
import type { GatewayConfig } from '../config';
import type { Logger } from '../logging';
import type { SandboxRow, StateStore } from '../state/StateStore';
import type { ActivityTracker } from './ActivityTracker';
import type { SandboxLocks } from './SandboxLocks';

export interface SandboxServiceDeps {
  config: GatewayConfig;
  backend: SandboxBackend;
  store: StateStore;
  clock: () => Date;
  logger: Logger;
  activity: ActivityTracker;
  locks: SandboxLocks;
}

const NATS_GUEST_PORT = 4444;

/** Shape of every id `create` hands out (`<tenant>.<uuid>`); VMs named otherwise are not the gateway's. */
export const SANDBOX_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}\.[0-9a-f-]{36}$/;

const FILE_ERROR_CODES = {
  not_found: 'file_not_found',
  is_directory: 'is_directory',
  too_large: 'too_large',
} as const satisfies Record<BackendFileError['kind'], GatewayErrorCode>;

export function toSandbox(row: SandboxRow): Sandbox {
  return {
    sandbox_id: row.id,
    tenant: row.tenant,
    state: row.state,
    build_ref: row.build_ref,
    created_at: row.created_at,
    last_activity_at: row.last_activity_at,
  };
}

export class SandboxService {
  constructor(private readonly deps: SandboxServiceDeps) {}

  async create(request: CreateSandboxRequest): Promise<SandboxRow> {
    const { store, backend, config } = this.deps;
    if (
      request.network.block_all &&
      (request.network.allow_domains.length > 0 || Object.keys(request.mounted_secrets).length > 0)
    ) {
      throw new GatewayError(
        'validation',
        'network.block_all cannot be combined with allow_domains or mounted_secrets',
      );
    }
    const build = store.getBuild(request.build_ref);
    if (build?.tenant !== request.tenant) {
      throw new GatewayError('not_found', 'Build not found');
    }
    if (build.status !== 'ready') {
      throw new GatewayError('build_not_ready', `Build is ${build.status}`);
    }
    if (build.image === null || build.entrypoint_json === null) {
      throw new GatewayError('internal', 'Ready build lacks image metadata');
    }
    const { image, entrypoint_json: entrypoint } = build;

    const bindings = Object.entries(request.mounted_secrets).map(([env, name]) => {
      const secret = store.getSecretByName({ tenant: request.tenant, name });
      if (secret === undefined) {
        throw new GatewayError('secret_not_found', `Secret for environment variable ${env} not found`);
      }
      return { env, secret_name: name, value: secret.value, hosts: secret.hosts_json };
    });
    const secrets: BackendSecretBinding[] = bindings.map(({ env, value, hosts }) => ({ env, value, hosts }));
    const network: BackendNetwork = request.network.block_all
      ? { mode: 'none' }
      : {
          mode: 'allow',
          tcp443_hosts: [...new Set([...request.network.allow_domains, ...secrets.flatMap(secret => secret.hosts)])],
        };

    const id = `${request.tenant}.${randomUUID()}`;
    const now = this.deps.clock().toISOString();
    const baseSpec = {
      name: id,
      image,
      cpu: request.resources.cpu,
      memory_mib: Math.round(request.resources.memory_gib * 1024),
      disk_gib: request.resources.disk_gib,
      env: request.environment_variables,
      network,
    };
    // Held from row insert until the entrypoint runs (or compensation ends), so reconciliation never
    // mistakes an in-flight create for a vanished VM.
    return this.deps.locks.withLock(id, async () => {
      const natsPort = store.transaction(() => {
        const port = store.allocateNatsPort(config.nats_port_range);
        store.insertSandbox({
          id,
          tenant: request.tenant,
          image,
          build_ref: request.build_ref,
          state: 'running',
          entrypoint_json: entrypoint,
          // Secret values stay out of the database; only bindings by name are kept.
          spec_json: {
            ...baseSpec,
            secrets: bindings.map(({ env, secret_name, hosts }) => ({ env, secret_name, hosts })),
          },
          nats_host_port: port,
          idle_timeout_minutes: request.idle_timeout_minutes,
          max_duration_minutes: request.max_duration_minutes,
          created_at: now,
          last_activity_at: now,
        });
        return port;
      });

      const spec: BackendSandboxSpec = {
        ...baseSpec,
        secrets,
        nats_publish: { host_ip: '127.0.0.1', host_port: natsPort, guest_port: NATS_GUEST_PORT },
      };
      try {
        await backend.createSandbox(spec);
        await backend.startDetached({ name: id, command: entrypoint });
      } catch (error) {
        try {
          await backend.remove(id);
          store.deleteSandbox(id);
        } catch (removeError) {
          // The row keeps the NATS port reserved while a VM may still hold it; the reaper's reconcile drops the row
          // once the VM is gone and stops a VM that still runs.
          store.updateSandboxState({ id, state: 'stopped' });
          this.deps.logger.warn('sandbox cleanup failed', {
            sandbox_id: id,
            error_name: removeError instanceof Error ? removeError.name : 'unknown',
          });
        }
        throw error;
      }
      return this.require(id);
    });
  }

  get(id: string): SandboxRow {
    return this.require(id);
  }

  // Serialized with the reaper's idle-stop so a resume never races a stop in flight.
  ensureRunning(id: string): Promise<SandboxRow> {
    const { store, clock, locks } = this.deps;
    return locks.withLock(id, async () => {
      const row = this.require(id);
      // A running row may outlive its VM (host reboot, crash) until the next reconcile.
      if (row.state === 'stopped' || (await this.deps.backend.state(id)) === 'stopped') {
        await this.resume(row);
      }
      store.touchSandbox({ id, at: clock().toISOString() });
      return this.require(id);
    });
  }

  async exec({ id, request }: { id: string; request: ExecRequest }): Promise<ExecResponse> {
    return this.tracked(id, async () => {
      await this.ensureRunning(id);
      return this.deps.backend.exec({
        name: id,
        command: request.command,
        cwd: request.cwd,
        env: request.env,
        timeout_ms: request.timeout_seconds * 1000,
      });
    });
  }

  async readFile({ id, path }: { id: string; path: string }): Promise<Buffer> {
    return this.tracked(id, async () => {
      await this.ensureRunning(id);
      try {
        return await this.deps.backend.readFile({ name: id, path, max_bytes: this.deps.config.file_max_bytes });
      } catch (error) {
        if (error instanceof BackendFileError) {
          throw new GatewayError(FILE_ERROR_CODES[error.kind], error.message, { cause: error });
        }
        throw error;
      }
    });
  }

  async writeFile({ id, path, content }: { id: string; path: string; content: Buffer }): Promise<void> {
    await this.tracked(id, async () => {
      await this.ensureRunning(id);
      await this.deps.backend.writeFile({ name: id, path, content });
    });
  }

  // Under the lock so a delete never removes the VM underneath a resume, create or reaper action.
  delete(id: string): Promise<void> {
    return this.deps.locks.withLock(id, async () => {
      this.require(id);
      await this.deps.backend.remove(id);
      this.deps.store.deleteSandbox(id);
    });
  }

  // Marks the sandbox busy so the reaper does not idle-stop it mid-operation; activity is refreshed on completion.
  private async tracked<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const { activity, store, clock } = this.deps;
    activity.begin(id);
    try {
      return await operation();
    } finally {
      try {
        store.touchSandbox({ id, at: clock().toISOString() });
      } finally {
        activity.end(id);
      }
    }
  }

  private async resume(row: SandboxRow): Promise<void> {
    await this.deps.backend.start(row.id);
    await this.deps.backend.startDetached({ name: row.id, command: row.entrypoint_json });
    this.deps.store.updateSandboxState({ id: row.id, state: 'running' });
  }

  private require(id: string): SandboxRow {
    const row = this.deps.store.getSandbox(id);
    if (row === undefined) {
      throw new GatewayError('not_found', 'Sandbox not found');
    }
    return row;
  }
}
