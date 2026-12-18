import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { matchedRoutes } from 'hono/route';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ZodError } from 'zod';
import packageJson from '../package.json' with { type: 'json' };
import { GatewayError, type GatewayErrorCode } from './api/errors';
import type { ErrorResponse, Health } from './api/schemas';
import type { SandboxBackend } from './backend/SandboxBackend';
import type { BuildService } from './builds/BuildService';
import { buildRoutes } from './builds/routes';
import type { GatewayConfig } from './config';
import type { Logger } from './logging';
import type { NatsTokens } from './nats/NatsTokens';
import type { ActivityTracker } from './sandboxes/ActivityTracker';
import { sandboxRoutes } from './sandboxes/routes';
import type { SandboxLocks } from './sandboxes/SandboxLocks';
import type { SandboxService } from './sandboxes/SandboxService';
import { secretRoutes } from './secrets/routes';
import { SecretService } from './secrets/SecretService';
import type { StateStore } from './state/StateStore';

export interface AppDeps {
  config: GatewayConfig;
  logger: Logger;
  backend: SandboxBackend;
  store: StateStore;
  clock: () => Date;
  activity: ActivityTracker;
  locks: SandboxLocks;
  // Owns the in-process build queue, so it is constructed once outside createApp.
  builds: BuildService;
  // Shared by the HTTP routes and the NATS proxy.
  sandboxes: SandboxService;
  tokens: NatsTokens;
}

function errorBody({ code, message }: { code: string; message: string }): ErrorResponse {
  return { error: { code, message } };
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

// Hashing first makes both operands equal length for timingSafeEqual.
function bearerMatches({ header, apiKey }: { header: string | undefined; apiKey: string }): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  return match?.[1] !== undefined && timingSafeEqual(digest(match[1]), digest(apiKey));
}

// Last non-middleware match gives the route pattern; the raw path (ids, tokens) is never logged.
function routePattern(c: Context): string {
  const handler = matchedRoutes(c)
    .filter(route => route.method !== 'ALL')
    .at(-1);
  return handler?.path ?? '<unmatched>';
}

// Only frames: the first stack line carries the message, which may contain values.
function stackFrames(err: Error): string {
  return (err.stack ?? '')
    .split('\n')
    .filter(line => /^\s+at /.test(line))
    .join('\n');
}

function codeForStatus(status: number): GatewayErrorCode {
  switch (status) {
    case 401:
      return 'unauthorized';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'too_large';
    default:
      return status < 500 ? 'validation' : 'internal';
  }
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.use('*', async (c: Context, next) => {
    const started = performance.now();
    await next();
    deps.logger.info('request', {
      method: c.req.method,
      route: routePattern(c),
      status: c.res.status,
      duration_ms: Math.round(performance.now() - started),
    });
  });

  app.get('/healthz', async c => {
    const backendVersion = await deps.backend.version();
    const body: Health = {
      status: 'ok',
      gateway_version: packageJson.version,
      backend: deps.config.backend,
      backend_version: backendVersion,
      microsandbox_version: backendVersion,
    };
    return c.json(body);
  });

  app.use('/v1/*', async (c, next) => {
    if (!bearerMatches({ header: c.req.header('Authorization'), apiKey: deps.config.api_key })) {
      throw new GatewayError('unauthorized', 'Missing or invalid bearer token');
    }
    await next();
  });

  app.route(
    '/v1/sandboxes',
    sandboxRoutes({
      service: deps.sandboxes,
      fileMaxBytes: deps.config.file_max_bytes,
      tokens: deps.tokens,
      publicUrl: deps.config.public_url,
      clock: deps.clock,
    }),
  );
  app.route('/v1/secrets', secretRoutes(new SecretService(deps)));
  app.route('/v1/environments', buildRoutes(deps.builds));

  app.notFound(c => c.json(errorBody({ code: 'not_found', message: 'Route not found' }), 404));

  app.onError((err, c) => {
    if (err instanceof GatewayError) {
      return c.json(errorBody({ code: err.code, message: err.message }), err.status);
    }
    if (err instanceof ZodError) {
      // Paths and codes only; zod messages may echo received values. A rejected record key is itself
      // received input (e.g. `TOKEN=value`), so its path ends at the record.
      const detail = err.issues
        .map(issue => {
          const path = issue.code === 'invalid_key' ? issue.path.slice(0, -1) : issue.path;
          return `${path.join('.') || '<root>'}: ${issue.code}`;
        })
        .join('; ');
      return c.json(errorBody({ code: 'validation', message: `Invalid request: ${detail}` }), 400);
    }
    if (err instanceof HTTPException) {
      // Keep the status but never echo the exception message.
      return c.json(errorBody({ code: codeForStatus(err.status), message: 'Request failed' }), err.status);
    }
    deps.logger.error('unhandled error', { error_name: err.name, stack: stackFrames(err) });
    return c.json(errorBody({ code: 'internal', message: 'Internal error' }), 500);
  });

  return app;
}
