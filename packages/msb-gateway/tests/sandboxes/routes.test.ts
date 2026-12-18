import type { Hono } from 'hono';
import {
  CreateSandboxResponseSchema,
  ErrorResponseSchema,
  SandboxSchema,
  type CreateSandboxRequest,
} from '../../src/api/schemas';
import type { BuildRow } from '../../src/state/StateStore';
import { makeDeps, TEST_API_KEY } from '../helpers';

function authed(app: Hono, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method,
      headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function readyBuild(overrides: Partial<BuildRow> & Pick<BuildRow, 'build_ref'>): BuildRow {
  return {
    tenant: 'acme',
    image_uri: 'docker.io/library/alpine',
    build_script: null,
    status: 'ready',
    reason: null,
    image: `msb/${overrides.build_ref}`,
    entrypoint_json: ['/usr/bin/supervisord', '-n'],
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createBody(overrides: Partial<CreateSandboxRequest> = {}): CreateSandboxRequest {
  return {
    tenant: 'acme',
    build_ref: 'acme.env1',
    resources: { cpu: 2, memory_gib: 4, disk_gib: 10 },
    environment_variables: { FOO: 'bar' },
    network: { block_all: false, allow_domains: [] },
    mounted_secrets: {},
    idle_timeout_minutes: 30,
    max_duration_minutes: 240,
    ...overrides,
  };
}

function seedSecret(store: ReturnType<typeof makeDeps>['store']): void {
  store.insertSecret({
    id: 'acme.s1',
    tenant: 'acme',
    name: 'github-token',
    value: 's3cr3t',
    hosts_json: ['api.github.com'],
    created_at: '2026-01-01T00:00:00.000Z',
  });
}

async function createSandbox(h: ReturnType<typeof makeDeps>, overrides: Partial<CreateSandboxRequest> = {}) {
  const res = await authed(h.app, 'POST', '/v1/sandboxes', createBody(overrides));
  const json: unknown = await res.json();
  if (res.status === 201) {
    return { res, id: CreateSandboxResponseSchema.parse(json).sandbox_id, error: undefined };
  }
  return { res, id: '', error: ErrorResponseSchema.parse(json).error };
}

describe('sandbox routes', () => {
  it('creates a sandbox from a ready build and starts its entrypoint', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { res, id } = await createSandbox(h);
    expect(res.status).toBe(201);
    const sandbox_id = id;
    expect(sandbox_id).toMatch(/^acme\.[0-9a-f-]{36}$/);
    const sb = h.backend.sandboxes.get(sandbox_id);
    expect(sb?.started_commands).toEqual([['/usr/bin/supervisord', '-n']]);
    expect(sb?.spec).toMatchObject({
      name: sandbox_id,
      image: 'msb/acme.env1',
      cpu: 2,
      memory_mib: 4096,
      disk_gib: 10,
      env: { FOO: 'bar' },
    });
    expect(sb?.spec.nats_publish).toEqual({ host_ip: '127.0.0.1', host_port: 40000, guest_port: 4444 });
    const row = h.store.getSandbox(sandbox_id);
    expect(row?.state).toBe('running');
    expect(row?.created_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('maps block_all to network none', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h, { network: { block_all: true, allow_domains: [] } });
    expect(h.backend.sandboxes.get(id)?.spec.network).toEqual({ mode: 'none' });
  });

  it('rejects block_all with allow_domains or mounted_secrets', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    seedSecret(h.store);
    const a = await createSandbox(h, { network: { block_all: true, allow_domains: ['x.com'] } });
    expect(a.res.status).toBe(400);
    expect(a.error?.code).toBe('validation');
    const b = await createSandbox(h, {
      network: { block_all: true, allow_domains: [] },
      mounted_secrets: { GH_TOKEN: 'github-token' },
    });
    expect(b.res.status).toBe(400);
    expect(JSON.stringify(b.error)).not.toContain('s3cr3t');
  });

  it('maps allow_domains plus secret hosts to deduplicated tcp443 allow', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    seedSecret(h.store);
    const { id } = await createSandbox(h, {
      network: { block_all: false, allow_domains: ['pypi.org', 'api.github.com', 'pypi.org'] },
      mounted_secrets: { GH_TOKEN: 'github-token' },
    });
    expect(h.backend.sandboxes.get(id)?.spec.network).toEqual({
      mode: 'allow',
      tcp443_hosts: ['pypi.org', 'api.github.com'],
    });
  });

  it('allows only secret hosts when allow_domains is empty', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    seedSecret(h.store);
    const { id } = await createSandbox(h, { mounted_secrets: { GH_TOKEN: 'github-token' } });
    expect(h.backend.sandboxes.get(id)?.spec.network).toEqual({
      mode: 'allow',
      tcp443_hosts: ['api.github.com'],
    });
  });

  it('binds mounted secrets under the env name without persisting the value', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    seedSecret(h.store);
    const { id } = await createSandbox(h, { mounted_secrets: { GH_TOKEN: 'github-token' } });
    expect(h.backend.sandboxes.get(id)?.spec.secrets).toEqual([
      { env: 'GH_TOKEN', value: 's3cr3t', hosts: ['api.github.com'] },
    ]);
    const row = h.store.getSandbox(id);
    expect(JSON.stringify(row)).not.toContain('s3cr3t');
    expect(row?.spec_json).toMatchObject({
      secrets: [{ env: 'GH_TOKEN', secret_name: 'github-token', hosts: ['api.github.com'] }],
    });
  });

  it('returns 404 when the build is missing or belongs to another tenant', async () => {
    const h = makeDeps();
    expect((await createSandbox(h)).res.status).toBe(404);
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1', tenant: 'other' }));
    const { res, error } = await createSandbox(h);
    expect(res.status).toBe(404);
    expect(error?.code).toBe('not_found');
  });

  it('returns 409 build_not_ready for a pending build', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1', status: 'pending', image: null, entrypoint_json: null }));
    const { res, error } = await createSandbox(h);
    expect(res.status).toBe(409);
    expect(error?.code).toBe('build_not_ready');
  });

  it('returns 422 secret_not_found naming the env variable without leaking values', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    h.store.insertSecret({
      id: 'other.s1',
      tenant: 'other',
      name: 'github-token',
      value: 's3cr3t',
      hosts_json: ['api.github.com'],
      created_at: '2026-01-01T00:00:00.000Z',
    });
    const { res, error } = await createSandbox(h, { mounted_secrets: { GH_TOKEN: 'github-token' } });
    expect(res.status).toBe(422);
    expect(error?.code).toBe('secret_not_found');
    expect(error?.message).toContain('GH_TOKEN');
    expect(JSON.stringify(error)).not.toContain('s3cr3t');
    expect(h.backend.sandboxes.size).toBe(0);
  });

  it('returns 400 validation for malformed bodies', async () => {
    const h = makeDeps();
    const res = await authed(h.app, 'POST', '/v1/sandboxes', { tenant: 'Bad Tenant' });
    expect(res.status).toBe(400);
    expect(ErrorResponseSchema.parse(await res.json()).error.code).toBe('validation');
    const raw = await h.app.request('/v1/sandboxes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_API_KEY}` },
      body: '{not json',
    });
    expect(raw.status).toBe(400);
  });

  it('frees port and row when the backend fails during create', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    jest.spyOn(h.backend, 'createSandbox').mockRejectedValueOnce(new Error('boom'));
    const failed = await authed(h.app, 'POST', '/v1/sandboxes', createBody());
    expect(failed.status).toBe(500);
    expect(h.store.listSandboxes()).toEqual([]);
    const { res, id } = await createSandbox(h);
    expect(res.status).toBe(201);
    expect(h.store.getSandbox(id)?.nats_host_port).toBe(40000);
  });

  it('removes the vm and row when starting the entrypoint fails', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    jest.spyOn(h.backend, 'startDetached').mockRejectedValueOnce(new Error('boom'));
    const failed = await authed(h.app, 'POST', '/v1/sandboxes', createBody());
    expect(failed.status).toBe(500);
    expect(h.store.listSandboxes()).toEqual([]);
    expect(h.backend.sandboxes.size).toBe(0);
  });

  it('logs a warning without the error message when compensation remove fails', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    jest.spyOn(h.backend, 'startDetached').mockRejectedValueOnce(new Error('boom'));
    jest.spyOn(h.backend, 'remove').mockRejectedValueOnce(new Error('remove-failed-s3cr3t'));
    const failed = await authed(h.app, 'POST', '/v1/sandboxes', createBody());
    expect(failed.status).toBe(500);
    await new Promise(resolve => setImmediate(resolve));
    const warn = h.capturedLogs.map(line => JSON.parse(line)).find(entry => entry.level === 'warn');
    expect(warn).toMatchObject({ error_name: 'Error', sandbox_id: expect.stringMatching(/^acme\./) });
    expect(h.capturedLogs.join('')).not.toContain('remove-failed-s3cr3t');
  });

  it('keeps the row and its NATS port when compensation remove fails, so no new sandbox reuses the port', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    jest.spyOn(h.backend, 'startDetached').mockRejectedValueOnce(new Error('boom'));
    jest.spyOn(h.backend, 'remove').mockRejectedValueOnce(new Error('remove failed'));
    expect((await authed(h.app, 'POST', '/v1/sandboxes', createBody())).status).toBe(500);
    const [orphan] = h.store.listSandboxes();
    expect(orphan).toMatchObject({ state: 'stopped', nats_host_port: 40000 });
    const { id } = await createSandbox(h);
    expect(h.store.getSandbox(id)?.nats_host_port).toBe(40001);
  });

  it('start resumes a sandbox whose row says running but whose VM stopped', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    await h.backend.stop(id);
    expect((await authed(h.app, 'POST', `/v1/sandboxes/${id}/start`)).status).toBe(200);
    expect(h.backend.sandboxes.get(id)?.state).toBe('running');
    expect(h.backend.sandboxes.get(id)?.started_commands).toHaveLength(2);
  });

  it('GET returns the sandbox', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    const res = await authed(h.app, 'GET', `/v1/sandboxes/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sandbox_id: id,
      tenant: 'acme',
      state: 'running',
      build_ref: 'acme.env1',
      created_at: '2026-01-01T00:00:00.000Z',
      last_activity_at: '2026-01-01T00:00:00.000Z',
    });
  });

  it('returns 404 for a sandbox of another tenant id shape', async () => {
    const h = makeDeps();
    const id = 'other.123e4567-e89b-12d3-a456-426614174000';
    for (const [method, path] of [
      ['GET', `/v1/sandboxes/${id}`],
      ['POST', `/v1/sandboxes/${id}/start`],
      ['DELETE', `/v1/sandboxes/${id}`],
    ] as const) {
      const res = await authed(h.app, method, path);
      expect(res.status).toBe(404);
      expect(ErrorResponseSchema.parse(await res.json()).error.code).toBe('not_found');
    }
  });

  it('start resumes a stopped sandbox and re-runs the entrypoint', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    await h.backend.stop(id);
    h.store.updateSandboxState({ id, state: 'stopped' });
    const res = await authed(h.app, 'POST', `/v1/sandboxes/${id}/start`);
    expect(res.status).toBe(200);
    expect(SandboxSchema.parse(await res.json()).state).toBe('running');
    expect(h.backend.sandboxes.get(id)?.state).toBe('running');
    expect(h.backend.sandboxes.get(id)?.started_commands).toHaveLength(2);
  });

  it('start on a running sandbox does not re-run the entrypoint', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    const res = await authed(h.app, 'POST', `/v1/sandboxes/${id}/start`);
    expect(res.status).toBe(200);
    expect(h.backend.sandboxes.get(id)?.started_commands).toHaveLength(1);
  });

  it('concurrent starts of a stopped sandbox run the entrypoint once', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    await h.backend.stop(id);
    h.store.updateSandboxState({ id, state: 'stopped' });
    await Promise.all([
      authed(h.app, 'POST', `/v1/sandboxes/${id}/start`),
      authed(h.app, 'POST', `/v1/sandboxes/${id}/start`),
    ]);
    expect(h.backend.sandboxes.get(id)?.started_commands).toHaveLength(2);
  });

  it('start refreshes last_activity_at from the injected clock', async () => {
    let now = new Date('2026-01-01T00:00:00.000Z');
    const h = makeDeps({ clock: () => now });
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    now = new Date('2026-01-01T01:00:00.000Z');
    const res = await authed(h.app, 'POST', `/v1/sandboxes/${id}/start`);
    expect(SandboxSchema.parse(await res.json()).last_activity_at).toBe('2026-01-01T01:00:00.000Z');
  });

  it('delete removes backend vm and row', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    const res = await authed(h.app, 'DELETE', `/v1/sandboxes/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(h.backend.sandboxes.has(id)).toBe(false);
    expect(h.store.getSandbox(id)).toBeUndefined();
  });

  it('delete succeeds when the vm is already gone', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    await h.backend.remove(id);
    const res = await authed(h.app, 'DELETE', `/v1/sandboxes/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(h.store.getSandbox(id)).toBeUndefined();
  });

  it('delete keeps the row when the backend remove fails', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    jest.spyOn(h.backend, 'remove').mockRejectedValueOnce(new Error('boom'));
    const res = await authed(h.app, 'DELETE', `/v1/sandboxes/${id}`);
    expect(res.status).toBe(500);
    expect(h.store.getSandbox(id)).toBeDefined();
  });

  it('delete waits for a resume in flight instead of removing the VM underneath it', async () => {
    const h = makeDeps();
    h.store.upsertBuild(readyBuild({ build_ref: 'acme.env1' }));
    const { id } = await createSandbox(h);
    await h.backend.stop(id);
    h.store.updateSandboxState({ id, state: 'stopped' });
    const calls: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const originalStart = h.backend.start.bind(h.backend);
    h.backend.start = async name => {
      calls.push('start');
      await gate;
      await originalStart(name);
    };
    const originalRemove = h.backend.remove.bind(h.backend);
    h.backend.remove = async name => {
      calls.push('remove');
      await originalRemove(name);
    };
    const start = authed(h.app, 'POST', `/v1/sandboxes/${id}/start`);
    const del = authed(h.app, 'DELETE', `/v1/sandboxes/${id}`);
    await new Promise(resolve => setImmediate(resolve));
    release();
    const [startRes, delRes] = await Promise.all([start, del]);
    expect(calls).toEqual(['start', 'remove']);
    expect(startRes.status).toBe(200);
    expect(delRes.status).toBe(200);
    expect(h.store.getSandbox(id)).toBeUndefined();
  });
});
