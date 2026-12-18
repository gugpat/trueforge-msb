import { createAdaptorServer } from '@hono/node-server';
import { once } from 'node:events';
import { createServer, Server } from 'node:http';
import { connect as netConnect } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { CreateSandboxResponseSchema, NatsTokenResponseSchema } from '../../src/api/schemas';
import { loadConfig } from '../../src/config';
import { NatsTokens } from '../../src/nats/NatsTokens';
import { attachNatsProxy } from '../../src/nats/natsProxy';
import type { SandboxRow } from '../../src/state/StateStore';
import { makeDeps, TEST_API_KEY, type TestHarness } from '../helpers';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');

interface Rig {
  h: TestHarness;
  clock: { now: number };
  fakeNats: WebSocketServer;
  upstreamSockets: WebSocket[];
  gatewayPort: number;
}

function portOf(server: Server | WebSocketServer): number {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('server is not listening on a port');
  }
  return address.port;
}

async function nextMessage(ws: WebSocket): Promise<{ data: Buffer; isBinary: boolean }> {
  const [data, isBinary] = await once(ws, 'message');
  if (!(data instanceof Buffer) || typeof isBinary !== 'boolean') {
    throw new Error('unexpected message shape');
  }
  return { data, isBinary };
}

function seedBuild(h: TestHarness): void {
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
}

function requireRow(h: TestHarness, id: string): SandboxRow {
  const row = h.store.getSandbox(id);
  if (row === undefined) {
    throw new Error(`missing row ${id}`);
  }
  return row;
}

const closers: (() => Promise<void>)[] = [];
const sockets: WebSocket[] = [];

async function setup({ greeting }: { greeting?: string } = {}): Promise<Rig> {
  const fakeNats = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(fakeNats, 'listening');
  const upstreamSockets: WebSocket[] = [];
  fakeNats.on('connection', ws => {
    upstreamSockets.push(ws);
    if (greeting !== undefined) {
      ws.send(greeting);
    }
    ws.on('message', (data: RawData, isBinary: boolean) => ws.send(data, { binary: isBinary }));
  });
  closers.push(
    () =>
      new Promise(resolve => {
        for (const client of fakeNats.clients) {
          client.terminate();
        }
        fakeNats.close(() => resolve());
      }),
  );
  const natsPort = portOf(fakeNats);

  const clock = { now: T0 };
  const h = makeDeps({
    clock: () => new Date(clock.now),
    config: loadConfig({
      MSB_GATEWAY_API_KEY: TEST_API_KEY,
      MSB_GATEWAY_PUBLIC_URL: 'https://msb.lan:8443',
      MSB_GATEWAY_STATE_DB: ':memory:',
      MSB_GATEWAY_BACKEND: 'fake',
      MSB_GATEWAY_NATS_PORT_RANGE: `${String(natsPort)}-${String(natsPort)}`,
    }),
  });
  seedBuild(h);

  const server = createAdaptorServer({ fetch: h.app.fetch, createServer });
  if (!(server instanceof Server)) {
    throw new Error('expected a plain http server');
  }
  attachNatsProxy({ server, deps: h.deps });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  closers.push(
    () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { h, clock, fakeNats, upstreamSockets, gatewayPort: portOf(server) };
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.terminate();
  }
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

async function createSandbox(rig: Rig): Promise<string> {
  const res = await rig.h.app.request('/v1/sandboxes', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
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
  return CreateSandboxResponseSchema.parse(await res.json()).sandbox_id;
}

async function tokenUrl(rig: Rig, id: string): Promise<URL> {
  const res = await rig.h.app.request(`/v1/sandboxes/${id}/nats-token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TEST_API_KEY}` },
  });
  const { url } = NatsTokenResponseSchema.parse(await res.json());
  const parsed = new URL(url);
  // The test server speaks plain ws on its own port.
  return new URL(`ws://127.0.0.1:${String(rig.gatewayPort)}${parsed.pathname}${parsed.search}`);
}

function connect(url: URL | string): WebSocket {
  const ws = new WebSocket(url);
  sockets.push(ws);
  return ws;
}

function upgradeStatus(url: URL | string): Promise<number> {
  const ws = connect(url);
  return new Promise((resolve, reject) => {
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.on('open', () => reject(new Error('upgrade unexpectedly succeeded')));
    ws.on('error', () => undefined);
  });
}

async function open(url: URL | string): Promise<WebSocket> {
  const ws = connect(url);
  await once(ws, 'open');
  return ws;
}

const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

// Raw request so tests control the request target and headers exactly.
function rawUpgrade({ port, target, headers }: { port: number; target: string; headers: string[] }) {
  const socket = netConnect(port, '127.0.0.1');
  const done = new Promise<string>((resolve, reject) => {
    let response = '';
    socket.on('error', reject);
    socket.on('data', chunk => {
      response += chunk.toString('latin1');
    });
    socket.on('close', () => {
      resolve(response);
    });
  });
  socket.write([`GET ${target} HTTP/1.1`, 'Host: gateway', ...headers, '', ''].join('\r\n'));
  return { socket, done };
}

