import type { AppDeps } from './app';
import type { SandboxBackend } from './backend/SandboxBackend';
import { BuildService } from './builds/BuildService';
import type { GatewayConfig } from './config';
import type { Logger } from './logging';
import { createNatsTokens } from './nats/NatsTokens';
import { ActivityTracker } from './sandboxes/ActivityTracker';
import { SandboxLocks } from './sandboxes/SandboxLocks';
import { SandboxService } from './sandboxes/SandboxService';
import type { StateStore } from './state/StateStore';

/**
 * Assembles the shared collaborators once. The app, the reaper and the NATS proxy must receive the
 * same activity tracker, locks, build queue and sandbox service, otherwise in-flight protection and per-sandbox
 * serialization silently stop working. Production and tests both go through here.
 */
export function createDeps({
  config,
  backend,
  logger,
  store,
  clock,
}: {
  config: GatewayConfig;
  backend: SandboxBackend;
  logger: Logger;
  store: StateStore;
  clock: () => Date;
}): AppDeps {
  const shared = {
    config,
    logger,
    backend,
    store,
    clock,
    activity: new ActivityTracker(),
    locks: new SandboxLocks(),
  };
  return {
    ...shared,
    builds: new BuildService({ backend, store, logger, clock }),
    sandboxes: new SandboxService(shared),
    tokens: createNatsTokens(config),
  };
}
