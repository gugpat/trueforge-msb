import { sql, type Kysely } from 'kysely';

/** SQLite mirror of postgres/migrations/20261215_000001_sandbox_provider_last_switch.ts. */
export async function up<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await db.transaction().execute(async trx => {
    await sql`ALTER TABLE sandbox_provider ADD COLUMN last_switch BLOB`.execute(trx);
  });
}

export async function down<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await db.transaction().execute(async trx => {
    await sql`ALTER TABLE sandbox_provider DROP COLUMN last_switch`.execute(trx);
  });
}
