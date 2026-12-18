import { sql, type Kysely } from 'kysely';

/** Keeps the outcome of the latest provider switch so settings can show which environments failed. */
export async function up<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`ALTER TABLE sandbox_provider ADD COLUMN last_switch jsonb`.execute(db);
}

export async function down<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`ALTER TABLE sandbox_provider DROP COLUMN last_switch`.execute(db);
}
