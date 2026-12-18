import { randomUUID } from 'node:crypto';
import { Reaper } from '../../src/reaper/Reaper';
import { SandboxService } from '../../src/sandboxes/SandboxService';
import { makeDeps } from '../helpers';

const MINUTE = 60_000;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');

// Gateway-shaped ids (`<tenant>.<uuid>`), deterministic and ordered like their labels (max 6 chars);
// the reaper ignores VM names of any other shape.
function sid(label: string): string {
  return `acme.00000000-0000-4000-8000-${Buffer.from(label).toString('hex').padStart(12, '0')}`;
}

function setup() {
  const clock = { now: T0 };
  const h = makeDeps({ clock: () => new Date(clock.now) });
  const reaper = new Reaper(h.deps);
  const seed = async ({
    id,
    idle = 30,
    max = 240,
    state = 'running',
    createdAt = T0,
    lastActivityAt = T0,
  }: {
    id: string;
    idle?: number;
    max?: number;
    state?: 'running' | 'stopped';
    createdAt?: number;
    lastActivityAt?: number;
  }) => {
    h.store.insertSandbox({
      id,
      tenant: 'acme',
      image: 'msb/acme.env1',
      build_ref: 'acme.env1',
      state,
      entrypoint_json: ['/bin/true'],
      spec_json: {},
      nats_host_port: 40000 + h.store.listSandboxes().length,
      idle_timeout_minutes: idle,
      max_duration_minutes: max,
      created_at: new Date(createdAt).toISOString(),
      last_activity_at: new Date(lastActivityAt).toISOString(),
    });
    await h.backend.createSandbox({
      name: id,
      image: 'msb/acme.env1',
      cpu: 1,
      memory_mib: 1024,
      disk_gib: 1,
      env: {},
      network: { mode: 'none' },
      secrets: [],
      nats_publish: { host_ip: '127.0.0.1', host_port: 40000, guest_port: 4444 },
    });
    if (state === 'stopped') {
      await h.backend.stop(id);
    }
  };
  return { clock, h, reaper, seed };
}

