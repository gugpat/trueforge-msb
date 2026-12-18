import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZodError } from 'zod';
import { GatewayError } from '../../src/api/errors';
import { openStateDb } from '../../src/state/db';
import { StateStore, type BuildRow, type SandboxRow, type SecretRow } from '../../src/state/StateStore';

const sandbox: SandboxRow = {
  id: 'acme.s1',
  tenant: 'acme',
  image: 'img',
  build_ref: 'acme.b1',
  state: 'running',
  entrypoint_json: ['/bin/run'],
  spec_json: { cpu: 1 },
  nats_host_port: 40000,
  idle_timeout_minutes: 30,
  max_duration_minutes: 120,
  created_at: '2026-01-01T00:00:00.000Z',
  last_activity_at: '2026-01-01T00:00:00.000Z',
};

const secret: SecretRow = {
  id: 'acme.k1',
  tenant: 'acme',
  name: 'TOKEN',
  value: 'v',
  hosts_json: ['api.example.com'],
  created_at: '2026-01-01T00:00:00.000Z',
};

const build: BuildRow = {
  build_ref: 'acme.b1',
  tenant: 'acme',
  image_uri: 'registry/x:1',
  build_script: null,
  status: 'pending',
  reason: null,
  image: null,
  entrypoint_json: null,
  updated_at: '2026-01-01T00:00:00.000Z',
};

function makeStore(): StateStore {
  return new StateStore(openStateDb(':memory:'));
}

async function conflictOf(fn: () => unknown): Promise<GatewayError> {
  try {
    fn();
  } catch (err) {
    if (err instanceof GatewayError) {
      return err;
    }
    throw err;
  }
  throw new Error('expected GatewayError');
}

describe('StateStore', () => {
  it('round-trips sandboxes and updates state and activity', () => {
    const store = makeStore();
    store.insertSandbox(sandbox);
    expect(store.getSandbox('acme.s1')).toEqual(sandbox);
    expect(store.getSandbox('acme.none')).toBeUndefined();
    store.updateSandboxState({ id: 'acme.s1', state: 'stopped' });
    store.touchSandbox({ id: 'acme.s1', at: '2026-01-02T00:00:00.000Z' });
    expect(store.listSandboxes()).toEqual([
      { ...sandbox, state: 'stopped', last_activity_at: '2026-01-02T00:00:00.000Z' },
    ]);
    store.deleteSandbox('acme.s1');
    expect(store.listSandboxes()).toEqual([]);
  });

  it('round-trips secrets, scopes name lookup by tenant, and updates', () => {
    const store = makeStore();
    store.insertSecret(secret);
    expect(store.getSecret('acme.k1')).toEqual(secret);
    expect(store.getSecretByName({ tenant: 'acme', name: 'TOKEN' })).toEqual(secret);
    expect(store.getSecretByName({ tenant: 'other', name: 'TOKEN' })).toBeUndefined();
    const updated = { ...secret, value: 'v2', hosts_json: ['b.example.com'] };
    store.updateSecret(updated);
    expect(store.getSecret('acme.k1')).toEqual(updated);
    store.deleteSecret('acme.k1');
    expect(store.getSecret('acme.k1')).toBeUndefined();
  });

  it('upserts builds and claims a pending build exactly once', () => {
    const store = makeStore();
    store.upsertBuild(build);
    expect(store.getBuild('acme.b1')).toEqual(build);
    expect(store.claimBuild('acme.b1')).toBe(true);
    expect(store.claimBuild('acme.b1')).toBe(false);
    expect(store.getBuild('acme.b1')?.status).toBe('building');
    store.upsertBuild({
      ...build,
      status: 'ready',
      image: 'img',
      entrypoint_json: ['/bin/run'],
      updated_at: '2026-01-03T00:00:00.000Z',
    });
    expect(store.getBuild('acme.b1')?.status).toBe('ready');
    expect(store.claimBuild('acme.missing')).toBe(false);
  });

  it('allocates the smallest free NATS port and conflicts when full', async () => {
    const store = makeStore();
    const range = { from: 40000, to: 40001 };
    const first = store.allocateNatsPort(range);
    expect(first).toBe(40000);
    store.insertSandbox({ ...sandbox, nats_host_port: first });
    const second = store.allocateNatsPort(range);
    expect(second).toBe(40001);
    store.insertSandbox({ ...sandbox, id: 'acme.s2', nats_host_port: second });
    const err = await conflictOf(() => store.allocateNatsPort(range));
    expect(err.code).toBe('conflict');
  });

  it('runs a transaction and rolls back on throw', () => {
    const store = makeStore();
    expect(() =>
      store.transaction(() => {
        store.insertSandbox(sandbox);
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(store.listSandboxes()).toEqual([]);
    expect(store.transaction(() => 7)).toBe(7);
  });

  it('reopening the same database file keeps its data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msb-state-'));
    try {
      const path = join(dir, 'state.db');
      const first = openStateDb(path);
      new StateStore(first).insertSandbox(sandbox);
      first.close();
      const second = openStateDb(path);
      try {
        expect(new StateStore(second).getSandbox('acme.s1')).toEqual(sandbox);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const posixIt = process.platform === 'win32' ? it.skip : it;
  posixIt('creates the database file with mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msb-state-'));
    try {
      const path = join(dir, 'state.db');
      openStateDb(path).close();
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  posixIt('narrows a pre-existing database file to mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'msb-state-'));
    try {
      const path = join(dir, 'state.db');
      writeFileSync(path, '');
      chmodSync(path, 0o644);
      openStateDb(path).close();
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('corrupted rows', () => {
    function decodeError(fn: () => unknown): unknown {
      try {
        fn();
      } catch (error) {
        return error;
      }
      throw new Error('expected a decode failure');
    }

    it.each([
      ["state = 'bogus'"],
      ['entrypoint_json = \'{"a":1}\''],
      ["spec_json = '[1]'"],
      ["entrypoint_json = 'not json'"],
    ])('reports %s as a non-validation error with the cause attached', assignment => {
      const db = openStateDb(':memory:');
      const store = new StateStore(db);
      store.insertSandbox(sandbox);
      db.prepare(`UPDATE sandboxes SET ${assignment}`).run();
      for (const read of [() => store.getSandbox(sandbox.id), () => store.listSandboxes()]) {
        const error = decodeError(read);
        expect(error).not.toBeInstanceOf(ZodError);
        expect(error).not.toBeInstanceOf(GatewayError);
        expect(error).toHaveProperty('cause');
      }
    });

    it('reports a corrupted secret and build the same way', () => {
      const db = openStateDb(':memory:');
      const store = new StateStore(db);
      store.insertSecret(secret);
      store.upsertBuild(build);
      db.prepare("UPDATE secrets SET hosts_json = '{}'").run();
      db.prepare("UPDATE builds SET status = 'bogus'").run();
      for (const read of [
        () => store.getSecret(secret.id),
        () => store.getSecretByName({ tenant: secret.tenant, name: secret.name }),
        () => store.getBuild(build.build_ref),
      ]) {
        const error = decodeError(read);
        expect(error).not.toBeInstanceOf(ZodError);
        expect(error).toHaveProperty('cause');
      }
    });
  });
});
