import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { purgeSecretResidue } from '../../src/backend/boxlitePurge';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'boxlite-home-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('purgeSecretResidue', () => {
  const SECRET = 'sk-residue-7f3a9c2e5b1d4068';

  function dbBytes(): string {
    const dir = join(home, 'db');
    return readdirSync(dir)
      .map(entry => readFileSync(join(dir, entry)).toString('latin1'))
      .join('');
  }

  it('removes a deleted secret from database and WAL bytes and keeps live rows', () => {
    // Built elsewhere and copied while the writer is open: closing the last connection would fold and delete the WAL.
    const scratch = mkdtempSync(join(tmpdir(), 'boxlite-scratch-'));
    try {
      const writer = new DatabaseSync(join(scratch, 'boxlite.db'));
      writer.exec('PRAGMA journal_mode = WAL');
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec('CREATE TABLE secrets (box TEXT, value TEXT)');
      writer.prepare('INSERT INTO secrets VALUES (?, ?)').run('gone', SECRET);
      writer.prepare('INSERT INTO secrets VALUES (?, ?)').run('kept', 'still-needed');
      writer.prepare('DELETE FROM secrets WHERE box = ?').run('gone');
      mkdirSync(join(home, 'db'));
      copyFileSync(join(scratch, 'boxlite.db'), join(home, 'db', 'boxlite.db'));
      copyFileSync(join(scratch, 'boxlite.db-wal'), join(home, 'db', 'boxlite.db-wal'));
      writer.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    // Guards against a vacuous pass: the residue sits in the WAL, as in spike G7b.
    expect(readFileSync(join(home, 'db', 'boxlite.db-wal')).toString('latin1')).toContain(SECRET);

    purgeSecretResidue({ home });

    expect(dbBytes()).not.toContain(SECRET);
    const after = new DatabaseSync(join(home, 'db', 'boxlite.db'));
    expect(after.prepare('SELECT box FROM secrets').all()).toEqual([{ box: 'kept' }]);
    after.close();
  });

  it('refuses a home without a database instead of creating one', () => {
    expect(() => {
      purgeSecretResidue({ home });
    }).toThrow('no boxlite database found in the home');
    expect(readdirSync(home)).toEqual([]);
  });
});
