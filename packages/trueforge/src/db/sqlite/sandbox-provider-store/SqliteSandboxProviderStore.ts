import type { ExpressionBuilder, Kysely, Transaction } from 'kysely';
import type { StoredSandboxProviderLastSwitch, StoredSandboxProviderManifest } from '../../../schemas/sandboxProvider';
import {
  type ISandboxProviderStore,
  type SandboxProviderRecord,
  type UpsertSandboxProviderInput,
} from '../../sandboxProviderStore';
import { jsonbBind, jsonText, nowIso } from '../sqlExpressions';
import type { Database } from '../types';

/** Column list projecting the JSONB manifest as parsed JSON (see JSON_RESULT_COLUMNS). */
function recordColumns(eb: ExpressionBuilder<Database, 'sandbox_provider'>) {
  return [
    'tenant_id' as const,
    jsonText<StoredSandboxProviderManifest>(eb.ref('manifest')).as('manifest'),
    jsonText<StoredSandboxProviderLastSwitch | null>(eb.ref('last_switch')).as('last_switch'),
    'created_at' as const,
    'updated_at' as const,
  ];
}

function toRecord({
  last_switch,
  ...row
}: {
  tenant_id: string;
  manifest: StoredSandboxProviderManifest;
  last_switch: StoredSandboxProviderLastSwitch | null;
  created_at: string;
  updated_at: string;
}): SandboxProviderRecord {
  return last_switch === null ? row : { ...row, last_switch };
}

export class SqliteSandboxProviderStore implements ISandboxProviderStore<Transaction<Database>> {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  async getSandboxProvider(
    tenantId: string,
    transaction?: Transaction<Database>,
  ): Promise<SandboxProviderRecord | undefined> {
    const db = transaction ?? this.#db;
    const row = await db
      .selectFrom('sandbox_provider')
      .select(recordColumns)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    return row === undefined ? undefined : toRecord(row);
  }

  /**
   * SQLite has no row-level FOR UPDATE; the required write transaction (BEGIN IMMEDIATE)
   * serializes concurrent writers so RMW of secrets stays consistent.
   */
  async getSandboxProviderForUpdate(
    tenantId: string,
    transaction: Transaction<Database>,
  ): Promise<SandboxProviderRecord | undefined> {
    const row = await transaction
      .selectFrom('sandbox_provider')
      .select(recordColumns)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    return row === undefined ? undefined : toRecord(row);
  }

  async upsertSandboxProvider(
    input: UpsertSandboxProviderInput,
    transaction?: Transaction<Database>,
  ): Promise<SandboxProviderRecord> {
    const db = transaction ?? this.#db;
    const timestamp = nowIso();
    const row = await db
      .insertInto('sandbox_provider')
      .values({
        tenant_id: input.tenant_id,
        manifest: jsonbBind(input.manifest),
        created_at: timestamp,
        updated_at: timestamp,
      })
      .onConflict(oc =>
        oc.columns(['tenant_id']).doUpdateSet({
          manifest: jsonbBind(input.manifest),
          updated_at: timestamp,
        }),
      )
      .returning(recordColumns)
      .executeTakeFirstOrThrow();
    return toRecord(row);
  }

  async setLastSwitch(
    input: { tenant_id: string; last_switch: StoredSandboxProviderLastSwitch },
    transaction?: Transaction<Database>,
  ): Promise<void> {
    const db = transaction ?? this.#db;
    await db
      .updateTable('sandbox_provider')
      .set({ last_switch: jsonbBind(input.last_switch) })
      .where('tenant_id', '=', input.tenant_id)
      .execute();
  }
}
