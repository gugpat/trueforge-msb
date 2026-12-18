import type { Hono } from 'hono';
import { BuildSchema, ErrorResponseSchema } from '../../src/api/schemas';
import { makeDeps, TEST_API_KEY, type TestHarness } from '../helpers';

function authed(app: Hono, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method,
      headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

const REF = 'trueforge-0b6c1f1e-1111-4222-8333-444455556666';

function buildBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { tenant: 'acme', image_uri: 'docker.io/library/node:22', build_script: 'npm ci', ...overrides };
}

function postBuild(h: TestHarness, ref = REF, overrides: Record<string, unknown> = {}): Promise<Response> {
  return authed(h.app, 'POST', `/v1/environments/${ref}/build`, buildBody(overrides));
}

async function statusOf(res: Response): Promise<string> {
  return BuildSchema.parse(await res.json()).status;
}

async function errorCode(res: Response): Promise<string> {
  return ErrorResponseSchema.parse(await res.json()).error.code;
}

function getBuild(h: TestHarness, ref = REF): Promise<Response> {
  return authed(h.app, 'GET', `/v1/environments/${ref}/build`);
}

// Holds buildImage open until released, so tests can observe queued/building states.
function gateBackend(h: TestHarness): { release: () => void; started: string[] } {
  const waiters: (() => void)[] = [];
  const started: string[] = [];
  const original = h.backend.buildImage.bind(h.backend);
  h.backend.buildImage = async params => {
    started.push(params.image);
    await new Promise<void>(resolve => waiters.push(resolve));
    return original(params);
  };
  return { started, release: () => waiters.shift()?.() };
}

