import { Image } from 'microsandbox';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BuildSchema, CreateSandboxResponseSchema, ExecResponseSchema } from '../../src/api/schemas';
import { SdkMicrosandboxBackend } from '../../src/backend/SdkMicrosandboxBackend';
import { loadConfig } from '../../src/config';
import { createBackend, startGateway, type Gateway } from '../../src/main';
import { TEST_API_KEY } from '../helpers';
import { captureLogger, eventually, requireMsbHome, requireTestImage, TEST_TENANT } from './support';

const IMAGE = requireTestImage(process.env);
const MSB_HOME = requireMsbHome(process.env);
const run = promisify(execFile);

let dir: string;
let gateway: Gateway | undefined;
const sandboxIds: string[] = [];
const images: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'msb-gateway-host-'));
});

afterEach(async () => {
  const backend = new SdkMicrosandboxBackend({
    logger: captureLogger(),
    msb_home: MSB_HOME,
    build_timeout_ms: 30 * 60_000,
    build_network: 'none',
  });
  await gateway?.close();
  gateway = undefined;
  for (const id of sandboxIds.splice(0)) {
    await backend.remove(id);
  }
  for (const image of images.splice(0)) {
    // The load registers the tag and the archive's `:latest` reference.
    for (const reference of [image, `${image}:latest`]) {
      await Image.remove(reference, { force: true }).catch(() => undefined);
    }
    await run('docker', ['rmi', '--force', image]).catch(() => undefined);
  }
  rmSync(dir, { recursive: true, force: true });
});

function start(): Promise<Gateway> {
  const config = loadConfig({
    MSB_GATEWAY_API_KEY: TEST_API_KEY,
    MSB_GATEWAY_PUBLIC_URL: 'http://127.0.0.1:8443',
    MSB_GATEWAY_STATE_DB: join(dir, 'state.db'),
    MSB_GATEWAY_BACKEND: 'microsandbox',
    MSB_GATEWAY_NATS_PORT_RANGE: '42000-42099',
    MSB_GATEWAY_LISTEN_HOST: '127.0.0.1',
    MSB_HOME,
  });
  const logger = captureLogger();
  return startGateway({ config, backend: createBackend(config, { logger }), logger, listenPort: 0 });
}

async function call({ path, method = 'GET', body }: { path: string; method?: string; body?: unknown }): Promise<{
  status: number;
  json: unknown;
}> {
  if (gateway === undefined) {
    throw new Error('gateway not started');
  }
  const response = await fetch(`${gateway.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TEST_API_KEY}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text === '' ? undefined : JSON.parse(text) };
}

it('survives a gateway restart: the same sandbox id still executes', async () => {
  gateway = await start();
  const buildRef = `hosttest-${randomBytes(4).toString('hex')}`;
  images.push(`msb-gateway/${buildRef}`);
  const requested = await call({
    path: `/v1/environments/${buildRef}/build`,
    method: 'POST',
    body: { tenant: TEST_TENANT, image_uri: IMAGE, build_script: null },
  });
  expect(requested.status).toBe(202);
  const build = await eventually({
    probe: async () => BuildSchema.parse((await call({ path: `/v1/environments/${buildRef}/build` })).json),
    until: current => current.status === 'ready' || current.status === 'failed',
    timeout_ms: 240_000,
  });
  expect(build).toMatchObject({ status: 'ready', reason: null });

  const createdResponse = await call({
    path: '/v1/sandboxes',
    method: 'POST',
    body: {
      tenant: TEST_TENANT,
      build_ref: buildRef,
      resources: { cpu: 1, memory_gib: 1, disk_gib: 4 },
      environment_variables: { MARK: 'before-restart' },
      network: { block_all: true, allow_domains: [] },
      mounted_secrets: {},
      idle_timeout_minutes: 0,
      max_duration_minutes: 0,
    },
  });
  expect(createdResponse.status).toBe(201);
  const { sandbox_id } = CreateSandboxResponseSchema.parse(createdResponse.json);
  sandboxIds.push(sandbox_id);

  const exec = async (): Promise<unknown> =>
    ExecResponseSchema.parse(
      (
        await call({
          path: `/v1/sandboxes/${sandbox_id}/exec`,
          method: 'POST',
          body: { command: 'echo "$MARK"', cwd: null, env: {}, timeout_seconds: 60 },
        })
      ).json,
    );
  expect(await exec()).toEqual({ exit_code: 0, output: 'before-restart\n', timed_out: false });

  await gateway.close();
  gateway = await start();

  expect((await call({ path: `/v1/sandboxes/${sandbox_id}` })).json).toMatchObject({ state: 'running' });
  expect(await exec()).toEqual({ exit_code: 0, output: 'before-restart\n', timed_out: false });

  expect((await call({ path: `/v1/sandboxes/${sandbox_id}`, method: 'DELETE' })).status).toBe(200);
});
