import { getRequestListener } from '@hono/node-server';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer, type RequestListener } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { createApp } from './app';
import { BoxliteBackend } from './backend/BoxliteBackend';
import { FakeSandboxBackend } from './backend/FakeSandboxBackend';
import type { SandboxBackend } from './backend/SandboxBackend';
import { SdkMicrosandboxBackend } from './backend/SdkMicrosandboxBackend';
import { loadConfigFromProcess, type GatewayConfig } from './config';
import { createDeps } from './deps';
import { createLogger, errorName, type Logger } from './logging';
import { attachNatsProxy } from './nats/natsProxy';
import { Reaper } from './reaper/Reaper';
import { openStateDb } from './state/db';
import { StateStore } from './state/StateStore';

export interface Gateway {
  url: string;
  close(): Promise<void>;
}

export interface StartGatewayOptions {
  config: GatewayConfig;
  backend: SandboxBackend;
  logger: Logger;
  clock?: () => Date;
  /** Overrides `config.port`; 0 picks a free port (tests). */
  listenPort?: number;
  /** Stops every running sandbox on close; for backends whose VMs end with this process anyway. */
  stopSandboxesOnClose?: boolean;
}

const CONFIG_ERROR_PREFIX = 'Invalid gateway configuration';
const SECOND_MS = 1000;

/** An error whose message is safe to print: it never carries paths, hosts or configured values. */
class StartupError extends Error {
  override readonly name = 'StartupError';
}

/** Text for stderr: config errors name variables only, everything else is reduced to a fixed text. */
export function describeStartupError(error: unknown): string {
  if (error instanceof StartupError || (error instanceof Error && error.message.startsWith(CONFIG_ERROR_PREFIX))) {
    return error.message;
  }
  return `startup failed (${errorName(error)})`;
}
/** The constructors do no I/O; the real adapter only touches the host when a method is called. */
export function createBackend(config: GatewayConfig, deps: { logger: Logger }): SandboxBackend {
  if (config.backend === 'fake') {
    return new FakeSandboxBackend();
  }
  if (config.backend === 'boxlite') {
    if (config.boxlite_home === null) {
      throw new StartupError('MSB_GATEWAY_BOXLITE_HOME must be set for the boxlite backend');
    }
    return new BoxliteBackend({
      logger: deps.logger,
      boxlite_home: config.boxlite_home,
      build_timeout_ms: config.build_timeout_seconds * SECOND_MS,
      build_network: config.build_network,
    });
  }
  if (config.msb_home === null) {
    throw new StartupError('MSB_HOME or HOME must be set for the microsandbox backend');
  }
  return new SdkMicrosandboxBackend({
    logger: deps.logger,
    msb_home: config.msb_home,
    build_timeout_ms: config.build_timeout_seconds * SECOND_MS,
    build_network: config.build_network,
  });
}

// Paths come from validated config and are read once; they are never logged.
function createHttpOrHttpsServer({
  config,
  listener,
  logger,
}: {
  config: GatewayConfig;
  listener: RequestListener;
  logger: Logger;
}): { server: HttpServer | HttpsServer; scheme: 'http' | 'https' } {
  if (config.tls_cert_file !== null && config.tls_key_file !== null) {
    let cert: Buffer;
    let key: Buffer;
    try {
      cert = readFileSync(config.tls_cert_file);
      key = readFileSync(config.tls_key_file);
    } catch (cause) {
      // The fs error message carries the path; keep it only as the cause.
      throw new StartupError('cannot read TLS certificate/key files', { cause });
    }
    return { server: createHttpsServer({ cert, key }, listener), scheme: 'https' };
  }
  logger.warn('no TLS: serving plain HTTP, the API key and secrets travel unencrypted');
  return { server: createHttpServer(listener), scheme: 'http' };
}

function urlHost(address: string): string {
  if (address === '0.0.0.0' || address === '::') {
    return '127.0.0.1';
  }
  return address.includes(':') ? `[${address}]` : address;
}