describe('environment build routes', () => {
  it('queues a build as pending and finishes as ready', async () => {
    const h = makeDeps();
    const res = await postBuild(h);
    expect(res.status).toBe(202);
    expect(BuildSchema.strict().parse(await res.json())).toEqual({ build_ref: REF, status: 'pending', reason: null });

    await h.deps.builds.drain();
    const got = await getBuild(h);
    expect(got.status).toBe(200);
    expect(BuildSchema.strict().parse(await got.json())).toEqual({ build_ref: REF, status: 'ready', reason: null });
    expect(h.backend.builds).toEqual([`msb-gateway/${REF}`]);
    expect(h.store.getBuild(REF)).toMatchObject({
      tenant: 'acme',
      image: `msb-gateway/${REF}`,
      entrypoint_json: ['/usr/bin/supervisord', '-n'],
      reason: null,
    });
  });

  it('runs exactly one build for two concurrent POSTs of the same build_ref', async () => {
    const h = makeDeps();
    const [a, b] = await Promise.all([postBuild(h), postBuild(h)]);
    expect([a.status, b.status]).toEqual([202, 202]);
    await h.deps.builds.drain();
    expect(h.backend.builds).toHaveLength(1);
  });

  it('returns the current status for a repeat POST while building or ready without a second build', async () => {
    const h = makeDeps();
    const gate = gateBackend(h);
    await postBuild(h);
    await waitUntil(() => gate.started.length === 1);
    const during = await postBuild(h);
    expect(await statusOf(during)).toBe('building');
    gate.release();
    await h.deps.builds.drain();
    const after = await postBuild(h);
    expect(await statusOf(after)).toBe('ready');
    await h.deps.builds.drain();
    expect(h.backend.builds).toHaveLength(1);
  });

  it('builds sequentially (concurrency 1); later builds stay pending', async () => {
    const h = makeDeps();
    const gate = gateBackend(h);
    await postBuild(h, 'ref-a');
    await postBuild(h, 'ref-b');
    await waitUntil(() => gate.started.length === 1);
    expect(await statusOf(await getBuild(h, 'ref-a'))).toBe('building');
    expect(await statusOf(await getBuild(h, 'ref-b'))).toBe('pending');
    gate.release();
    await waitUntil(() => gate.started.length === 2);
    gate.release();
    await h.deps.builds.drain();
    expect(h.backend.builds).toEqual(['msb-gateway/ref-a', 'msb-gateway/ref-b']);
  });

  it('marks a failed build with the backend message and rebuilds on a new POST', async () => {
    const h = makeDeps();
    h.backend.failNextBuild('boom');
    await postBuild(h);
    await h.deps.builds.drain();
    expect(BuildSchema.parse(await (await getBuild(h)).json())).toEqual({
      build_ref: REF,
      status: 'failed',
      reason: 'boom',
    });

    const again = await postBuild(h, REF, { image_uri: 'docker.io/library/node:24', build_script: null });
    expect(await statusOf(again)).toBe('pending');
    expect(h.store.getBuild(REF)).toMatchObject({ image_uri: 'docker.io/library/node:24', build_script: null });
    await h.deps.builds.drain();
    expect(BuildSchema.parse(await (await getBuild(h)).json())).toEqual({
      build_ref: REF,
      status: 'ready',
      reason: null,
    });
    expect(h.backend.builds).toHaveLength(1);
  });

  it('truncates the failure reason to 2000 characters', async () => {
    const h = makeDeps();
    h.backend.failNextBuild('x'.repeat(5000));
    await postBuild(h);
    await h.deps.builds.drain();
    expect(h.store.getBuild(REF)?.reason).toBe('x'.repeat(2000));
  });

  it('keeps processing the queue after a failing build and logs no reason or script', async () => {
    const h = makeDeps();
    h.backend.failNextBuild('super-secret-reason');
    await postBuild(h, 'ref-a', { build_script: 'echo TOPSECRET' });
    await postBuild(h, 'ref-b');
    await h.deps.builds.drain();
    expect(h.store.getBuild('ref-a')?.status).toBe('failed');
    expect(h.store.getBuild('ref-b')?.status).toBe('ready');
    const logs = h.capturedLogs.join('\n');
    expect(logs).not.toContain('super-secret-reason');
    expect(logs).not.toContain('TOPSECRET');
  });

  it('answers 404 for a build_ref owned by another tenant and leaves it untouched', async () => {
    const h = makeDeps();
    await postBuild(h);
    await h.deps.builds.drain();
    const res = await postBuild(h, REF, { tenant: 'other', image_uri: 'evil' });
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('not_found');
    expect(h.store.getBuild(REF)).toMatchObject({ tenant: 'acme', image_uri: 'docker.io/library/node:22' });
  });

  it('answers 404 for an unknown build on GET', async () => {
    const h = makeDeps();
    const res = await getBuild(h, 'nope');
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('not_found');
  });

  it('rejects invalid build_ref, tenant, and body with 400', async () => {
    const h = makeDeps();
    expect((await postBuild(h, 'bad%20ref')).status).toBe(400);
    expect((await postBuild(h, 'a'.repeat(129))).status).toBe(400);
    expect((await getBuild(h, 'bad%20ref')).status).toBe(400);
    expect((await postBuild(h, REF, { tenant: 'Not Valid' })).status).toBe(400);
    expect((await postBuild(h, REF, { image_uri: '' })).status).toBe(400);
    for (const image_uri of [
      'msb-gateway/other.env',
      'docker.io/msb-gateway/x',
      'index.docker.io/msb-gateway/x:latest',
    ]) {
      const res = await postBuild(h, REF, { image_uri });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('validation');
    }
    const bad = await authed(h.app, 'POST', `/v1/environments/${REF}/build`, { tenant: 'acme' });
    expect(bad.status).toBe(400);
  });

  it('requires the bearer token', async () => {
    const h = makeDeps();
    const res = await h.app.request(`/v1/environments/${REF}/build`);
    expect(res.status).toBe(401);
  });

  it('fails building and pending rows on restart, leaving ready and failed rows alone', () => {
    const h = makeDeps();
    const base = { tenant: 'acme', image_uri: 'i', build_script: null, image: null, entrypoint_json: null };
    const at = '2026-01-01T00:00:00.000Z';
    h.store.upsertBuild({ ...base, build_ref: 'b', status: 'building', reason: null, updated_at: at });
    h.store.upsertBuild({ ...base, build_ref: 'p', status: 'pending', reason: null, updated_at: at });
    h.store.upsertBuild({ ...base, build_ref: 'r', status: 'ready', reason: null, updated_at: at });
    h.store.upsertBuild({ ...base, build_ref: 'f', status: 'failed', reason: 'old', updated_at: at });
    expect(h.deps.builds.failInterruptedBuilds()).toBe(2);
    expect(h.store.getBuild('b')).toMatchObject({ status: 'failed', reason: 'Gateway restarted during build' });
    expect(h.store.getBuild('p')).toMatchObject({ status: 'failed', reason: 'Gateway restarted during build' });
    expect(h.store.getBuild('r')?.status).toBe('ready');
    expect(h.store.getBuild('f')?.reason).toBe('old');
  });
});

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(condition()).toBe(true);
}
