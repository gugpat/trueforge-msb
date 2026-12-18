import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { createApp, type AppDeps } from '../src/app';
import { FakeSandboxBackend } from '../src/backend/FakeSandboxBackend';
import { loadConfig } from '../src/config';
import { createDeps } from '../src/deps';
import { createCaptureTransport, createLogger } from '../src/logging';
import { openStateDb } from '../src/state/db';
import { StateStore } from '../src/state/StateStore';

export const TEST_API_KEY = 'k'.repeat(32);

export interface TestHarness {
  app: Hono;
  deps: AppDeps;
  store: StateStore;
  /** Raw handle, only for tests that must write rows the store would refuse. */
  db: Database.Database;
  backend: FakeSandboxBackend;
  capturedLogs: string[];
}

export function makeDeps(overrides?: Partial<Pick<AppDeps, 'config' | 'clock'>>): TestHarness {
  const capturedLogs: string[] = [];
  const backend = new FakeSandboxBackend();
  const db = openStateDb(':memory:');
  const store = new StateStore(db);
  const logger = createLogger({ transports: [createCaptureTransport(capturedLogs)] });
  const clock = overrides?.clock ?? (() => new Date('2026-01-01T00:00:00.000Z'));
  const deps = createDeps({
    config:
      overrides?.config ??
      loadConfig({
        MSB_GATEWAY_API_KEY: TEST_API_KEY,
        MSB_GATEWAY_PUBLIC_URL: 'https://msb.lan:8443',
        MSB_GATEWAY_STATE_DB: ':memory:',
        MSB_GATEWAY_BACKEND: 'fake',
        MSB_GATEWAY_NATS_PORT_RANGE: '40000-40999',
      }),
    backend,
    logger,
    store,
    clock,
  });
  return { app: createApp(deps), deps, store, db, backend, capturedLogs };
}

export function makeApp(overrides?: Partial<Pick<AppDeps, 'config' | 'clock'>>): Hono {
  return makeDeps(overrides).app;
}
