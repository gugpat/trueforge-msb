import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { makeApp, makeDeps, TEST_API_KEY } from './helpers';

describe('app', () => {
  it('GET /healthz needs no auth and reports versions', async () => {
    const res = await makeApp().request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ok',
      gateway_version: expect.any(String),
      backend: expect.any(String),
      backend_version: 'fake',
      microsandbox_version: 'fake',
    });
  });

  it('rejects /v1 without bearer token', async () => {
    const res = await makeApp().request('/v1/sandboxes/acme.x');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
  });

  it('rejects a wrong bearer token', async () => {
    const res = await makeApp().request('/v1/sandboxes/acme.x', { headers: { Authorization: 'Bearer wrong' } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } });
  });

  it('answers unknown routes with the error envelope once authenticated', async () => {
    const res = await makeApp().request('/v1/nope', { headers: { Authorization: `Bearer ${TEST_API_KEY}` } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
  });
});

describe('app error handling and request logging', () => {
  function makeThrowingApp(error: unknown) {
    const h = makeDeps();
    h.app.get('/v1/boom', () => {
      throw error;
    });
    return h;
  }

  async function get(h: ReturnType<typeof makeDeps>, path: string) {
    const res = await h.app.request(path, { headers: { Authorization: `Bearer ${TEST_API_KEY}` } });
    await new Promise(resolve => setImmediate(resolve));
    return res;
  }

  it('reports zod errors with paths and codes only', async () => {
    const schema = z.strictObject({ name: z.string() });
    let error: unknown;
    try {
      schema.parse({ name: 5, 's3cr3t-VALUE': 's3cr3t-VALUE' });
    } catch (caught) {
      error = caught;
    }
    const h = makeThrowingApp(error);
    const res = await get(h, '/v1/boom');
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('name: invalid_type');
    expect(text).not.toContain('s3cr3t-VALUE');
    expect(h.capturedLogs.join('')).not.toContain('s3cr3t-VALUE');
  });

  it('does not echo a rejected record key, which may carry a value', async () => {
    const h = makeDeps();
    const res = await h.app.request('/v1/sandboxes/acme.x/exec', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'x', cwd: null, env: { 'TOKEN=s3cr3t-VALUE': '' }, timeout_seconds: 1 }),
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('env: invalid_key');
    expect(text).not.toContain('s3cr3t-VALUE');
  });

  it('answers unexpected errors with generic 500 and logs no message', async () => {
    const h = makeThrowingApp(new Error('first s3cr3t-VALUE\nsecond s3cr3t-VALUE'));
    const res = await get(h, '/v1/boom');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: 'internal', message: 'Internal error' } });
    const logs = h.capturedLogs.join('');
    expect(logs).toContain('"error_name":"Error"');
    expect(logs).toContain('stack');
    expect(logs).not.toContain('s3cr3t-VALUE');
  });

  it('keeps the status of HTTPException without echoing its message', async () => {
    const h = makeThrowingApp(new HTTPException(413, { message: 's3cr3t-VALUE' }));
    const res = await get(h, '/v1/boom');
    expect(res.status).toBe(413);
    expect(await res.text()).not.toContain('s3cr3t-VALUE');
  });

  it.each([
    [413, 'too_large'],
    [400, 'validation'],
    [405, 'validation'],
    [415, 'validation'],
    [401, 'unauthorized'],
    [404, 'not_found'],
    [409, 'conflict'],
    [500, 'internal'],
    [503, 'internal'],
  ] as const)('maps HTTPException status %d to code %s', async (status, code) => {
    const h = makeThrowingApp(new HTTPException(status));
    const res = await get(h, '/v1/boom');
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: 'Request failed' } });
  });

  it('answers a corrupted stored row with 500 internal, not 400 validation', async () => {
    const h = makeDeps();
    const id = 'acme.00000000-0000-4000-8000-000000000001';
    h.store.insertSandbox({
      id,
      tenant: 'acme',
      image: 'img',
      build_ref: 'acme.env1',
      state: 'running',
      entrypoint_json: ['/bin/true'],
      spec_json: {},
      nats_host_port: 40000,
      idle_timeout_minutes: 0,
      max_duration_minutes: 0,
      created_at: '2026-01-01T00:00:00.000Z',
      last_activity_at: '2026-01-01T00:00:00.000Z',
    });
    h.db.prepare("UPDATE sandboxes SET state = 'bogus' WHERE id = ?").run(id);
    const res = await get(h, `/v1/sandboxes/${id}`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: 'internal', message: 'Internal error' } });
  });

  it('treats a stray SyntaxError as a logged internal error', async () => {
    const h = makeThrowingApp(new SyntaxError('Unexpected token s3cr3t-VALUE'));
    const res = await get(h, '/v1/boom');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { code: 'internal', message: 'Internal error' } });
    const logs = h.capturedLogs.join('');
    expect(logs).toContain('unhandled error');
    expect(logs).toContain('"error_name":"SyntaxError"');
    expect(logs).not.toContain('s3cr3t-VALUE');
  });

  it('logs only method, route pattern, status and duration', async () => {
    const h = makeDeps();
    await get(h, '/v1/sandboxes/acme.some-id?token=s3cr3t-VALUE');
    const entry = JSON.parse(h.capturedLogs.filter(line => line.includes('"request"'))[0] ?? '{}');
    expect(entry).toMatchObject({ method: 'GET', route: '/v1/sandboxes/:id', status: 404 });
    expect(typeof entry.duration_ms).toBe('number');
    expect(h.capturedLogs.join('')).not.toContain('some-id');
    expect(h.capturedLogs.join('')).not.toContain('s3cr3t-VALUE');
  });

  it('logs unmatched requests without the raw path', async () => {
    const h = makeDeps();
    await get(h, '/v1/secret-path-xyz');
    const entry = JSON.parse(h.capturedLogs.filter(line => line.includes('"request"'))[0] ?? '{}');
    expect(entry).toMatchObject({ route: '<unmatched>', status: 404 });
    expect(h.capturedLogs.join('')).not.toContain('secret-path-xyz');
  });
});
