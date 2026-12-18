import { Hono } from 'hono';
import { readJson } from '../api/readJson';
import { BuildRefSchema, BuildRequestSchema } from '../api/schemas';
import type { BuildService } from './BuildService';

export function buildRoutes(service: BuildService): Hono {
  const routes = new Hono();

  routes.post('/:build_ref/build', async c =>
    c.json(
      service.request({
        build_ref: BuildRefSchema.parse(c.req.param('build_ref')),
        request: BuildRequestSchema.parse(await readJson(c.req.raw)),
      }),
      202,
    ),
  );

  routes.get('/:build_ref/build', c => c.json(service.get(BuildRefSchema.parse(c.req.param('build_ref')))));

  return routes;
}
