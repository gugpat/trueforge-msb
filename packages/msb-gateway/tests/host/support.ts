import { resolveRuntime } from 'microsandbox';
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { promisify } from 'node:util';
import type { BackendSandboxSpec } from '../../src/backend/SandboxBackend';
import { createCaptureTransport, createLogger, type Logger } from '../../src/logging';

const run = promisify(execFile);

/** Fails the suite loudly: host tests never skip silently. */
export function requireTestImage(env: Record<string, string | undefined>): string {
  const image = env['MSB_HOST_TEST_IMAGE'];
  if (image === undefined || image === '') {
    throw new Error('MSB_HOST_TEST_IMAGE must name a TrueForge sandbox image loaded into microsandbox');
  }
  return image;
}

/** The microsandbox home the suite runs against (the service's `MSB_HOME`). */
export function requireMsbHome(env: Record<string, string | undefined>): string {
  const home = env['MSB_HOME'];
  if (home === undefined || home === '') {
    throw new Error('MSB_HOME must name the microsandbox home of the user running the suite');
  }
  return home;
}

export const TEST_TENANT = 'hosttest';

export function newSandboxName(): string {
  return `${TEST_TENANT}.${randomUUID()}`;
}

let nextPort = 41000 + randomInt(0, 800);

/** Distinct loopback ports per test run; the range stays clear of the gateway default (40000-40999). */
export function nextNatsPort(): number {
  nextPort += 1;
  return nextPort;
}

export function captureLogger(lines: string[] = []): Logger {
  return createLogger({ transports: [createCaptureTransport(lines)] });
}

export function sandboxSpec({
  name,
  image,
  overrides = {},
}: {
  name: string;
  image: string;
  overrides?: Partial<BackendSandboxSpec>;
}): BackendSandboxSpec {
  return {
    name,
    image,
    cpu: 1,
    memory_mib: 1024,
    disk_gib: 4,
    env: {},
    network: { mode: 'none' },
    secrets: [],
    nats_publish: { host_ip: '127.0.0.1', host_port: nextNatsPort(), guest_port: 4444 },
    ...overrides,
  };
}

/** Out-of-band control through the msb CLI, as an operator (or a crash) would act outside the gateway. */
export async function msbCli(args: string[]): Promise<void> {
  await run(resolveRuntime().msbPath, args);
}

export async function eventually<T>({
  probe,
  until,
  timeout_ms = 30_000,
}: {
  probe: () => Promise<T>;
  until: (value: T) => boolean;
  timeout_ms?: number;
}): Promise<T> {
  const deadline = Date.now() + timeout_ms;
  for (;;) {
    const value = await probe();
    if (until(value) || Date.now() > deadline) {
      return value;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

/** HTTP status of a WebSocket handshake against the published NATS port (101 = NATS serves). */
export function natsHandshakeStatus(port: number): Promise<number> {
  return new Promise(resolve => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/',
      timeout: 3000,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    request.once('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    request.once('response', response => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.once('timeout', () => {
      request.destroy();
    });
    request.once('error', () => {
      resolve(0);
    });
    request.end();
  });
}
