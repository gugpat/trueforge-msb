import { Hono } from 'hono';
import { readJson } from '../api/readJson';
import { CreateSecretRequestSchema, UpdateSecretRequestSchema } from '../api/schemas';
import type { SecretService } from './SecretService';

export function secretRoutes(service: SecretService): Hono {
  const routes = new Hono();

  routes.post('/', async c => c.json(service.create(CreateSecretRequestSchema.parse(await readJson(c.req.raw))), 201));

  routes.patch('/:id', async c =>
    c.json(
      service.update({
        id: c.req.param('id'),
        request: UpdateSecretRequestSchema.parse(await readJson(c.req.raw)),
      }),
    ),
  );

  routes.delete('/:id', c => {
    service.delete(c.req.param('id'));
    return c.json({});
  });

  return routes;
}
