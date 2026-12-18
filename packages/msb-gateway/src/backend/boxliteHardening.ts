import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound } from './execLog';

/** BoxLite keeps secret values in plaintext in this SQLite store (spike G6). */
export const DB_DIR = 'db';
export const DB_FILE = 'boxlite.db';
export const PRIVATE_DIR = 0o700;
export const PRIVATE_FILE = 0o600;

/** The fs calls hardening needs; `node:fs/promises` satisfies it, tests pass an in-memory one. */
export interface HardeningFs {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  stat(path: string): Promise<{ mode: number }>;
  lstat(path: string): Promise<{ mode: number; isFile(): boolean }>;
  readdir(path: string): Promise<string[]>;
  chmod(path: string, mode: number): Promise<void>;
}

async function ensureMode({ fs, path, mode }: { fs: HardeningFs; path: string; mode: number }): Promise<void> {
  // stat follows a symlinked home on purpose; the entries below are checked with lstat.
  if (((await fs.stat(path)).mode & 0o7777) !== mode) {
    await fs.chmod(path, mode);
  }
}

/**
 * Home and `db/` 0700, every regular file in `db/` (database, WAL, shm) 0600, as measured in spike G7b. Runs before
 * the runtime opens, so a first start creates the home private; files BoxLite creates later are fixed at the next
 * open, the 0700 home shields them meanwhile. No-op on win32, where POSIX modes do not apply.
 */
export async function hardenBoxliteHome({
  home,
  platform = process.platform,
  fs = fsPromises,
}: {
  home: string;
  platform?: NodeJS.Platform;
  fs?: HardeningFs;
}): Promise<void> {
  if (platform === 'win32') {
    return;
  }
  try {
    await fs.mkdir(home, { recursive: true, mode: PRIVATE_DIR });
    await ensureMode({ fs, path: home, mode: PRIVATE_DIR });
    const dbDir = join(home, DB_DIR);
    let entries: string[];
    try {
      entries = await fs.readdir(dbDir);
    } catch (error) {
      if (isNotFound(error)) {
        return;
      }
      throw error;
    }
    await ensureMode({ fs, path: dbDir, mode: PRIVATE_DIR });
    for (const entry of entries) {
      const path = join(dbDir, entry);
      const stats = await fs.lstat(path);
      if (stats.isFile() && (stats.mode & 0o7777) !== PRIVATE_FILE) {
        await fs.chmod(path, PRIVATE_FILE);
      }
    }
  } catch (error) {
    throw new Error('hardening the boxlite home failed', { cause: error });
  }
}
