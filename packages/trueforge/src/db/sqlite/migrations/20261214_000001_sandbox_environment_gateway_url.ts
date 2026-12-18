import { sql, type Kysely } from 'kysely';

/**
 * Stamps microsandbox environment versions with the tenant's gateway.
 * Mirrors postgres/20261214_000001_sandbox_environment_gateway_url.ts.
 */
export async function up<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await sql`
    UPDATE sandbox_environment_version
    SET manifest = jsonb_set(
      manifest,
      '$.gateway_url',
      (
        SELECT json_extract(p.manifest, '$.gateway_url')
        FROM sandbox_environment e
        JOIN sandbox_provider p ON p.tenant_id = e.tenant_id
        WHERE e.id = sandbox_environment_version.environment_id
          AND json_extract(p.manifest, '$.type') = 'microsandbox'
      )
    )
    WHERE json_extract(manifest, '$.sandbox_provider') = 'microsandbox'
      AND json_extract(manifest, '$.gateway_url') IS NULL
      AND EXISTS (
        SELECT 1
        FROM sandbox_environment e
        JOIN sandbox_provider p ON p.tenant_id = e.tenant_id
        WHERE e.id = sandbox_environment_version.environment_id
          AND json_extract(p.manifest, '$.type') = 'microsandbox'
      )
  `.execute(db);
}

/** Older builds parse the stored manifest strictly and reject the stamp. */
export async function down<TDatabase>(db: Kysely<TDatabase>): Promise<void> {
  await sql`
    UPDATE sandbox_environment_version
    SET manifest = jsonb_remove(manifest, '$.gateway_url')
    WHERE json_extract(manifest, '$.gateway_url') IS NOT NULL
  `.execute(db);
}
