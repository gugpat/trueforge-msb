import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_DIR, DB_FILE } from './boxliteHardening';

/**
 * Removes secret values of removed boxes from the BoxLite database and its WAL (spike G7b). Precondition: no
 * runtime uses `home`, neither in this process nor in another; this function cannot prove that, it only refuses when
 * SQLite reports the WAL busy. Secrets of boxes that still exist stay, because a resume needs them.
 */
export function purgeSecretResidue({ home }: { home: string }): void {
  const path = join(home, DB_DIR, DB_FILE);
  // SQLite would create an empty database and report a purge that never happened.
  if (!existsSync(path)) {
    throw new Error('no boxlite database found in the home');
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { timeout: 0 });
  } catch (error) {
    throw new Error('opening the boxlite database failed', { cause: error });
  }
  try {
    checkpoint(db);
    db.exec('PRAGMA secure_delete = ON');
    db.exec('VACUUM');
    // In WAL mode VACUUM writes through the WAL; fold it back in and truncate it.
    checkpoint(db);
  } finally {
    db.close();
  }
}

function checkpoint(db: DatabaseSync): void {
  const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  if (result?.['busy'] !== 0) {
    throw new Error('the boxlite database is in use; stop the runtime first');
  }
}
