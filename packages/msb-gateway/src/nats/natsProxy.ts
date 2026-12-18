import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { AppDeps } from '../app';
import { errorName } from '../logging';

const NATS_PATH = /^\/v1\/sandboxes\/([^/]+)\/nats$/;

function reject(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
    socket.destroy();
  });
}
function sandboxIdOf(pathname: string): string | undefined {
  const raw = NATS_PATH.exec(pathname)?.[1];
  if (raw === undefined) {
    return undefined;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

// 1005/1006/1015 are reserved and must not be sent in a close frame.
function relayableCode(code: number): number | undefined {
  const valid = (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
  return valid ? code : undefined;
}

interface Frame {
  data: RawData;
  isBinary: boolean;
}

interface Upstream {
  socket: WebSocket;
  // Frames that arrive before the client side is wired (NATS sends INFO immediately).
  early: Frame[];
  detach: () => void;
}

function connectUpstream(port: number): Promise<Upstream> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}`);
    const early: Frame[] = [];
    const buffer = (data: RawData, isBinary: boolean): void => {
      early.push({ data, isBinary });
    };
    // Persistent: a later error must never become an uncaught exception.
    socket.on('error', () => undefined);
    socket.once('error', reject);
    socket.once('open', () => {
      socket.off('error', reject);
      socket.on('message', buffer);
      resolve({
        socket,
        early,
        detach: () => {
          socket.off('message', buffer);
        },
      });
    });
  });
}

const WS_KEY = /^[+/0-9A-Za-z]{22}==$/;

// ws aborts handleUpgrade silently on these, so reject before any sandbox work starts.
function isWebSocketHandshake(req: IncomingMessage): boolean {
  const version = req.headers['sec-websocket-version'];
  const key = req.headers['sec-websocket-key'];
  return (
    req.headers.upgrade?.toLowerCase() === 'websocket' &&
    typeof key === 'string' &&
    WS_KEY.test(key) &&
    (version === '13' || version === '8')
  );
}

/** Proxies `GET /v1/sandboxes/{id}/nats?token=` upgrades to the sandbox's published NATS WebSocket. */
export function attachNatsProxy({ server, deps }: { server: HttpServer | HttpsServer; deps: AppDeps }): void {
  const { store, clock, activity, logger, tokens, sandboxes: service } = deps;
  const wss = new WebSocketServer({ noServer: true });

  const touch = (id: string): void => {
    store.touchSandbox({ id, at: clock().toISOString() });
  };

  async function proxy({ id, req, socket, head }: { id: string; req: IncomingMessage; socket: Duplex; head: Buffer }) {
    activity.begin(id);
    let ended = false;
    let upstream: Upstream | undefined;
    const end = (): void => {
      if (ended) {
        return;
      }
      ended = true;
      try {
        touch(id);
      } catch (error) {
        logger.warn('nats activity touch failed', { sandbox_id: id, error_name: errorName(error) });
      } finally {
        activity.end(id);
      }
    };
    // Cleanup for every path that ends before the pair is wired.
    const abort = (): void => {
      upstream?.socket.terminate();
      end();
      if (!socket.destroyed) {
        socket.destroy();
      }
    };
    socket.once('close', abort);

    try {
      const row = await service.ensureRunning(id);
      upstream = await connectUpstream(row.nats_host_port);
    } catch (error) {
      logger.warn('nats upstream failed', { sandbox_id: id, error_name: errorName(error) });
      socket.off('close', abort);
      end();
      reject(socket, '502 Bad Gateway');
      return;
    }

    if (socket.destroyed || !socket.readable || !socket.writable) {
      abort();
      return;
    }

    const { socket: up, early, detach } = upstream;
    try {
      wss.handleUpgrade(req, socket, head, client => {
        socket.off('close', abort);
        try {
          touch(id);
        } catch (error) {
          logger.warn('nats activity touch failed', { sandbox_id: id, error_name: errorName(error) });
        }
        let open = 2;
        const closed = (): void => {
          open -= 1;
          if (open === 0) {
            end();
          }
        };
        const wire = ({ from, to }: { from: WebSocket; to: WebSocket }): void => {
          from.on('message', (data: RawData, isBinary: boolean) => {
            if (to.readyState === WebSocket.OPEN) {
              to.send(data, { binary: isBinary });
            }
          });
          from.on('error', () => {
            from.terminate();
            to.terminate();
          });
          from.on('close', (code: number) => {
            if (to.readyState === WebSocket.OPEN || to.readyState === WebSocket.CONNECTING) {
              const relay = relayableCode(code);
              if (relay === undefined) {
                to.close();
              } else {
                to.close(relay);
              }
            }
            closed();
          });
        };
        wire({ from: client, to: up });
        wire({ from: up, to: client });
        detach();
        if (up.readyState !== WebSocket.OPEN) {
          // The upstream died before wiring; its close event has already fired.
          client.close();
          closed();
          return;
        }
        for (const frame of early) {
          client.send(frame.data, { binary: frame.isBinary });
        }
      });
    } catch (error) {
      logger.warn('nats upgrade failed', { sandbox_id: id, error_name: errorName(error) });
      abort();
    }
  }

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {
      socket.destroy();
    });
    try {
      const url = new URL(req.url ?? '/', 'http://gateway');
      const id = req.method === 'GET' ? sandboxIdOf(url.pathname) : undefined;
      if (id === undefined) {
        reject(socket, '404 Not Found');
        return;
      }
      // Token first, so an unauthenticated caller never reaches the database.
      const token = url.searchParams.get('token') ?? '';
      if (!tokens.verify({ sandbox_id: id, token, now: clock() }) || store.getSandbox(id) === undefined) {
        reject(socket, '401 Unauthorized');
        return;
      }
      if (!isWebSocketHandshake(req)) {
        reject(socket, '400 Bad Request');
        return;
      }
      proxy({ id, req, socket, head }).catch((error: unknown) => {
        logger.warn('nats proxy failed', { sandbox_id: id, error_name: errorName(error) });
        socket.destroy();
      });
    } catch (error) {
      logger.warn('nats upgrade rejected', { error_name: errorName(error) });
      reject(socket, '400 Bad Request');
    }
  });
}
