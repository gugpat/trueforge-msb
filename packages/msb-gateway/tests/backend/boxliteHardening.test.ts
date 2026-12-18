import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenBoxliteHome, type HardeningFs } from '../../src/backend/boxliteHardening';

const posix = process.platform !== 'win32';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'boxlite-home-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** In-memory fs keyed by forward-slash paths (node:path joins with backslashes on win32). */
function fakeFs(modes: Record<string, { mode: number; dir: boolean }>): { fs: HardeningFs; chmods: string[] } {
  const chmods: string[] = [];
  const norm = (path: string): string => path.replaceAll('\\', '/');
  const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const stats = (path: string): Promise<{ mode: number; isFile: () => boolean }> => {
    const entry = modes[norm(path)];
    return entry === undefined
      ? Promise.reject(enoent())
      : Promise.resolve({ mode: entry.mode, isFile: () => !entry.dir });
  };
  const fs: HardeningFs = {
    mkdir: path => {
      modes[norm(path)] ??= { mode: 0o755, dir: true };
      return Promise.resolve(undefined);
    },
    stat: stats,
    lstat: stats,
    readdir: path => {
      const dir = norm(path);
      if (modes[dir] === undefined) {
        return Promise.reject(enoent());
      }
      return Promise.resolve(
        Object.keys(modes)
          .filter(entry => entry.startsWith(`${dir}/`) && !entry.slice(dir.length + 1).includes('/'))
          .map(entry => entry.slice(dir.length + 1)),
      );
    },
    chmod: (path, mode) => {
      chmods.push(`${norm(path)} ${mode.toString(8)}`);
      return Promise.resolve();
    },
  };
  return { fs, chmods };
}

describe('hardenBoxliteHome', () => {
  it('makes home and db private and every file in db owner-only (injected fs)', async () => {
    const { fs, chmods } = fakeFs({
      '/h': { mode: 0o755, dir: true },
      '/h/db': { mode: 0o755, dir: true },
      '/h/db/boxlite.db': { mode: 0o644, dir: false },
      '/h/db/boxlite.db-wal': { mode: 0o600, dir: false },
      '/h/db/sub': { mode: 0o755, dir: true },
    });
    await hardenBoxliteHome({ home: '/h', platform: 'linux', fs });
    expect(chmods).toEqual(['/h 700', '/h/db 700', '/h/db/boxlite.db 600']);
  });

  it('creates a missing home and tolerates a missing db directory (injected fs)', async () => {
    const { fs, chmods } = fakeFs({});
    await hardenBoxliteHome({ home: '/new', platform: 'linux', fs });
    expect(chmods).toEqual(['/new 700']);
  });

  it('fails closed with a fixed text when a mode cannot be changed', async () => {
    const { fs } = fakeFs({ '/h': { mode: 0o755, dir: true } });
    const failing: HardeningFs = { ...fs, chmod: () => Promise.reject(new Error('EPERM /h')) };
    await expect(hardenBoxliteHome({ home: '/h', platform: 'linux', fs: failing })).rejects.toThrow(
      'hardening the boxlite home failed',
    );
  });

  it('does nothing on win32', async () => {
    const { fs, chmods } = fakeFs({ '/h': { mode: 0o755, dir: true } });
    await hardenBoxliteHome({ home: '/h', platform: 'win32', fs });
    expect(chmods).toEqual([]);
  });

  (posix ? it : it.skip)('hardens a real directory', async () => {
    mkdirSync(join(home, 'db'), { mode: 0o755 });
    writeFileSync(join(home, 'db', 'boxlite.db'), 'x', { mode: 0o644 });
    await hardenBoxliteHome({ home });
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'db')).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'db', 'boxlite.db')).mode & 0o777).toBe(0o600);
  });
});
