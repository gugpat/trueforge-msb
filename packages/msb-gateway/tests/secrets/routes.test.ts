import type { Hono } from 'hono';
import { CreateSandboxResponseSchema, SecretRefSchema, type CreateSandboxRequest } from '../../src/api/schemas';
import { makeDeps, TEST_API_KEY } from '../helpers';

const VALUE = 's3cr3t-VALUE';

function authed(app: Hono, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method,
      headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function createSecretBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { tenant: 'acme', name: 'github-token', value: VALUE, hosts: ['api.github.com'], ...overrides };
}

async function createSecret(app: Hono, overrides: Record<string, unknown> = {}) {
  const res = await authed(app, 'POST', '/v1/secrets', createSecretBody(overrides));
  return { res, json: await res.json() };
}

describe('secret routes', () => {
  it('creates a secret and returns only id and name', async () => {
    const h = makeDeps();
    const { res, json } = await createSecret(h.app);
    expect(res.status).toBe(201);
    const ref = SecretRefSchema.strict().parse(json);
    expect(ref.id).toMatch(/^acme\.[0-9a-f-]{36}$/);
    expect(ref.name).toBe('github-token');
    expect(h.store.getSecret(ref.id)).toMatchObject({ value: VALUE, hosts_json: ['api.github.com'] });
  });

  it('rejects a duplicate name within the tenant but allows it in another tenant', async () => {
    const h = makeDeps();
    await createSecret(h.app);
    const dup = await createSecret(h.app);
    expect(dup.res.status).toBe(409);
    expect(dup.json).toEqual({ error: { code: 'conflict', message: expect.any(String) } });
    const other = await createSecret(h.app, { tenant: 'other' });
    expect(other.res.status).toBe(201);
  });

  it('rejects empty hosts on create', async () => {
    const { res } = await createSecret(makeDeps().app, { hosts: [] });
    expect(res.status).toBe(400);
  });

  it('patches hosts without changing the value when value is omitted', async () => {
    const h = makeDeps();
    const { json } = await createSecret(h.app);
    const { id } = SecretRefSchema.parse(json);
    const res = await authed(h.app, 'PATCH', `/v1/secrets/${id}`, { hosts: ['example.com'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, name: 'github-token' });
    expect(h.store.getSecret(id)).toMatchObject({ value: VALUE, hosts_json: ['example.com'] });
  });

  it('rotates the value when value is given', async () => {
    const h = makeDeps();
    const { id } = SecretRefSchema.parse((await createSecret(h.app)).json);
    await authed(h.app, 'PATCH', `/v1/secrets/${id}`, { hosts: ['example.com'], value: 'rotated' });
    expect(h.store.getSecret(id)?.value).toBe('rotated');
  });

  it('rejects empty hosts on patch', async () => {
    const h = makeDeps();
    const { id } = SecretRefSchema.parse((await createSecret(h.app)).json);
    const res = await authed(h.app, 'PATCH', `/v1/secrets/${id}`, { hosts: [] });
    expect(res.status).toBe(400);
  });

  it('returns 404 for unknown ids on patch and delete', async () => {
    const h = makeDeps();
    const patch = await authed(h.app, 'PATCH', '/v1/secrets/acme.unknown', { hosts: ['x.com'] });
    expect(patch.status).toBe(404);
    expect(await patch.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } });
    expect((await authed(h.app, 'DELETE', '/v1/secrets/acme.unknown')).status).toBe(404);
  });

  it('deletes a secret', async () => {
    const h = makeDeps();
    const { id } = SecretRefSchema.parse((await createSecret(h.app)).json);
    const res = await authed(h.app, 'DELETE', `/v1/secrets/${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(h.store.getSecret(id)).toBeUndefined();
  });

  it('exposes no GET that could return a value', async () => {
    const h = makeDeps();
    const { id } = SecretRefSchema.parse((await createSecret(h.app)).json);
    expect((await authed(h.app, 'GET', `/v1/secrets/${id}`)).status).toBe(404);
    expect((await authed(h.app, 'GET', '/v1/secrets')).status).toBe(404);
  });

  it('requires the bearer token', async () => {
    const res = await makeDeps().app.request('/v1/secrets', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
  });

  it('does not change existing sandboxes when a secret is rotated or deleted', async () => {
    const h = makeDeps();
    h.store.upsertBuild({
      build_ref: 'acme.env1',
      tenant: 'acme',
      image_uri: 'docker.io/library/alpine',
      build_script: null,
      status: 'ready',
      reason: null,
      image: 'msb/acme.env1',
      entrypoint_json: ['/bin/true'],
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    const { id } = SecretRefSchema.parse((await createSecret(h.app)).json);
    const request: CreateSandboxRequest = {
      tenant: 'acme',
      build_ref: 'acme.env1',
      resources: { cpu: 1, memory_gib: 1, disk_gib: 1 },
      environment_variables: {},
      network: { block_all: false, allow_domains: [] },
      mounted_secrets: { GH_TOKEN: 'github-token' },
      idle_timeout_minutes: 30,
      max_duration_minutes: 240,
    };
    const created = await authed(h.app, 'POST', '/v1/sandboxes', request);
    const sandboxId = CreateSandboxResponseSchema.parse(await created.json()).sandbox_id;
    await authed(h.app, 'PATCH', `/v1/secrets/${id}`, { hosts: ['x.com'], value: 'rotated' });
    await authed(h.app, 'DELETE', `/v1/secrets/${id}`);
    expect(h.backend.sandboxes.get(sandboxId)?.spec.secrets).toEqual([
      { env: 'GH_TOKEN', value: VALUE, hosts: ['api.github.com'] },
    ]);
  });

  it('never writes a secret value to logs or responses', async () => {
    const h = makeDeps();
    h.store.upsertBuild({
      build_ref: 'acme.env1',
      tenant: 'acme',
      image_uri: 'docker.io/library/alpine',
      build_script: null,
      status: 'ready',
      reason: null,
      image: 'msb/acme.env1',
      entrypoint_json: ['/bin/true'],
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    const bodies: string[] = [];
    const record = async (res: Promise<Response>) => {
      bodies.push(await (await res).text());
    };

    const created = await authed(h.app, 'POST', '/v1/secrets', createSecretBody());
    const bodyText = await created.text();
    bodies.push(bodyText);
    const { id } = SecretRefSchema.parse(JSON.parse(bodyText));

    await record(authed(h.app, 'POST', '/v1/secrets', createSecretBody({ name: 'x', hosts: VALUE })));
    await record(authed(h.app, 'POST', '/v1/secrets', createSecretBody({ name: 7, tenant: VALUE })));
    await record(authed(h.app, 'PATCH', `/v1/secrets/${id}`, { hosts: ['example.com'], value: `${VALUE}-2` }));
    await record(authed(h.app, 'PATCH', `/v1/secrets/${id}`, { hosts: [VALUE], value: 5, [VALUE]: VALUE }));
    await record(
      authed(h.app, 'POST', '/v1/sandboxes', {
        tenant: 'acme',
        build_ref: 'acme.env1',
        resources: { cpu: 1, memory_gib: 1, disk_gib: 1 },
        environment_variables: {},
        network: { block_all: false, allow_domains: [] },
        mounted_secrets: { GH_TOKEN: 'github-token' },
        idle_timeout_minutes: 30,
        max_duration_minutes: 240,
      }),
    );
    await record(authed(h.app, 'POST', '/v1/sandboxes', { tenant: VALUE, mounted_secrets: { A: VALUE } }));
    await record(
      Promise.resolve(
        h.app.request(`/v1/secrets?token=${VALUE}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${TEST_API_KEY}` },
          body: `{"value":"${VALUE}"`,
        }),
      ),
    );
    await record(authed(h.app, 'DELETE', `/v1/secrets/${id}`));
    await new Promise(resolve => setImmediate(resolve));

    expect(bodies.length).toBeGreaterThan(8);
    expect([...bodies, ...h.capturedLogs].join('\n')).not.toContain('s3cr3t-VALUE');
    expect(h.capturedLogs.length).toBeGreaterThan(0);
  });
});
