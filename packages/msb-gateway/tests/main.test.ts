import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { CreateSandboxResponseSchema, HealthSchema, NatsTokenResponseSchema } from '../src/api/schemas';
import { BoxliteBackend } from '../src/backend/BoxliteBackend';
import { FakeSandboxBackend } from '../src/backend/FakeSandboxBackend';
import { SdkMicrosandboxBackend } from '../src/backend/SdkMicrosandboxBackend';
import { loadConfig } from '../src/config';
import { createCaptureTransport, createLogger } from '../src/logging';
import { createBackend, describeStartupError, startGateway, type Gateway } from '../src/main';
import { openStateDb } from '../src/state/db';
import { StateStore } from '../src/state/StateStore';
import { TEST_API_KEY } from './helpers';

const CERT_FILE = join(__dirname, 'fixtures', 'test-only-cert.pem');
const KEY_FILE = join(__dirname, 'fixtures', 'test-only-key.pem');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const MINUTE = 60_000;

let dir: string;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'msb-gateway-main-'));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  rmSync(dir, { recursive: true, force: true });
});

function envFor(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    MSB_GATEWAY_API_KEY: TEST_API_KEY,
    MSB_GATEWAY_PUBLIC_URL: 'https://msb.lan:8443',
    MSB_GATEWAY_STATE_DB: join(dir, 'state.db'),
    MSB_GATEWAY_BACKEND: 'fake',
    MSB_GATEWAY_NATS_PORT_RANGE: '40000-40999',
    MSB_GATEWAY_LISTEN_HOST: '127.0.0.1',
    MSB_GATEWAY_PORT: '1',
    ...overrides,
  };
}

async function start({
  env,
  backend = new FakeSandboxBackend(),
  clock,
  stopSandboxesOnClose = false,
}: {
  env?: Record<string, string>;
  backend?: FakeSandboxBackend;
  clock?: () => Date;
  stopSandboxesOnClose?: boolean;
} = {}): Promise<{ gateway: Gateway; logs: string[]; backend: FakeSandboxBackend }> {
  const logs: string[] = [];
  const gateway = await startGateway({
    config: loadConfig(envFor(env)),
    backend,
    logger: createLogger({ transports: [createCaptureTransport(logs)] }),
    ...(clock === undefined ? {} : { clock }),
    listenPort: 0,
    stopSandboxesOnClose,
  });
  cleanups.push(() => gateway.close());
  return { gateway, logs, backend };
}

function seedBuild(path: string, status: 'ready' | 'building' | 'pending'): void {
  const db = openStateDb(path);
  new StateStore(db).upsertBuild({
    build_ref: `acme.${status}`,
    tenant: 'acme',
    image_uri: 'docker.io/library/alpine',
    build_script: null,
    status,
    reason: null,
    image: status === 'ready' ? 'msb/acme.ready' : null,
    entrypoint_json: status === 'ready' ? ['/bin/true'] : null,
    updated_at: '2026-01-01T00:00:00.000Z',
  });
  db.close();
}

function seedSandboxRow({ path, id, port }: { path: string; id: string; port: number }): void {
  const db = openStateDb(path);
  new StateStore(db).insertSandbox({
    id,
    tenant: 'acme',
    image: 'msb/acme.ready',
    build_ref: 'acme.ready',
    state: 'running',
    entrypoint_json: ['/bin/true'],
    spec_json: {},
    nats_host_port: port,
    idle_timeout_minutes: 0,
    max_duration_minutes: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    last_activity_at: '2026-01-01T00:00:00.000Z',
  });
  db.close();
}