describe('Reaper', () => {
  it('stops an idle running sandbox and marks it stopped', async () => {
    const { clock, h, reaper, seed } = setup();
    await seed({ id: sid('a') });
    clock.now = T0 + 29 * MINUTE;
    expect(await reaper.tick()).toEqual({ stopped: [], removed: [], orphans_removed: [], reconciled: [] });
    clock.now = T0 + 30 * MINUTE;
    expect(await reaper.tick()).toEqual({ stopped: [sid('a')], removed: [], orphans_removed: [], reconciled: [] });
    expect(h.store.getSandbox(sid('a'))?.state).toBe('stopped');
    expect(h.backend.sandboxes.get(sid('a'))?.state).toBe('stopped');
  });

  it('does not stop an already stopped sandbox again', async () => {
    const { clock, reaper, seed } = setup();
    await seed({ id: sid('a'), state: 'stopped' });
    clock.now = T0 + 100 * MINUTE;
    expect((await reaper.tick()).stopped).toEqual([]);
  });

  it('removes a sandbox past max_duration, running or stopped, and deletes the row', async () => {
    const { clock, h, reaper, seed } = setup();
    await seed({ id: sid('run'), idle: 0 });
    await seed({ id: sid('stop'), idle: 0, state: 'stopped' });
    clock.now = T0 + 240 * MINUTE;
    const report = await reaper.tick();
    expect(report.removed.sort()).toEqual([sid('run'), sid('stop')].sort());
    expect(h.store.listSandboxes()).toEqual([]);
    expect(h.backend.sandboxes.size).toBe(0);
  });

  it('treats 0 as never for idle and max duration', async () => {
    const { clock, h, reaper, seed } = setup();
    await seed({ id: sid('a'), idle: 0, max: 0 });
    clock.now = T0 + 100_000 * MINUTE;
    expect(await reaper.tick()).toEqual({ stopped: [], removed: [], orphans_removed: [], reconciled: [] });
    expect(h.store.getSandbox(sid('a'))?.state).toBe('running');
  });

  it('only removes a sandbox due for both idle and max duration', async () => {
    const { clock, reaper, seed } = setup();
    await seed({ id: sid('a'), idle: 10, max: 20 });
    clock.now = T0 + 25 * MINUTE;
    expect(await reaper.tick()).toEqual({ stopped: [], removed: [sid('a')], orphans_removed: [], reconciled: [] });
  });

  it('removes backend orphans without a row but keeps known ones', async () => {
    const { h, reaper, seed } = setup();
    await seed({ id: sid('known') });
    await h.backend.createSandbox({
      name: sid('orphan'),
      image: 'x',
      cpu: 1,
      memory_mib: 1,
      disk_gib: 1,
      env: {},
      network: { mode: 'none' },
      secrets: [],
      nats_publish: { host_ip: '127.0.0.1', host_port: 40001, guest_port: 4444 },
    });
    expect(await reaper.tick()).toEqual({ stopped: [], removed: [], orphans_removed: [sid('orphan')], reconciled: [] });
    expect([...h.backend.sandboxes.keys()]).toEqual([sid('known')]);
  });

  it('does not remove a VM whose row appears while list() is in flight', async () => {
    const { h, reaper, seed } = setup();
    await seed({ id: sid('a') });
    h.backend.sandboxes.delete(sid('a'));
    h.store.deleteSandbox(sid('a'));
    const originalList = h.backend.list.bind(h.backend);
    let seeded = false;
    h.backend.list = async () => {
      if (!seeded) {
        seeded = true;
        await seed({ id: sid('new') });
      }
      return originalList();
    };
    // The row for `new` is inserted before list() returns, but after the tick's initial row read.
    expect((await reaper.tick()).orphans_removed).toEqual([]);
    expect(h.backend.sandboxes.has(sid('new'))).toBe(true);
  });

  it('continues after a backend failure for one sandbox, logs id and error name only', async () => {
    const { clock, h, reaper, seed } = setup();
    await seed({ id: sid('bad') });
    await seed({ id: sid('good') });
    const originalStop = h.backend.stop.bind(h.backend);
    h.backend.stop = (name: string) =>
      name === sid('bad') ? Promise.reject(new TypeError('secret guest detail')) : originalStop(name);
    clock.now = T0 + 31 * MINUTE;
    expect(await reaper.tick()).toEqual({ stopped: [sid('good')], removed: [], orphans_removed: [], reconciled: [] });
    expect(h.store.getSandbox(sid('bad'))?.state).toBe('running');
    const logs = h.capturedLogs.join('\n');
    expect(logs).toContain(sid('bad'));
    expect(logs).toContain('TypeError');
    expect(logs).not.toContain('secret guest detail');
  });

  it('keeps the row and omits the id when remove fails', async () => {
    const { clock, h, reaper, seed } = setup();
    await seed({ id: sid('a'), max: 10 });
    h.backend.remove = () => Promise.reject(new Error('boom'));
    clock.now = T0 + 11 * MINUTE;
    expect(await reaper.tick()).toEqual({ stopped: [], removed: [], orphans_removed: [], reconciled: [] });
    expect(h.store.getSandbox(sid('a'))).toBeDefined();
  });

  it('still processes rows when list() fails', async () => {
    const { clock, h, reaper, seed } = setup();
    await seed({ id: sid('a') });
    h.backend.list = () => Promise.reject(new Error('list down'));
    clock.now = T0 + 31 * MINUTE;
    expect((await reaper.tick()).stopped).toEqual([sid('a')]);
    expect(h.capturedLogs.join('\n')).not.toContain('list down');
  });

  it('returns the same promise for overlapping ticks', async () => {
    const { reaper } = setup();
    const first = reaper.tick();
    const second = reaper.tick();
    expect(second).toBe(first);
    await first;
    expect(reaper.tick()).not.toBe(first);
  });

  describe('in-flight protection', () => {
    it('does not idle-stop a busy sandbox; stops it after end', async () => {
      const { clock, h, reaper, seed } = setup();
      await seed({ id: sid('a') });
      h.deps.activity.begin(sid('a'));
      clock.now = T0 + 60 * MINUTE;
      expect((await reaper.tick()).stopped).toEqual([]);
      expect(h.store.getSandbox(sid('a'))?.state).toBe('running');
      h.deps.activity.end(sid('a'));
      expect((await reaper.tick()).stopped).toEqual([sid('a')]);
    });

    it('removes a busy sandbox past max_duration', async () => {
      const { clock, h, reaper, seed } = setup();
      await seed({ id: sid('a'), max: 60 });
      h.deps.activity.begin(sid('a'));
      clock.now = T0 + 61 * MINUTE;
      expect((await reaper.tick()).removed).toEqual([sid('a')]);
    });

    it('marks the sandbox busy during exec and touches last_activity_at when it ends', async () => {
      const { clock, h, seed } = setup();
      await seed({ id: sid('a') });
      const service = new SandboxService(h.deps);
      h.backend.execHandler = () => {
        expect(h.deps.activity.isBusy(sid('a'))).toBe(true);
        clock.now = T0 + 90 * MINUTE;
        return { exit_code: 0, output: '', timed_out: false };
      };
      await service.exec({
        id: sid('a'),
        request: { command: 'sleep', cwd: null, env: {}, timeout_seconds: 3600 },
      });
      expect(h.deps.activity.isBusy(sid('a'))).toBe(false);
      expect(h.store.getSandbox(sid('a'))?.last_activity_at).toBe(new Date(T0 + 90 * MINUTE).toISOString());
    });

    it('does not stop a sandbox touched after the tick snapshot', async () => {
      const { clock, h, reaper, seed } = setup();
      await seed({ id: sid('a') });
      await seed({ id: sid('b') });
      clock.now = T0 + 31 * MINUTE;
      const originalStop = h.backend.stop.bind(h.backend);
      h.backend.stop = async (name: string) => {
        await originalStop(name);
        if (name === sid('a')) {
          h.store.touchSandbox({ id: sid('b'), at: new Date(clock.now).toISOString() });
        }
      };
      expect(await reaper.tick()).toEqual({ stopped: [sid('a')], removed: [], orphans_removed: [], reconciled: [] });
      expect(h.store.getSandbox(sid('b'))?.state).toBe('running');
    });

    it('resumes a sandbox that is requested while its idle-stop is in flight', async () => {
      const { clock, h, reaper, seed } = setup();
      await seed({ id: sid('a') });
      await h.backend.startDetached({ name: sid('a'), command: ['/bin/true'] });
      clock.now = T0 + 31 * MINUTE;
      let release: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const stopEntered = new Promise<void>(resolve => {
        entered = resolve;
      });
      const originalStop = h.backend.stop.bind(h.backend);
      h.backend.stop = async (name: string) => {
        entered();
        await gate;
        await originalStop(name);
      };
      const tick = reaper.tick();
      await stopEntered;
      const exec = new SandboxService(h.deps).exec({
        id: sid('a'),
        request: { command: 'echo', cwd: null, env: {}, timeout_seconds: 5 },
      });
      release();
      await tick;
      await expect(exec).resolves.toMatchObject({ exit_code: 0 });
      expect(h.backend.sandboxes.get(sid('a'))?.started_commands).toHaveLength(2);
      expect(h.store.getSandbox(sid('a'))?.state).toBe('running');
    });

    it('releases the busy mark when the final touch throws', async () => {
      const { h, seed } = setup();
      await seed({ id: sid('a') });
      const service = new SandboxService(h.deps);
      const originalTouch = h.store.touchSandbox.bind(h.store);
      let operationDone = false;
      h.store.touchSandbox = params => {
        if (operationDone) {
          throw new Error('database closed');
        }
        originalTouch(params);
      };
      h.backend.execHandler = () => {
        operationDone = true;
        return { exit_code: 0, output: '', timed_out: false };
      };
      await expect(
        service.exec({ id: sid('a'), request: { command: 'x', cwd: null, env: {}, timeout_seconds: 1 } }),
      ).rejects.toThrow('database closed');
      expect(h.deps.activity.isBusy(sid('a'))).toBe(false);
    });

    it('releases the busy mark when the operation fails', async () => {
      const { h, seed } = setup();
      await seed({ id: sid('a') });
      const service = new SandboxService(h.deps);
      h.backend.execHandler = () => Promise.reject(new Error('fail'));
      await expect(
        service.exec({ id: sid('a'), request: { command: 'x', cwd: null, env: {}, timeout_seconds: 1 } }),
      ).rejects.toThrow();
      expect(h.deps.activity.isBusy(sid('a'))).toBe(false);
    });
  });

  describe('reconciliation with backend state', () => {
    const createRequest = {
      tenant: 'acme',
      build_ref: 'acme.env1',
      resources: { cpu: 1, memory_gib: 1, disk_gib: 1 },
      environment_variables: {},
      network: { block_all: true, allow_domains: [] },
      mounted_secrets: {},
      idle_timeout_minutes: 30,
      max_duration_minutes: 240,
    };

    function seedReadyBuild(h: ReturnType<typeof setup>['h']): void {
      h.store.upsertBuild({
        build_ref: 'acme.env1',
        tenant: 'acme',
        image_uri: 'docker.io/library/alpine',
        build_script: null,
        status: 'ready',
        reason: null,
        image: 'msb/acme.env1',
        entrypoint_json: ['/bin/true'],
        updated_at: new Date(T0).toISOString(),
      });
    }

    it('deletes the row of a sandbox whose VM vanished, so clients get 404 and the NATS port is freed', async () => {
      const { h, reaper, seed } = setup();
      await seed({ id: sid('gone') });
      await seed({ id: sid('kept') });
      const port = h.store.getSandbox(sid('gone'))?.nats_host_port;
      h.backend.sandboxes.delete(sid('gone'));
      expect(await reaper.tick()).toEqual({ stopped: [], removed: [], orphans_removed: [], reconciled: [sid('gone')] });
      expect(h.store.getSandbox(sid('gone'))).toBeUndefined();
      expect(h.store.getSandbox(sid('kept'))).toBeDefined();
      expect(() => new SandboxService(h.deps).get(sid('gone'))).toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(h.store.allocateNatsPort({ from: 40000, to: 40999 })).toBe(port);
    });

    it('marks a running row stopped when its VM was stopped, and the next request resumes it', async () => {
      const { h, reaper, seed } = setup();
      await seed({ id: sid('a') });
      await h.backend.stop(sid('a'));
      expect((await reaper.tick()).reconciled).toEqual([sid('a')]);
      expect(h.store.getSandbox(sid('a'))?.state).toBe('stopped');
      await new SandboxService(h.deps).exec({
        id: sid('a'),
        request: { command: 'echo', cwd: null, env: {}, timeout_seconds: 5 },
      });
      expect(h.backend.sandboxes.get(sid('a'))?.state).toBe('running');
      expect(h.backend.sandboxes.get(sid('a'))?.started_commands).toEqual([['/bin/true']]);
    });

    it('stops a VM that runs although its row is stopped', async () => {
      const { h, reaper, seed } = setup();
      await seed({ id: sid('a'), state: 'stopped' });
      await h.backend.start(sid('a'));
      expect((await reaper.tick()).reconciled).toEqual([sid('a')]);
      expect(h.backend.sandboxes.get(sid('a'))?.state).toBe('stopped');
      expect(h.store.getSandbox(sid('a'))?.state).toBe('stopped');
    });

    it('never reconciles away a sandbox whose create is still in flight', async () => {
      const { h, reaper } = setup();
      seedReadyBuild(h);
      let release: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const createEntered = new Promise<void>(resolve => {
        entered = resolve;
      });
      const originalCreate = h.backend.createSandbox.bind(h.backend);
      h.backend.createSandbox = async spec => {
        entered();
        await gate;
        await originalCreate(spec);
      };
      const create = new SandboxService(h.deps).create(createRequest);
      await createEntered;
      const tick = reaper.tick();
      // Let the tick take its list() snapshot while the VM does not exist yet.
      await new Promise(resolve => setImmediate(resolve));
      release();
      const [row, report] = await Promise.all([create, tick]);
      expect(report.reconciled).toEqual([]);
      expect(h.store.getSandbox(row.id)?.state).toBe('running');
      expect(h.backend.sandboxes.get(row.id)?.started_commands).toEqual([['/bin/true']]);
    });

    it('ignores VMs whose names are not gateway sandbox ids', async () => {
      const { h, reaper } = setup();
      for (const name of ['other-vm', 'acme.not-a-uuid', `ACME.${randomUUID()}`]) {
        await h.backend.createSandbox({
          name,
          image: 'x',
          cpu: 1,
          memory_mib: 1,
          disk_gib: 1,
          env: {},
          network: { mode: 'none' },
          secrets: [],
          nats_publish: { host_ip: '127.0.0.1', host_port: 40001, guest_port: 4444 },
        });
      }
      expect(await reaper.tick()).toEqual({ stopped: [], removed: [], orphans_removed: [], reconciled: [] });
      expect(h.backend.sandboxes.size).toBe(3);
    });

    it('skips reconciliation when list() fails and logs the error name only', async () => {
      const { h, reaper, seed } = setup();
      await seed({ id: sid('a') });
      h.backend.sandboxes.delete(sid('a'));
      h.backend.list = () => Promise.reject(new TypeError('list detail'));
      expect((await reaper.tick()).reconciled).toEqual([]);
      expect(h.store.getSandbox(sid('a'))).toBeDefined();
      const logs = h.capturedLogs.join('\n');
      expect(logs).toContain('TypeError');
      expect(logs).not.toContain('list detail');
    });

    it('acts only on a fresh query taken under the lock, not on the tick-start snapshot', async () => {
      const { h, reaper, seed } = setup();
      await seed({ id: sid('a'), state: 'stopped' });
      const originalList = h.backend.list.bind(h.backend);
      // The snapshot claims the VM is gone; the confirming query sees it.
      h.backend.list = async () => (await originalList()).filter(vm => vm.name !== sid('a'));
      expect((await reaper.tick()).reconciled).toEqual([]);
      expect(h.store.getSandbox(sid('a'))).toBeDefined();
    });

    it('lists the backend once however many rows differ, confirming each with a single-VM query', async () => {
      const { h, reaper, seed } = setup();
      for (const label of ['a', 'b', 'c']) {
        await seed({ id: sid(label) });
        await h.backend.stop(sid(label));
      }
      const originalList = h.backend.list.bind(h.backend);
      let listCalls = 0;
      h.backend.list = () => {
        listCalls += 1;
        return originalList();
      };
      expect(await reaper.reconcile()).toEqual([sid('a'), sid('b'), sid('c')]);
      expect(listCalls).toBe(1);
    });

    it('reconcile() alone aligns rows without idle-stopping or removing anything', async () => {
      const { clock, h, reaper, seed } = setup();
      await seed({ id: sid('gone') });
      await seed({ id: sid('idle'), max: 10 });
      h.backend.sandboxes.delete(sid('gone'));
      clock.now = T0 + 60 * MINUTE;
      expect(await reaper.reconcile()).toEqual([sid('gone')]);
      expect(h.store.getSandbox(sid('idle'))?.state).toBe('running');
      expect(h.backend.sandboxes.has(sid('idle'))).toBe(true);
    });
  });
});