const UPGRADE_HEADERS = ['Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13'];

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(condition()).toBe(true);
}

describe('POST /v1/sandboxes/:id/nats-token', () => {
  it('returns a wss url bound to the sandbox path and an expiry', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const res = await rig.h.app.request(`/v1/sandboxes/${id}/nats-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_API_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = NatsTokenResponseSchema.parse(await res.json());
    const url = new URL(body.url);
    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('msb.lan:8443');
    expect(url.pathname).toBe(`/v1/sandboxes/${id}/nats`);
    expect(url.searchParams.get('token')).toBeTruthy();
    expect(body.expires_at).toBe(new Date(T0 + rig.h.deps.config.nats_token_ttl_seconds * 1000).toISOString());
  });

  it('maps an http public_url to ws', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const config = { ...rig.h.deps.config, public_url: 'http://msb.lan:8080' };
    const other = makeDeps({ config, clock: rig.h.deps.clock });
    seedBuild(other);
    other.store.insertSandbox(requireRow(rig.h, id));
    const res = await other.app.request(`/v1/sandboxes/${id}/nats-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_API_KEY}` },
    });
    expect(new URL(NatsTokenResponseSchema.parse(await res.json()).url).protocol).toBe('ws:');
  });

  it('requires the bearer key and 404s for an unknown sandbox', async () => {
    const rig = await setup();
    const unauth = await rig.h.app.request('/v1/sandboxes/acme.x/nats-token', { method: 'POST' });
    expect(unauth.status).toBe(401);
    const unknown = await rig.h.app.request('/v1/sandboxes/acme.x/nats-token', {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_API_KEY}` },
    });
    expect(unknown.status).toBe(404);
  });
});

