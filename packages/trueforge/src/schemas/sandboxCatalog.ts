/**
 * Shipped sandbox-catalog.yaml schemas (discovery presets). Separate from
 * configured provider manifests in sandboxProvider.ts.
 */
import { z } from '@hono/zod-openapi';
import { DaytonaSandboxProviderSchema, MicrosandboxSandboxProviderSchema } from './sandboxProvider';

/** Catalog presets carry no credentials. */
const CatalogDaytonaSandboxProviderSchema = DaytonaSandboxProviderSchema.omit({ auth: true }).openapi(
  'CatalogDaytonaSandboxProvider',
);

/** Microsandbox presets also omit the deployment-specific gateway URL. */
const CatalogMicrosandboxSandboxProviderSchema = MicrosandboxSandboxProviderSchema.omit({
  auth: true,
  gateway_url: true,
}).openapi('CatalogMicrosandboxSandboxProvider');

export const CatalogSandboxProviderSchema = z
  .discriminatedUnion('type', [CatalogDaytonaSandboxProviderSchema, CatalogMicrosandboxSandboxProviderSchema])
  .openapi('CatalogSandboxProvider');

export const SandboxCatalogFileSchema = z
  .object({
    providers: z.array(CatalogSandboxProviderSchema),
  })
  .strict();

export const GetSandboxProviderCatalogResponseSchema = z
  .object({
    data: z.array(CatalogSandboxProviderSchema),
  })
  .openapi('GetSandboxProviderCatalogResponse');

export type CatalogSandboxProvider = z.infer<typeof CatalogSandboxProviderSchema>;
export type SandboxCatalogFile = z.infer<typeof SandboxCatalogFileSchema>;