function httpsGet({ url, ca }: { url: string; ca: Buffer }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    // The test certificate is trusted as its own CA; verification stays on.
    const req = httpsRequest(url, { ca, agent: false }, res => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const authed = (init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json', Connection: 'close' },
});

describe('startGateway', () => {
  it('serves /healthz over plain HTTP and warns about missing TLS without paths', async () => {
    const { gateway, logs } = await start();
    expect(gateway.url.startsWith('http://127.0.0.1:')).toBe(true);
    const res = await fetch(`${gateway.url}/healthz`, { headers: { Connection: 'close' } });
    expect(res.status).toBe(200);
    expect(HealthSchema.parse(await res.json()).status).toBe('ok');
    expect(logs.some(line => line.includes('no TLS'))).toBe(true);
    expect(logs.join('')).not.toContain(dir);
  });

  it('serves /healthz over HTTPS when cert and key are configured', async () => {
    const { gateway, logs } = await start({
      env: { MSB_GATEWAY_TLS_CERT_FILE: CERT_FILE, MSB_GATEWAY_TLS_KEY_FILE: KEY_FILE },
    });
    expect(gateway.url.startsWith('https://127.0.0.1:')).toBe(true);
    const res = await httpsGet({ url: `${gateway.url}/healthz`, ca: readFileSync(CERT_FILE) });
    expect(res.status).toBe(200);
    expect(HealthSchema.parse(JSON.parse(res.body)).status).toBe('ok');
    expect(logs.some(line => line.includes('no TLS'))).toBe(false);
    expect(logs.join('')).not.toContain('test-only-key');
  });

  it('reconciles rows with the backend at boot, before serving requests', async () => {
    const path = join(dir, 'state.db');
    const vanished = 'acme.00000000-0000-4000-8000-000000000001';
    const kept = 'acme.00000000-0000-4000-8000-000000000002';
    seedSandboxRow({ path, id: vanished, port: 40000 });
    seedSandboxRow({ path, id: kept, port: 40001 });
    const backend = new FakeSandboxBackend();
    await backend.createSandbox({
      name: kept,
      image: 'msb/acme.ready',
      cpu: 1,
      memory_mib: 1024,
      disk_gib: 1,
      env: {},
      network: { mode: 'none' },
      secrets: [],
      nats_publish: { host_ip: '127.0.0.1', host_port: 40001, guest_port: 4444 },
    });
    const { gateway } = await start({ backend });
    expect((await fetch(`${gateway.url}/v1/sandboxes/${vanished}`, authed())).status).toBe(404);
    expect((await fetch(`${gateway.url}/v1/sandboxes/${kept}`, authed())).status).toBe(200);
  });

  it('starts anyway when list() fails at boot, logging the error name only', async () => {
    const path = join(dir, 'state.db');
    const id = 'acme.00000000-0000-4000-8000-000000000001';
    seedSandboxRow({ path, id, port: 40000 });
    const backend = new FakeSandboxBackend();
    backend.list = () => Promise.reject(new TypeError('list detail'));
    const { gateway, logs } = await start({ backend });
    expect((await fetch(`${gateway.url}/v1/sandboxes/${id}`, authed())).status).toBe(200);
    expect(logs.join('')).toContain('TypeError');
    expect(logs.join('')).not.toContain('list detail');
  });

  it('marks building and pending builds failed at boot, leaving ready ones', async () => {
    const path = join(dir, 'state.db');
    seedBuild(path, 'building');
    seedBuild(path, 'pending');
    seedBuild(path, 'ready');
    const { gateway, logs } = await start();
    const statuses: Record<string, string> = {};
    for (const status of ['building', 'pending', 'ready']) {
      const res = await fetch(`${gateway.url}/v1/environments/acme.${status}/build`, authed());
      statuses[status] = statusOf(await res.json());
    }
    expect(statuses).toEqual({ building: 'failed', pending: 'failed', ready: 'ready' });
    expect(logs.some(line => line.includes('"count":2'))).toBe(true);
  });

  it('releases the database when the TLS files cannot be read', async () => {
    const env = envFor({
      MSB_GATEWAY_TLS_CERT_FILE: join(dir, 'missing-cert.pem'),
      MSB_GATEWAY_TLS_KEY_FILE: join(dir, 'missing-key.pem'),
    });
    await expect(
      startGateway({
        config: loadConfig(env),
        backend: new FakeSandboxBackend(),
        logger: createLogger({ transports: [] }),
      }),
    ).rejects.toThrow();
    // A still-open handle would keep the file locked on Windows; reopening proves nothing else holds it.
    openStateDb(join(dir, 'state.db')).close();
  });

  it('close() is idempotent and releases the port', async () => {
    const { gateway } = await start();
    await gateway.close();
    await gateway.close();
    await expect(fetch(`${gateway.url}/healthz`)).rejects.toThrow();
  });

  it('close() terminates open websockets and idle connections', async () => {
    const fakeNats = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(fakeNats, 'listening');
    cleanups.push(
      () =>
        new Promise(resolve => {
          for (const client of fakeNats.clients) {
            client.terminate();
          }
          fakeNats.close(() => resolve());
        }),
    );
    const address = fakeNats.address();
    if (address === null || typeof address === 'string') {
      throw new Error('unexpected pipe address');
    }
    const natsPort = String(address.port);
    seedReadyBuild(dir);
    const { gateway } = await start({ env: { MSB_GATEWAY_NATS_PORT_RANGE: `${natsPort}-${natsPort}` } });
    const create = await fetch(
      `${gateway.url}/v1/sandboxes`,
      authed({ method: 'POST', body: JSON.stringify(CREATE_BODY) }),
    );
    const { sandbox_id } = CreateSandboxResponseSchema.parse(await create.json());
    const tokenRes = await fetch(`${gateway.url}/v1/sandboxes/${sandbox_id}/nats-token`, authed({ method: 'POST' }));
    const { url } = NatsTokenResponseSchema.parse(await tokenRes.json());
    const { pathname, search } = new URL(url);
    const ws = new WebSocket(`ws://${gateway.url.slice('http://'.length)}${pathname}${search}`);
    await once(ws, 'open');
    const closed = once(ws, 'close');
    await gateway.close();
    await closed;
  });

  it('shares activity tracking with the reaper: a busy sandbox is not idle-stopped', async () => {
    seedReadyBuild(dir);
    const clock = { now: T0 };
    const { gateway, backend } = await start({
      env: { MSB_GATEWAY_REAPER_INTERVAL_SECONDS: '1' },
      clock: () => new Date(clock.now),
    });
    const create = async (): Promise<string> => {
      const res = await fetch(
        `${gateway.url}/v1/sandboxes`,
        authed({ method: 'POST', body: JSON.stringify(CREATE_BODY) }),
      );
      return CreateSandboxResponseSchema.parse(await res.json()).sandbox_id;
    };
    const busy = await create();
    const idle = await create();

    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const enteredExec = new Promise<void>(resolve => {
      entered = resolve;
    });
    backend.execHandler = () =>
      new Promise(resolve => {
        entered();
        release = () => {
          resolve({ exit_code: 0, output: '', timed_out: false });
        };
      });
    const exec = fetch(
      `${gateway.url}/v1/sandboxes/${busy}/exec`,
      authed({
        method: 'POST',
        body: JSON.stringify({ command: 'sleep', cwd: null, env: {}, timeout_seconds: 30 }),
      }),
    );
    await enteredExec;

    clock.now = T0 + 60 * MINUTE;
    // The idle sandbox proves a tick ran; the busy one must have survived the same tick.
    for (let i = 0; i < 60 && backend.sandboxes.get(idle)?.state !== 'stopped'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(backend.sandboxes.get(idle)?.state).toBe('stopped');
    expect(backend.sandboxes.get(busy)?.state).toBe('running');

    release();
    expect((await exec).status).toBe(200);
  });
});

describe('createBackend', () => {
  const logger = createLogger({ transports: [] });

  it('selects the fake backend', () => {
    expect(createBackend(loadConfig(envFor({ MSB_GATEWAY_BACKEND: 'fake' })), { logger })).toBeInstanceOf(
      FakeSandboxBackend,
    );
  });

  it('selects the SDK backend without any I/O in the constructor', () => {
    expect(
      createBackend(loadConfig(envFor({ MSB_GATEWAY_BACKEND: 'microsandbox', MSB_HOME: '/srv/msb' })), { logger }),
    ).toBeInstanceOf(SdkMicrosandboxBackend);
  });

  it('selects the boxlite backend without loading the SDK or any I/O in the constructor', () => {
    const config = loadConfig(envFor({ MSB_GATEWAY_BACKEND: 'boxlite', MSB_GATEWAY_BOXLITE_HOME: '/srv/bl' }));
    expect(createBackend(config, { logger })).toBeInstanceOf(BoxliteBackend);
  });

  it('refuses the SDK backend without a microsandbox home, naming the variables only', () => {
    expect(() => createBackend(loadConfig(envFor({ MSB_GATEWAY_BACKEND: 'microsandbox' })), { logger })).toThrow(
      'MSB_HOME or HOME must be set for the microsandbox backend',
    );
  });
});

describe('bounded shutdown', () => {
  const EXEC_BODY = JSON.stringify({ command: 'sleep', cwd: null, env: {}, timeout_seconds: 30 });

  async function startWithSandbox(
    env: Record<string, string> = {},
    stopSandboxesOnClose = false,
  ): Promise<{ gateway: Gateway; backend: FakeSandboxBackend; sandboxId: string }> {
    seedReadyBuild(dir);
    const { gateway, backend } = await start({ env, stopSandboxesOnClose });
    const res = await fetch(
      `${gateway.url}/v1/sandboxes`,
      authed({ method: 'POST', body: JSON.stringify(CREATE_BODY) }),
    );
    return { gateway, backend, sandboxId: CreateSandboxResponseSchema.parse(await res.json()).sandbox_id };
  }

  it('close waits for an in-flight exec up to the timeout', async () => {
    const { gateway, backend, sandboxId } = await startWithSandbox();
    let entered: () => void = () => undefined;
    const enteredExec = new Promise<void>(resolve => {
      entered = resolve;
    });
    backend.execHandler = async () => {
      entered();
      await new Promise(resolve => setTimeout(resolve, 500));
      return { exit_code: 0, output: 'done', timed_out: false };
    };
    const exec = fetch(`${gateway.url}/v1/sandboxes/${sandboxId}/exec`, authed({ method: 'POST', body: EXEC_BODY }));
    await enteredExec;
    const started = Date.now();
    await gateway.close();
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    const response = await exec;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ output: 'done' });
  });

  it('close leaves sandboxes running by default', async () => {
    const { gateway, backend, sandboxId } = await startWithSandbox();
    await gateway.close();
    expect(await backend.state(sandboxId)).toBe('running');
  });

  it('close stops running sandboxes when asked to', async () => {
    const { gateway, backend, sandboxId } = await startWithSandbox({}, true);
    await gateway.close();
    expect(await backend.state(sandboxId)).toBe('stopped');
  });

  it('close still finishes when stopping a sandbox fails', async () => {
    const { gateway, backend, sandboxId } = await startWithSandbox({}, true);
    backend.stop = () => Promise.reject(new Error('stop failed'));
    await gateway.close();
    expect(await backend.state(sandboxId)).toBe('running');
  });

  it('close stops boxes only after in-flight requests have finished', async () => {
    const { gateway, backend, sandboxId } = await startWithSandbox({}, true);
    const events: string[] = [];
    let entered: () => void = () => undefined;
    const enteredExec = new Promise<void>(resolve => {
      entered = resolve;
    });
    backend.execHandler = async () => {
      entered();
      await new Promise(resolve => setTimeout(resolve, 300));
      events.push('exec done');
      return { exit_code: 0, output: 'done', timed_out: false };
    };
    const stop = backend.stop.bind(backend);
    backend.stop = name => {
      events.push('stop');
      return stop(name);
    };
    const exec = fetch(`${gateway.url}/v1/sandboxes/${sandboxId}/exec`, authed({ method: 'POST', body: EXEC_BODY }));
    await enteredExec;
    await gateway.close();
    await exec;
    expect(events).toEqual(['exec done', 'stop']);
  });

  it('close still finishes when listing sandboxes fails, logging the error name only', async () => {
    const { gateway, backend, logs } = await start({ stopSandboxesOnClose: true });
    backend.list = () => Promise.reject(new TypeError('list detail'));
    await gateway.close();
    expect(logs.join('')).toContain('listing sandboxes at shutdown failed');
    expect(logs.join('')).not.toContain('list detail');
  });

  it('close gives up after the timeout', async () => {
    const { gateway, backend, sandboxId } = await startWithSandbox({ MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS: '1' });
    let entered: () => void = () => undefined;
    const enteredExec = new Promise<void>(resolve => {
      entered = resolve;
    });
    backend.execHandler = () => {
      entered();
      return new Promise(() => undefined);
    };
    const exec = fetch(
      `${gateway.url}/v1/sandboxes/${sandboxId}/exec`,
      authed({ method: 'POST', body: EXEC_BODY }),
    ).catch(() => undefined);
    await enteredExec;
    const started = Date.now();
    await gateway.close();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThanOrEqual(5000);
    await exec;
  });
});