describe('attachNatsProxy', () => {
  it('echoes text and binary frames over the proxy', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const ws = await open(await tokenUrl(rig, id));

    const text = nextMessage(ws);
    ws.send('PING');
    const echoedText = await text;
    expect(echoedText.isBinary).toBe(false);
    expect(echoedText.data.toString()).toBe('PING');

    const bin = nextMessage(ws);
    ws.send(Buffer.from([0, 1, 2, 255]), { binary: true });
    const echoedBin = await bin;
    expect(echoedBin.isBinary).toBe(true);
    expect([...echoedBin.data]).toEqual([0, 1, 2, 255]);
  });

  it('rejects a missing token with 401', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    expect(await upgradeStatus(`ws://127.0.0.1:${String(rig.gatewayPort)}/v1/sandboxes/${id}/nats`)).toBe(401);
    expect(rig.upstreamSockets).toHaveLength(0);
  });

  it('rejects a token issued for another sandbox', async () => {
    const rig = await setup();
    const a = await createSandbox(rig);
    rig.h.store.insertSandbox({ ...requireRow(rig.h, a), id: 'acme.b', nats_host_port: 1 });
    const tokenForA = (await tokenUrl(rig, a)).searchParams.get('token') ?? '';
    const url = `ws://127.0.0.1:${String(rig.gatewayPort)}/v1/sandboxes/acme.b/nats?token=${encodeURIComponent(tokenForA)}`;
    expect(await upgradeStatus(url)).toBe(401);
  });

  it('rejects an expired token', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const url = await tokenUrl(rig, id);
    rig.clock.now = T0 + rig.h.deps.config.nats_token_ttl_seconds * 1000;
    expect(await upgradeStatus(url)).toBe(401);
  });

  it('answers 401 for an unknown sandbox even with a well-formed token', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const real = await tokenUrl(rig, id);
    // A validly signed token for an id that has no row.
    const { token } = new NatsTokens({ key: TEST_API_KEY, ttl_seconds: 60 }).issue({
      sandbox_id: 'acme.ghost',
      now: new Date(T0),
    });
    expect(real.searchParams.get('token')).toBeTruthy();
    expect(
      await upgradeStatus(`ws://127.0.0.1:${String(rig.gatewayPort)}/v1/sandboxes/acme.ghost/nats?token=${token}`),
    ).toBe(401);
  });

  it('answers 404 for other upgrade paths', async () => {
    const rig = await setup();
    expect(await upgradeStatus(`ws://127.0.0.1:${String(rig.gatewayPort)}/elsewhere`)).toBe(404);
  });

  it('closes the client when the upstream closes', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const ws = await open(await tokenUrl(rig, id));
    await waitFor(() => rig.upstreamSockets.length === 1);
    const closed = once(ws, 'close');
    rig.upstreamSockets[0]?.close(1000);
    await closed;
  });

  it('closes the upstream when the client closes', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const ws = await open(await tokenUrl(rig, id));
    await waitFor(() => rig.upstreamSockets.length === 1);
    const upstream = rig.upstreamSockets[0];
    if (upstream === undefined) {
      throw new Error('no upstream');
    }
    const upstreamClosed = once(upstream, 'close');
    ws.close(1000);
    await upstreamClosed;
  });

  it('marks the sandbox busy while connected and idle afterwards, touching activity', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const url = await tokenUrl(rig, id);
    rig.clock.now = T0 + 5000;
    const ws = await open(url);
    expect(rig.h.deps.activity.isBusy(id)).toBe(true);
    expect(requireRow(rig.h, id).last_activity_at).toBe(new Date(T0 + 5000).toISOString());
    rig.clock.now = T0 + 9000;
    ws.close(1000);
    await waitFor(() => !rig.h.deps.activity.isBusy(id));
    expect(requireRow(rig.h, id).last_activity_at).toBe(new Date(T0 + 9000).toISOString());
  });

  it('resumes a stopped sandbox on upgrade', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    await rig.h.backend.stop(id);
    rig.h.store.updateSandboxState({ id, state: 'stopped' });
    const ws = await open(await tokenUrl(rig, id));
    expect(rig.h.backend.sandboxes.get(id)?.started_commands).toHaveLength(2);
    expect(requireRow(rig.h, id).state).toBe('running');
    ws.close();
  });

  it('answers 502, ends activity and logs without the token when the upstream is unreachable', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const url = await tokenUrl(rig, id);
    for (const client of rig.fakeNats.clients) {
      client.terminate();
    }
    await new Promise<void>(resolve => rig.fakeNats.close(() => resolve()));
    expect(await upgradeStatus(url)).toBe(502);
    expect(rig.h.deps.activity.isBusy(id)).toBe(false);
    const logs = rig.h.capturedLogs.join('\n');
    expect(logs).toContain('error_name');
    expect(logs).not.toContain(url.searchParams.get('token') ?? 'no-token');
  });

  it('survives a malformed request target and keeps serving', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const response = await rawUpgrade({ port: rig.gatewayPort, target: '//[', headers: UPGRADE_HEADERS }).done;
    expect(response.startsWith('HTTP/1.1 400')).toBe(true);
    const ws = await open(await tokenUrl(rig, id));
    ws.close();
  });

  it('answers 400 instead of crashing when the store throws during the upgrade check', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const url = await tokenUrl(rig, id);
    jest.spyOn(rig.h.store, 'getSandbox').mockImplementation(() => {
      throw new Error('db down');
    });
    expect(await upgradeStatus(url)).toBe(400);
  });

  it('delivers frames the upstream sends right after connecting (NATS INFO)', async () => {
    const rig = await setup({ greeting: 'INFO {}' });
    const id = await createSandbox(rig);
    const ws = connect(await tokenUrl(rig, id));
    const first = nextMessage(ws);
    expect((await first).data.toString()).toBe('INFO {}');
  });

  it('rejects an upgrade without Sec-WebSocket-Key before touching the sandbox', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const url = await tokenUrl(rig, id);
    const response = await rawUpgrade({
      port: rig.gatewayPort,
      target: `${url.pathname}${url.search}`,
      headers: UPGRADE_HEADERS,
    }).done;
    expect(response.startsWith('HTTP/1.1 400')).toBe(true);
    expect(rig.h.deps.activity.isBusy(id)).toBe(false);
    expect(rig.upstreamSockets).toHaveLength(0);
  });

  it('cleans up when the client vanishes while the sandbox is resuming', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    await rig.h.backend.stop(id);
    rig.h.store.updateSandboxState({ id, state: 'stopped' });
    const url = await tokenUrl(rig, id);
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const realStart = rig.h.backend.start.bind(rig.h.backend);
    jest.spyOn(rig.h.backend, 'start').mockImplementation(async name => {
      await gate;
      await realStart(name);
    });
    const client = rawUpgrade({
      port: rig.gatewayPort,
      target: `${url.pathname}${url.search}`,
      headers: [...UPGRADE_HEADERS, `Sec-WebSocket-Key: ${WS_KEY}`],
    });
    await waitFor(() => rig.h.deps.activity.isBusy(id));
    client.socket.destroy();
    await client.done;
    release();
    await waitFor(() => !rig.h.deps.activity.isBusy(id));
    await waitFor(() => rig.upstreamSockets.every(ws => ws.readyState === WebSocket.CLOSED));
  });

  it('still ends activity when touching last_activity_at throws', async () => {
    const rig = await setup();
    const id = await createSandbox(rig);
    const url = await tokenUrl(rig, id);
    jest.spyOn(rig.h.store, 'touchSandbox').mockImplementation(() => {
      throw new Error('db down');
    });
    expect(await upgradeStatus(url)).toBe(502);
    await waitFor(() => !rig.h.deps.activity.isBusy(id));
    expect(rig.h.capturedLogs.join('\n')).toContain('error_name');
  });
});
