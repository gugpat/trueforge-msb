import type Database from 'better-sqlite3';
import { z } from 'zod';
import { GatewayError } from '../api/errors';

/** A stored row no longer matches its schema: a server fault, never a client validation error. */
class StoredStateError extends Error {
  override readonly name = 'StoredStateError';
}

function decode<T extends z.ZodType>({ schema, raw }: { schema: T; raw: unknown }): z.output<T> {
  try {
    return schema.parse(raw);
  } catch (error) {
    throw new StoredStateError('Stored row cannot be decoded', { cause: error });
  }
}

function jsonText<T extends z.ZodType>(schema: T) {
  return z.string().transform((text): z.output<T> => schema.parse(JSON.parse(text)));
}

const StringList = z.array(z.string());

export const SandboxRowSchema = z.object({
  id: z.string(),
  tenant: z.string(),
  image: z.string(),
  build_ref: z.string(),
  state: z.enum(['running', 'stopped']),
  entrypoint_json: jsonText(StringList),
  spec_json: jsonText(z.record(z.string(), z.unknown())),
  nats_host_port: z.number().int(),
  idle_timeout_minutes: z.number().int(),
  max_duration_minutes: z.number().int(),
  created_at: z.string(),
  last_activity_at: z.string(),
});
export type SandboxRow = z.output<typeof SandboxRowSchema>;
export type SandboxState = SandboxRow['state'];

export const SecretRowSchema = z.object({
  id: z.string(),
  tenant: z.string(),
  name: z.string(),
  value: z.string(),
  hosts_json: jsonText(StringList),
  created_at: z.string(),
});
export type SecretRow = z.output<typeof SecretRowSchema>;

export const BuildRowSchema = z.object({
  build_ref: z.string(),
  tenant: z.string(),
  image_uri: z.string(),
  build_script: z.string().nullable(),
  status: z.enum(['pending', 'building', 'ready', 'failed']),
  reason: z.string().nullable(),
  image: z.string().nullable(),
  entrypoint_json: jsonText(StringList).nullable(),
  updated_at: z.string(),
});
export type BuildRow = z.output<typeof BuildRowSchema>;

export class StateStore {
  constructor(private readonly db: Database.Database) {}

  /** Synchronous transaction; rolls back when `fn` throws. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  insertSandbox(row: SandboxRow): void {
    this.db
      .prepare(
        `INSERT INTO sandboxes (id, tenant, image, build_ref, state, entrypoint_json, spec_json, nats_host_port,
           idle_timeout_minutes, max_duration_minutes, created_at, last_activity_at)
         VALUES (@id, @tenant, @image, @build_ref, @state, @entrypoint_json, @spec_json, @nats_host_port,
           @idle_timeout_minutes, @max_duration_minutes, @created_at, @last_activity_at)`,
      )
      .run({
        ...row,
        entrypoint_json: JSON.stringify(row.entrypoint_json),
        spec_json: JSON.stringify(row.spec_json),
      });
  }

  getSandbox(id: string): SandboxRow | undefined {
    const raw = this.db.prepare('SELECT * FROM sandboxes WHERE id = ?').get(id);
    return raw === undefined ? undefined : decode({ schema: SandboxRowSchema, raw });
  }

  listSandboxes(): SandboxRow[] {
    return this.db
      .prepare('SELECT * FROM sandboxes ORDER BY created_at, id')
      .all()
      .map(raw => decode({ schema: SandboxRowSchema, raw }));
  }

  updateSandboxState({ id, state }: { id: string; state: SandboxState }): void {
    this.db.prepare('UPDATE sandboxes SET state = ? WHERE id = ?').run(state, id);
  }

  touchSandbox({ id, at }: { id: string; at: string }): void {
    this.db.prepare('UPDATE sandboxes SET last_activity_at = ? WHERE id = ?').run(at, id);
  }

  deleteSandbox(id: string): void {
    this.db.prepare('DELETE FROM sandboxes WHERE id = ?').run(id);
  }

  /** Smallest unused port in the inclusive range. Callers wrap this with the insert in `transaction`. */
  allocateNatsPort(range: { from: number; to: number }): number {
    const used = new Set(
      this.db
        .prepare('SELECT nats_host_port FROM sandboxes WHERE nats_host_port BETWEEN ? AND ?')
        .all(range.from, range.to)
        .map(raw => decode({ schema: z.object({ nats_host_port: z.number() }), raw }).nats_host_port),
    );
    for (let port = range.from; port <= range.to; port += 1) {
      if (!used.has(port)) {
        return port;
      }
    }
    throw new GatewayError('conflict', 'No free NATS port available');
  }

