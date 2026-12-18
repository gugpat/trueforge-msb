import type { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateSandboxResponseSchema, ErrorResponseSchema, ExecResponseSchema } from '../../src/api/schemas';
import { createApp } from '../../src/app';
import { createDeps } from '../../src/deps';
import { openStateDb } from '../../src/state/db';
import { StateStore } from '../../src/state/StateStore';
import { makeDeps, TEST_API_KEY } from '../helpers';

function post(app: Hono, path: string, body: unknown): Response | Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function seedBuild(store: StateStore): void {
  store.upsertBuild({
    build_ref: 'acme.env1',
    tenant: 'acme',
    image_uri: 'docker.io/library/alpine',
    build_script: null,
    status: 'ready',
    reason: null,
    image: 'msb/acme.env1',
    entrypoint_json: ['/usr/bin/supervisord', '-n'],
    updated_at: '2026-01-01T00:00:00.000Z',
  });
}

const CREATE_BODY = {
  tenant: 'acme',
  build_ref: 'acme.env1',
  resources: { cpu: 1, memory_gib: 1, disk_gib: 1 },
  environment_variables: {},
  network: { block_all: false, allow_domains: [] },
  mounted_secrets: {},
  idle_timeout_minutes: 30,
  max_duration_minutes: 240,
};

async function createSandbox(app: Hono): Promise<string> {
  const res = await post(app, '/v1/sandboxes', CREATE_BODY);
  return CreateSandboxResponseSchema.parse(await res.json()).sandbox_id;
}

const execBody = (overrides: Record<string, unknown> = {}) => ({
  command: 'echo hi',
  cwd: null,
  env: {},
  timeout_seconds: 30,
  ...overrides,
});

describe('POST /v1/sandboxes/:id/exec', () => {
  it('returns the backend result and passes timeout_ms, cwd and env through', async () => {
    const h = makeDeps();
    seedBuild(h.store);
    const id = await createSandbox(h.app);
    const calls: unknown[] = [];
    h.backend.execHandler = params => {
      calls.push(params);
      return { exit_code: 0, output: 'out-7f3a', timed_out: false };
    };
    const res = await post(
      h.app,
      `/v1/sandboxes/${id}/exec`,
      execBody({ command: 'secret-cmd-9d2e', cwd: '/work', env: { A: 'b' }, timeout_seconds: 5 }),
    );
    expect(res.status).toBe(200);
    expect(ExecResponseSchema.parse(await res.json())).toEqual({
      exit_code: 0,
      output: 'out-7f3a',
      timed_out: false,
    });
    expect(calls).toEqual([{ name: id, command: 'secret-cmd-9d2e', cwd: '/work', env: { A: 'b' }, timeout_ms: 5000 }]);
    const logs = h.capturedLogs.join('\n');
    expect(logs).not.toContain('out-7f3a');
    expect(logs).not.toContain('secret-cmd-9d2e');
  });

  it('treats non-zero exit and timeout as 200', async () => {
    const h = makeDeps();
    seedBuild(h.store);
    const id = await createSandbox(h.app);
    h.backend.execHandler = () => Promise.resolve({ exit_code: 124, output: 'x', timed_out: true });
    const res = await post(h.app, `/v1/sandboxes/${id}/exec`, execBody());
    expect(res.status).toBe(200);
    expect(ExecResponseSchema.parse(await res.json())).toEqual({ exit_code: 124, output: 'x', timed_out: true });
  });

  it('updates last_activity_at', async () => {
    let now = new Date('2026-01-01T01:00:00.000Z');
    const h = makeDeps({ clock: () => now });
    seedBuild(h.store);
    const id = await createSandbox(h.app);
    now = new Date('2026-01-01T02:00:00.000Z');
    await post(h.app, `/v1/sandboxes/${id}/exec`, execBody());
    expect(h.store.getSandbox(id)?.last_activity_at).toBe('2026-01-01T02:00:00.000Z');
  });

  it('returns 404 for an unknown sandbox', async () => {
    const h = makeDeps();
    const res = await post(h.app, '/v1/sandboxes/acme.nope/exec', execBody());
    expect(res.status).toBe(404);
    expect(ErrorResponseSchema.parse(await res.json()).error.code).toBe('not_found');
  });

  it.each([
    ['empty command', { command: '' }],
    ['relative cwd', { cwd: 'work' }],
    ['zero timeout', { timeout_seconds: 0 }],
    ['timeout above 3600', { timeout_seconds: 3601 }],
    ['fractional timeout', { timeout_seconds: 1.5 }],
  ])('rejects %s with 400 validation', async (_name, overrides) => {
    const h = makeDeps();
    seedBuild(h.store);
    const id = await createSandbox(h.app);
    const res = await post(h.app, `/v1/sandboxes/${id}/exec`, execBody(overrides));
    expect(res.status).toBe(400);
    expect(ErrorResponseSchema.parse(await res.json()).error.code).toBe('validation');
  });

  it('starts a stopped sandbox first', async () => {
    const h = makeDeps();
    seedBuild(h.store);
    const id = await createSandbox(h.app);
    await h.backend.stop(id);
    h.store.updateSandboxState({ id, state: 'stopped' });
    const res = await post(h.app, `/v1/sandboxes/${id}/exec`, execBody());
    expect(res.status).toBe(200);
    expect(h.store.getSandbox(id)?.state).toBe('running');
    expect(h.backend.sandboxes.get(id)?.started_commands).toHaveLength(2);
  });

  it('resumes a stopped sandbox after a gateway restart on the same database file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'msb-gw-'));
    const dbPath = join(dir, 'state.db');
    const base = makeDeps();
    const db = openStateDb(dbPath);
    try {
      const depsA = createDeps({ ...base.deps, store: new StateStore(db) });
      seedBuild(depsA.store);
      const appA = createApp(depsA);
      const id = await createSandbox(appA);
      await base.backend.stop(id);
      depsA.store.updateSandboxState({ id, state: 'stopped' });
    } finally {
      db.close();
    }
    const db2 = openStateDb(dbPath);
    try {
      const appB = createApp(createDeps({ ...base.deps, store: new StateStore(db2) }));
      const id = [...base.backend.sandboxes.keys()][0] ?? '';
      const res = await post(appB, `/v1/sandboxes/${id}/exec`, execBody());
      expect(res.status).toBe(200);
      expect(base.backend.sandboxes.get(id)?.started_commands).toHaveLength(2);
    } finally {
      db2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
