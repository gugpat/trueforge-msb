import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardExecLogs, emptyExecLogs, sandboxLogsDir } from '../../src/backend/execLog';

const NAME = 'acme.0f8fad5b-d9cb-469f-a165-70867728950e';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'msb-execlog-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('sandboxLogsDir', () => {
  it('points into the sandbox directory of the microsandbox home', () => {
    expect(sandboxLogsDir({ msb_home: home, name: NAME })).toBe(join(home, 'sandboxes', NAME, 'logs'));
  });

  it.each(['../etc', 'acme', 'acme.x/../../y', ''])('refuses %j, which is no gateway sandbox id', name => {
    expect(() => sandboxLogsDir({ msb_home: home, name })).toThrow('not a gateway sandbox id');
  });
});

describe('discardExecLogs', () => {
  it('removes exec.log and rotated siblings, keeps the other logs', async () => {
    const dir = sandboxLogsDir({ msb_home: home, name: NAME });
    mkdirSync(dir, { recursive: true });
    for (const file of ['exec.log', 'exec.log.1', 'kernel.log', 'runtime.log']) {
      writeFileSync(join(dir, file), 'LOGSENTINEL output\n');
    }
    await discardExecLogs({ msb_home: home, name: NAME });
    expect(readdirSync(dir).sort()).toEqual(['kernel.log', 'runtime.log']);
  });

  it('resolves when the sandbox or its logs directory is gone', async () => {
    await expect(discardExecLogs({ msb_home: home, name: NAME })).resolves.toBeUndefined();
    expect(existsSync(join(home, 'sandboxes'))).toBe(false);
  });
});

describe('emptyExecLogs', () => {
  it('empties exec.log and rotated siblings in place, keeps the other logs untouched', async () => {
    const dir = sandboxLogsDir({ msb_home: home, name: NAME });
    mkdirSync(dir, { recursive: true });
    for (const file of ['exec.log', 'exec.log.1', 'kernel.log']) {
      writeFileSync(join(dir, file), 'LOGSENTINEL output\n');
    }
    await emptyExecLogs({ msb_home: home, name: NAME });
    expect(readdirSync(dir).sort()).toEqual(['exec.log', 'exec.log.1', 'kernel.log']);
    expect(statSync(join(dir, 'exec.log')).size).toBe(0);
    expect(statSync(join(dir, 'exec.log.1')).size).toBe(0);
    expect(statSync(join(dir, 'kernel.log')).size).toBeGreaterThan(0);
  });

  it('resolves when the sandbox or its logs directory is gone', async () => {
    await expect(emptyExecLogs({ msb_home: home, name: NAME })).resolves.toBeUndefined();
  });

  it('refuses a name that is no gateway sandbox id', async () => {
    await expect(emptyExecLogs({ msb_home: home, name: '../x' })).rejects.toThrow('not a gateway sandbox id');
  });
});