/** Opens the state, wires app, reaper and NATS proxy around ONE set of shared deps, and listens. */
export async function startGateway({
  config,
  backend,
  logger,
  clock = () => new Date(),
  listenPort = config.port,
  stopSandboxesOnClose = false,
}: StartGatewayOptions): Promise<Gateway> {
  const db = openStateDb(config.state_db_path);
  const store = new StateStore(db);
  const deps = createDeps({ config, backend, logger, store, clock });
  const failed = deps.builds.failInterruptedBuilds();
  logger.info('failed interrupted builds', { count: failed });

  const reaper = new Reaper(deps);
  // Rows may disagree with the VMs after a crash or host reboot; align them before serving requests.
  // A failure here is not fatal: every reaper tick reconciles again.
  try {
    const reconciled = await reaper.reconcile();
    logger.info('reconciled sandboxes at boot', { count: reconciled.length });
  } catch (error) {
    logger.error('boot reconciliation failed', { error_name: errorName(error) });
  }

  const handle = getRequestListener(createApp(deps).fetch);
  // Requests being answered per socket. Upgraded (WebSocket) sockets never enter here, so shutdown
  // can tell them from sockets that still owe a response.
  const activeRequests = new Map<Socket, number>();
  const idleWaiters: (() => void)[] = [];
  let shuttingDown = false;
  const notifyIfIdle = (): void => {
    if (activeRequests.size === 0) {
      for (const resolve of idleWaiters.splice(0)) {
        resolve();
      }
    }
  };
  // getRequestListener handles its own failures; the returned promise carries nothing to await.
  const listener: RequestListener = (req, res) => {
    const { socket } = req;
    activeRequests.set(socket, (activeRequests.get(socket) ?? 0) + 1);
    res.once('close', () => {
      const remaining = (activeRequests.get(socket) ?? 1) - 1;
      if (remaining > 0) {
        activeRequests.set(socket, remaining);
        return;
      }
      activeRequests.delete(socket);
      if (shuttingDown) {
        // The answer is out; do not hold the keep-alive connection open.
        socket.destroy();
      }
      notifyIfIdle();
    });
    void handle(req, res);
  };
  let created: ReturnType<typeof createHttpOrHttpsServer>;
  try {
    created = createHttpOrHttpsServer({ config, listener, logger });
  } catch (error) {
    // Unreadable TLS files: nothing else is running yet, only the database needs releasing.
    db.close();
    throw error;
  }
  const { server, scheme } = created;
  attachNatsProxy({ server, deps });

  // Upgraded (WebSocket) sockets leave the http server's own tracking, so track every socket here.
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
  });

  let inflightTick: Promise<void> | undefined;

  const timer = setInterval(() => {
    // A slow tick is never overlapped, so shutdown only has one tick to wait for.
    if (inflightTick !== undefined) {
      return;
    }
    inflightTick = reaper.tick().then(
      () => undefined,
      (error: unknown) => {
        logger.error('reaper tick failed', { error_name: errorName(error) });
      },
    );
    void inflightTick.finally(() => {
      inflightTick = undefined;
    });
  }, config.reaper_interval_seconds * SECOND_MS);
  timer.unref();

  const shutdown = async (): Promise<void> => {
    clearInterval(timer);
    shuttingDown = true;
    const stoppedListening = server.listening ? once(server, 'close') : Promise.resolve();
    server.close();
    // Idle keep-alive connections and upgraded sockets owe nobody a response.
    for (const socket of sockets) {
      if (!activeRequests.has(socket)) {
        socket.destroy();
      }
    }

    // One shared deadline for in-flight requests and the reaper tick; builds are not awaited.
    const idle = new Promise<void>(resolve => {
      idleWaiters.push(resolve);
      notifyIfIdle();
    });
    const settled = Promise.all([idle, inflightTick]).then(() => true);
    let deadline: NodeJS.Timeout | undefined;
    const expired = new Promise<false>(resolve => {
      deadline = setTimeout(() => {
        resolve(false);
      }, config.shutdown_timeout_seconds * SECOND_MS);
    });
    const completed = await Promise.race([settled, expired]);
    clearTimeout(deadline);
    if (!completed) {
      logger.warn('shutdown timeout reached, closing remaining connections', {
        open_requests: activeRequests.size,
      });
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    await stoppedListening;
    if (stopSandboxesOnClose) {
      await stopRunningSandboxes({ backend, logger });
    }
    // A running build keeps its `building` row; the next boot fails it. Its bookkeeping errors are logged.
    void deps.builds.stop();
    db.close();
  };

  try {
    server.listen(listenPort, config.listen_host);
    await once(server, 'listening');
  } catch (error) {
    await shutdown();
    throw new StartupError('cannot listen on configured host/port', { cause: error });
  }

  const address = server.address();
  if (address === null || typeof address === 'string') {
    await shutdown();
    throw new Error('gateway did not bind to a TCP port');
  }
  const url = `${scheme}://${urlHost(address.address)}:${String(address.port)}`;
  logger.info('gateway listening', { url });

  let closing: Promise<void> | undefined;
  return {
    url,
    close: () => (closing ??= shutdown()),
  };
}

// A graceful stop lets guests flush their disks; otherwise they end hard with the process. Rows stay `running`
// and the boot reconciliation marks them stopped. A request still running past the shutdown deadline may boot a box
// after this listing; that box ends hard.
async function stopRunningSandboxes({ backend, logger }: { backend: SandboxBackend; logger: Logger }): Promise<void> {
  let running: string[];
  try {
    running = (await backend.list()).filter(vm => vm.state === 'running').map(vm => vm.name);
  } catch (error) {
    logger.error('listing sandboxes at shutdown failed', { error_name: errorName(error) });
    return;
  }
  const results = await Promise.allSettled(running.map(name => backend.stop(name)));
  const failed = results.filter(result => result.status === 'rejected').length;
  logger.info('stopped sandboxes at shutdown', { count: running.length - failed, failed });
}

async function runMain(argv: string[]): Promise<void> {
  const loaded = loadConfigFromProcess();
  const config: GatewayConfig = argv.includes('--fake') ? { ...loaded, backend: 'fake' } : loaded;
  const logger = createLogger();
  const gateway = await startGateway({
    config,
    backend: createBackend(config, { logger }),
    logger,
    // BoxLite boxes are not detached and die with this process.
    stopSandboxesOnClose: config.backend === 'boxlite',
  });

  const stop = (): void => {
    gateway.close().then(
      () => {
        process.exit(0);
      },
      (error: unknown) => {
        logger.error('shutdown failed', { error_name: errorName(error) });
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  runMain(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`msb-gateway failed to start: ${describeStartupError(error)}\n`);
    process.exit(1);
  });
}
