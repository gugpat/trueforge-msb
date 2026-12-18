import Database from 'better-sqlite3';
import { chmodSync, closeSync, openSync } from 'node:fs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sandboxes (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  image TEXT NOT NULL,
  build_ref TEXT NOT NULL,
  state TEXT NOT NULL,
  entrypoint_json TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  nats_host_port INTEGER NOT NULL UNIQUE,
  idle_timeout_minutes INTEGER NOT NULL,
  max_duration_minutes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  hosts_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant, name)
);
CREATE TABLE IF NOT EXISTS builds (
  build_ref TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  image_uri TEXT NOT NULL,
  build_script TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  image TEXT,
  entrypoint_json TEXT,
  updated_at TEXT NOT NULL
);
`;

/** Opens (creating if needed) the state database; the file holds secret values, hence mode 0600. */
export function openStateDb(path: string): Database.Database {
  if (path !== ':memory:') {
    closeSync(openSync(path, 'a', 0o600));
    // The open mode only applies to a new file; narrow a pre-existing one as well.
    chmodSync(path, 0o600);
  }
  const db = new Database(path);
  db.exec(SCHEMA);
  return db;
}