describe('startup errors and shutdown ordering', () => {
  it('does not leak TLS file paths in the startup error', async () => {
    const env = envFor({
      MSB_GATEWAY_TLS_CERT_FILE: join(dir, 'secret-dir', 'cert.pem'),
      MSB_GATEWAY_TLS_KEY_FILE: join(dir, 'secret-dir', 'key.pem'),
    });
    const error: unknown = await startGateway({
      config: loadConfig(env),
      backend: new FakeSandboxBackend(),
      logger: createLogger({ transports: [] }),
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    if (!(error instanceof Error)) {
      throw new Error('expected startGateway to reject');
    }
    expect(error.message).toBe('cannot read TLS certificate/key files');
    expect(error.cause).toMatchObject({ code: 'ENOENT' });
    expect(describeStartupError(error)).not.toContain('secret-dir');
  });

  it('reports a fixed message when the port cannot be bound', async () => {
    const blocker = createServer();
    blocker.listen(0, '127.0.0.1');
    await once(blocker, 'listening');
    cleanups.push(
      () =>
        new Promise(resolve => {
          blocker.close(() => resolve());
        }),
    );
    const address = blocker.address();
    if (address === null || typeof address === 'string') {
      throw new Error('unexpected address');
    }
    const error: unknown = await startGateway({
      config: loadConfig(envFor()),
      backend: new FakeSandboxBackend(),
      logger: createLogger({ transports: [] }),
      listenPort: address.port,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(describeStartupError(error)).toBe('cannot listen on configured host/port');
  });

  it('describeStartupError only passes through config errors and fixed messages', () => {
    expect(describeStartupError(new Error("ENOENT: no such file '/etc/x/key.pem'"))).toBe('startup failed (Error)');
    expect(describeStartupError('boom')).toBe('startup failed (unknown)');
    expect(describeStartupError(new Error('Invalid gateway configuration: MSB_GATEWAY_PORT'))).toBe(
      'Invalid gateway configuration: MSB_GATEWAY_PORT',
    );
  });

  it('close() waits for a tick that outlives it, closes the db afterwards and stops the reaper', async () => {
    seedReadyBuild(dir);
    const backend = new FakeSandboxBackend();
    const orphan = 'acme.00000000-0000-4000-8000-0000000000ff';
    // An orphan VM: the tick touches the database after list() returns.
    await backend.createSandbox({
      name: orphan,
      image: 'msb/acme.ready',
      cpu: 1,
      memory_mib: 1024,
      disk_gib: 1,
      env: {},
      network: { mode: 'none' },
      secrets: [],
      nats_publish: { host_ip: '127.0.0.1', host_port: 40000, guest_port: 4444 },
    });
    let listCalls = 0;
    let releaseList: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releaseList = resolve;
    });
    const originalList = backend.list.bind(backend);
    backend.list = async () => {
      listCalls += 1;
      // Call 1 is the boot reconciliation; call 2 belongs to the first tick.
      if (listCalls === 2) {
        await gate;
      }
      return originalList();
    };
    const { gateway, logs } = await start({ env: { MSB_GATEWAY_REAPER_INTERVAL_SECONDS: '1' }, backend });
    for (let i = 0; i < 40 && listCalls < 2; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(listCalls).toBe(2);

    let closed = false;
    const closing = gateway.close().then(() => {
      closed = true;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(closed).toBe(false);

    releaseList();
    await closing;
    // A tick finishing on a closed database would log a failure instead of removing the orphan.
    expect(backend.sandboxes.has(orphan)).toBe(false);
    expect(logs.some(line => line.includes('reaper tick failed'))).toBe(false);

    const callsAtClose = listCalls;
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(listCalls).toBe(callsAtClose);
  });

  it('skips interval firings while a tick is still running', async () => {
    seedReadyBuild(dir);
    const backend = new FakeSandboxBackend();
    let listCalls = 0;
    let releaseList: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      releaseList = resolve;
    });
    const originalList = backend.list.bind(backend);
    backend.list = async () => {
      listCalls += 1;
      // Call 1 is the boot reconciliation; every tick after that hangs.
      if (listCalls > 1) {
        await gate;
      }
      return originalList();
    };
    const { gateway } = await start({ env: { MSB_GATEWAY_REAPER_INTERVAL_SECONDS: '1' }, backend });
    await new Promise(resolve => setTimeout(resolve, 2500));
    expect(listCalls).toBe(2);
    releaseList();
    await gateway.close();
  });
});

function statusOf(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'status' in body && typeof body.status === 'string') {
    return body.status;
  }
  throw new Error('no status in body');
}

function seedReadyBuild(directory: string): void {
  seedBuild(join(directory, 'state.db'), 'ready');
}

const CREATE_BODY = {
  tenant: 'acme',
  build_ref: 'acme.ready',
  resources: { cpu: 1, memory_gib: 1, disk_gib: 1 },
  environment_variables: {},
  network: { block_all: false, allow_domains: [] },
  mounted_secrets: {},
  idle_timeout_minutes: 30,
  max_duration_minutes: 240,
};