  insertSecret(row: SecretRow): void {
    this.db
      .prepare(
        'INSERT INTO secrets (id, tenant, name, value, hosts_json, created_at) VALUES (@id, @tenant, @name, @value, @hosts_json, @created_at)',
      )
      .run({ ...row, hosts_json: JSON.stringify(row.hosts_json) });
  }

  getSecret(id: string): SecretRow | undefined {
    const raw = this.db.prepare('SELECT * FROM secrets WHERE id = ?').get(id);
    return raw === undefined ? undefined : decode({ schema: SecretRowSchema, raw });
  }

  getSecretByName({ tenant, name }: { tenant: string; name: string }): SecretRow | undefined {
    const raw = this.db.prepare('SELECT * FROM secrets WHERE tenant = ? AND name = ?').get(tenant, name);
    return raw === undefined ? undefined : decode({ schema: SecretRowSchema, raw });
  }

  updateSecret(row: SecretRow): void {
    this.db
      .prepare('UPDATE secrets SET name = @name, value = @value, hosts_json = @hosts_json WHERE id = @id')
      .run({ id: row.id, name: row.name, value: row.value, hosts_json: JSON.stringify(row.hosts_json) });
  }

  deleteSecret(id: string): void {
    this.db.prepare('DELETE FROM secrets WHERE id = ?').run(id);
  }

  upsertBuild(row: BuildRow): void {
    this.db
      .prepare(
        `INSERT INTO builds (build_ref, tenant, image_uri, build_script, status, reason, image, entrypoint_json, updated_at)
         VALUES (@build_ref, @tenant, @image_uri, @build_script, @status, @reason, @image, @entrypoint_json, @updated_at)
         ON CONFLICT(build_ref) DO UPDATE SET tenant = excluded.tenant, image_uri = excluded.image_uri,
           build_script = excluded.build_script, status = excluded.status, reason = excluded.reason,
           image = excluded.image, entrypoint_json = excluded.entrypoint_json, updated_at = excluded.updated_at`,
      )
      .run({
        ...row,
        entrypoint_json: row.entrypoint_json === null ? null : JSON.stringify(row.entrypoint_json),
      });
  }

  getBuild(buildRef: string): BuildRow | undefined {
    const raw = this.db.prepare('SELECT * FROM builds WHERE build_ref = ?').get(buildRef);
    return raw === undefined ? undefined : decode({ schema: BuildRowSchema, raw });
  }

  /** Atomic pending -> building; true only for the single caller that won the claim. */
  claimBuild(buildRef: string): boolean {
    const result = this.db
      .prepare("UPDATE builds SET status = 'building' WHERE build_ref = ? AND status = 'pending'")
      .run(buildRef);
    return result.changes === 1;
  }

  /** Overwrites a failed build with a fresh request; the caller decides when this is allowed. */
  resetBuildToPending(options: {
    build_ref: string;
    image_uri: string;
    build_script: string | null;
    at: string;
  }): void {
    this.db
      .prepare(
        `UPDATE builds SET status = 'pending', reason = NULL, image = NULL, entrypoint_json = NULL,
           image_uri = @image_uri, build_script = @build_script, updated_at = @at WHERE build_ref = @build_ref`,
      )
      .run(options);
  }

  markBuildReady(options: { build_ref: string; image: string; entrypoint: string[]; at: string }): void {
    this.db
      .prepare(
        `UPDATE builds SET status = 'ready', reason = NULL, image = @image, entrypoint_json = @entrypoint_json,
           updated_at = @at WHERE build_ref = @build_ref`,
      )
      .run({
        build_ref: options.build_ref,
        image: options.image,
        entrypoint_json: JSON.stringify(options.entrypoint),
        at: options.at,
      });
  }

  markBuildFailed(options: { build_ref: string; reason: string; at: string }): void {
    this.db
      .prepare("UPDATE builds SET status = 'failed', reason = @reason, updated_at = @at WHERE build_ref = @build_ref")
      .run(options);
  }

  /** Fails every pending or building build; returns how many rows changed. */
  failUnfinishedBuilds(options: { reason: string; at: string }): number {
    return this.db
      .prepare(
        "UPDATE builds SET status = 'failed', reason = @reason, updated_at = @at WHERE status IN ('pending', 'building')",
      )
      .run(options).changes;
  }
}
