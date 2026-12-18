import { readdir, truncate, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { SANDBOX_ID_PATTERN } from '../sandboxes/SandboxService';

// microsandbox 0.8.5 keeps the stdout of every exec in `exec.log` (plaintext) and has no switch to turn it off.
const EXEC_LOG_PREFIX = 'exec.log';

export function sandboxLogsDir({ msb_home, name }: { msb_home: string; name: string }): string {
  // The name ends up in a path that gets deleted from; only gateway ids qualify.
  if (!SANDBOX_ID_PATTERN.test(name)) {
    throw new Error('not a gateway sandbox id');
  }
  return join(msb_home, 'sandboxes', name, 'logs');
}

// No `instanceof Error`: fs errors may come from another realm (jest's module sandbox).
export function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function execLogPaths({ msb_home, name }: { msb_home: string; name: string }): Promise<string[]> {
  const dir = sandboxLogsDir({ msb_home, name });
  try {
    return (await readdir(dir)).filter(entry => entry.startsWith(EXEC_LOG_PREFIX)).map(entry => join(dir, entry));
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Empties the exec.log files of a running sandbox. The VM keeps the file open and never re-creates its path, so it
 * must stay in place: an unlinked file would collect all later output out of reach of the next call.
 */
export async function emptyExecLogs({ msb_home, name }: { msb_home: string; name: string }): Promise<void> {
  for (const path of await execLogPaths({ msb_home, name })) {
    await truncate(path).catch((error: unknown) => {
      if (!isNotFound(error)) {
        throw error;
      }
    });
  }
}

/** Empties and deletes the exec.log files once no VM process holds them (after stop, before remove). */
export async function discardExecLogs({ msb_home, name }: { msb_home: string; name: string }): Promise<void> {
  for (const path of await execLogPaths({ msb_home, name })) {
    try {
      await truncate(path);
      await unlink(path);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
  }
}
