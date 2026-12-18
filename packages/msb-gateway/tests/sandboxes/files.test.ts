import type { Hono } from 'hono';
import { CreateSandboxResponseSchema, ErrorResponseSchema } from '../../src/api/schemas';
import { makeDeps, TEST_API_KEY } from '../helpers';

const AUTH = { Authorization: `Bearer ${TEST_API_KEY}` };

async function setup(file_max_bytes?: number) {
  const base = makeDeps();
  const h = file_max_bytes === undefined ? base : makeDeps({ config: { ...base.deps.config, file_max_bytes } });
  h.store.upsertBuild({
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
  const res = await h.app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tenant: 'acme',
      build_ref: 'acme.env1',
      resources: { cpu: 1, memory_gib: 1, disk_gib: 1 },
      environment_variables: {},
      network: { block_all: false, allow_domains: [] },
      mounted_secrets: {},
      idle_timeout_minutes: 30,
      max_duration_minutes: 240,
    }),
  });
  const id = CreateSandboxResponseSchema.parse(await res.json()).sandbox_id;
  return { ...h, id };
}

function put(app: Hono, id: string, path: string, body: Uint8Array, contentType = 'application/octet-stream') {
  return app.request(`/v1/sandboxes/${id}/files?path=${encodeURIComponent(path)}`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': contentType },
    body,
  });
}

function get(app: Hono, id: string, path?: string) {
  const query = path === undefined ? '' : `?path=${encodeURIComponent(path)}`;
  return app.request(`/v1/sandboxes/${id}/files${query}`, { headers: AUTH });
}

async function errorCode(res: Response): Promise<string> {
  return ErrorResponseSchema.parse(await res.json()).error.code;
}

describe('sandbox files', () => {
  it('round-trips binary data', async () => {
    const h = await setup();
    const bytes = new Uint8Array([0x00, 0xff, 0x0a]);
    const up = await put(h.app, h.id, '/tmp/a.bin', bytes);
    expect(up.status).toBe(200);
    expect(await up.json()).toEqual({});
    const down = await get(h.app, h.id, '/tmp/a.bin');
    expect(down.status).toBe(200);
    expect(down.headers.get('content-type')).toBe('application/octet-stream');
    expect([...new Uint8Array(await down.arrayBuffer())]).toEqual([0x00, 0xff, 0x0a]);
    expect(h.backend.sandboxes.get(h.id)?.files.get('/tmp/a.bin')).toEqual(Buffer.from(bytes));
  });

  it('rejects other content types on PUT with 400', async () => {
    const h = await setup();
    const res = await put(h.app, h.id, '/tmp/a', new Uint8Array([1]), 'application/json');
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('validation');
  });

  it.each([
    ['relative', 'tmp/a'],
    ['nul byte', '/tmp/a\0b'],
    ['empty', ''],
  ])('rejects %s path with 400 on both verbs', async (_n, path) => {
    const h = await setup();
    const p = await put(h.app, h.id, path, new Uint8Array([1]));
    expect(p.status).toBe(400);
    expect(await errorCode(p)).toBe('validation');
    const g = await get(h.app, h.id, path);
    expect(g.status).toBe(400);
    expect(await errorCode(g)).toBe('validation');
  });

  it('rejects a missing path with 400', async () => {
    const h = await setup();
    const p = await h.app.request(`/v1/sandboxes/${h.id}/files`, {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array([1]),
    });
    expect(p.status).toBe(400);
    const g = await get(h.app, h.id);
    expect(g.status).toBe(400);
    expect(await errorCode(g)).toBe('validation');
  });

  it('maps backend file errors on GET', async () => {
    const h = await setup(4);
    h.backend.sandboxes.get(h.id)?.directories.add('/dir');
    h.backend.sandboxes.get(h.id)?.files.set('/big', Buffer.alloc(5));
    const missing = await get(h.app, h.id, '/nope');
    expect([missing.status, await errorCode(missing)]).toEqual([404, 'file_not_found']);
    const dir = await get(h.app, h.id, '/dir');
    expect([dir.status, await errorCode(dir)]).toEqual([409, 'is_directory']);
    const big = await get(h.app, h.id, '/big');
    expect([big.status, await errorCode(big)]).toEqual([413, 'too_large']);
  });

  it('enforces file_max_bytes on PUT by received bytes, with the standard error shape', async () => {
    const h = await setup(4);
    const ok = await put(h.app, h.id, '/ok', new Uint8Array(4));
    expect(ok.status).toBe(200);
    const big = await put(h.app, h.id, '/big', new Uint8Array(5));
    expect(big.status).toBe(413);
    expect(await errorCode(big)).toBe('too_large');
    expect(h.backend.sandboxes.get(h.id)?.files.has('/big')).toBe(false);
  });

  it('enforces file_max_bytes on a chunked body without Content-Length', async () => {
    const h = await setup(4);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
        controller.enqueue(new Uint8Array(3));
        controller.close();
      },
    });
    const res = await h.app.request(`/v1/sandboxes/${h.id}/files?path=%2Fbig`, {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
      body: stream,
      duplex: 'half',
    });
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('too_large');
  });

  it('starts a stopped sandbox for file access', async () => {
    const h = await setup();
    await h.backend.stop(h.id);
    h.store.updateSandboxState({ id: h.id, state: 'stopped' });
    expect((await put(h.app, h.id, '/a', new Uint8Array([1]))).status).toBe(200);
    expect(h.store.getSandbox(h.id)?.state).toBe('running');
    await h.backend.stop(h.id);
    h.store.updateSandboxState({ id: h.id, state: 'stopped' });
    expect((await get(h.app, h.id, '/a')).status).toBe(200);
    expect(h.backend.sandboxes.get(h.id)?.started_commands).toHaveLength(3);
  });

  it('does not log file contents', async () => {
    const h = await setup();
    await put(h.app, h.id, '/tmp/x', Buffer.from('distinct-content-5521'));
    await get(h.app, h.id, '/tmp/x');
    expect(h.capturedLogs.join('\n')).not.toContain('distinct-content-5521');
  });

  it('returns 404 for an unknown sandbox', async () => {
    const h = await setup();
    const res = await get(h.app, 'acme.nope', '/a');
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('not_found');
  });
});
