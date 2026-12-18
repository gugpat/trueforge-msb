import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { GatewayError } from '../api/errors';
import { readJson } from '../api/readJson';
import {
  AbsolutePathSchema,
  CreateSandboxRequestSchema,
  ExecRequestSchema,
  type CreateSandboxResponse,
  type ExecResponse,
  type NatsTokenResponse,
} from '../api/schemas';
import type { NatsTokens } from '../nats/NatsTokens';
import { SandboxService, toSandbox } from './SandboxService';

function filePath(c: Context): string {
  return AbsolutePathSchema.parse(c.req.query('path'));
}

export interface SandboxRoutesOptions {
  service: SandboxService;
  fileMaxBytes: number;
  tokens: NatsTokens;
  publicUrl: string;
  clock: () => Date;
}

function natsUrl({ publicUrl, id, token }: { publicUrl: string; id: string; token: string }): string {
  const url = new URL(`/v1/sandboxes/${encodeURIComponent(id)}/nats`, publicUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('token', token);
  return url.toString();
}

export function sandboxRoutes({ service, fileMaxBytes, tokens, publicUrl, clock }: SandboxRoutesOptions): Hono {
  const routes = new Hono();

  routes.post('/', async c => {
    const request = CreateSandboxRequestSchema.parse(await readJson(c.req.raw));
    const row = await service.create(request);
    const body: CreateSandboxResponse = { sandbox_id: row.id };
    return c.json(body, 201);
  });

  routes.get('/:id', c => c.json(toSandbox(service.get(c.req.param('id')))));

  routes.post('/:id/start', async c => c.json(toSandbox(await service.ensureRunning(c.req.param('id')))));

  routes.post('/:id/exec', async c => {
    const request = ExecRequestSchema.parse(await readJson(c.req.raw));
    const body: ExecResponse = await service.exec({ id: c.req.param('id'), request });
    return c.json(body);
  });

  routes.put(
    '/:id/files',
    bodyLimit({
      maxSize: fileMaxBytes,
      onError: () => {
        throw new GatewayError('too_large', `Body exceeds ${String(fileMaxBytes)} bytes`);
      },
    }),
    async c => {
      const path = filePath(c);
      if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
        throw new GatewayError('validation', 'Content-Type must be application/octet-stream');
      }
      const content = Buffer.from(await c.req.arrayBuffer());
      await service.writeFile({ id: c.req.param('id'), path, content });
      return c.json({});
    },
  );

  routes.get('/:id/files', async c => {
    const content = await service.readFile({ id: c.req.param('id'), path: filePath(c) });
    return c.body(new Uint8Array(content), 200, { 'Content-Type': 'application/octet-stream' });
  });

  // Deliberately does not start the sandbox; the WebSocket upgrade does.
  routes.post('/:id/nats-token', c => {
    const id = service.get(c.req.param('id')).id;
    const { token, expires_at } = tokens.issue({ sandbox_id: id, now: clock() });
    const body: NatsTokenResponse = { url: natsUrl({ publicUrl, id, token }), expires_at };
    return c.json(body);
  });

  routes.delete('/:id', async c => {
    await service.delete(c.req.param('id'));
    return c.json({});
  });

  return routes;
}
