import { sql, type Kysely } from 'kysely';

/**
 * Stamps microsandbox environment versions with the gateway their build and secrets live on, so a
 * re-save after a partially failed gateway move finds the versions still built on the old one.
 * Existing versions are assumed to be built on the tenant's current gateway.
 */
export async function up<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    UPDATE sandbox_environment_version v
    SET manifest = jsonb_set(v.manifest, '{gateway_url}', p.manifest->'gateway_url')
    FROM sandbox_environment e
    JOIN sandbox_provider p ON p.tenant_id = e.tenant_id
    WHERE v.environment_id = e.id
      AND v.manifest->>'sandbox_provider' = 'microsandbox'
      AND NOT (v.manifest ? 'gateway_url')
      AND p.manifest->>'type' = 'microsandbox'
  `.execute(db);
}

/** Older builds parse the stored manifest strictly and reject the stamp. */
export async function down<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
  await sql`
    UPDATE sandbox_environment_version
    SET manifest = manifest - 'gateway_url'
    WHERE manifest ? 'gateway_url'
  `.execute(db);
}
