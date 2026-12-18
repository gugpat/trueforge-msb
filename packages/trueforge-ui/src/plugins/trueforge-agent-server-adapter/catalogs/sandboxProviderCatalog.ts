/**
 * Maps trueforge-ui sandbox-settings calls onto Harness
 * `/api/v1/settings/sandbox-providers` (singleton upsert, no delete).
 *
 * UI: multi-row providers with `id` / `catalogId` / `name` / flat `apiKey`.
 * Harness: one provider per tenant (Daytona or microsandbox); catalog YAML has no
 * name — synthetic identity uses `type` as id/catalogId and a display name per type.
 */
import type { TrueForge } from '@truefoundry/trueforge-sdk';
import { TrueForgeApi } from '@truefoundry/trueforge-sdk';
import type {
  CreateSandboxProviderRequest,
  SandboxCatalogServer,
  SandboxProviderBase,
  SandboxProviderCatalogEntry,
  SandboxProviderConfig,
  UpdateSandboxProviderRequest,
} from '../../../server/types.js';

export type UiSandboxProvider = SandboxProviderBase & SandboxProviderConfig;
export type UiSandboxProviderCatalogEntry = SandboxProviderCatalogEntry & SandboxProviderConfig;
export type UiCreateSandboxProviderRequest = CreateSandboxProviderRequest & SandboxProviderConfig;
export type UiUpdateSandboxProviderRequest = UpdateSandboxProviderRequest & SandboxProviderConfig;

export type SandboxProviderCatalogServer = SandboxCatalogServer<
  UiSandboxProvider,
  UiSandboxProviderCatalogEntry,
  UiCreateSandboxProviderRequest,
  UiUpdateSandboxProviderRequest
>;

const DAYTONA_DISPLAY_NAME = 'Daytona';

function displayNameForType(type: string): string {
  if (type === 'daytona') {
    return DAYTONA_DISPLAY_NAME;
  }
  return type;
}

/** The settings form receives rows typed as the generic port; this narrows them to a known provider config. */
export function isSandboxProviderConfig(value: object): value is SandboxProviderConfig {
  if (!('type' in value) || !('execTimeoutMs' in value) || typeof value.execTimeoutMs !== 'number') {
    return false;
  }
  if (value.type === 'daytona') {
    return (
      'autoStopIntervalInMinutes' in value &&
      typeof value.autoStopIntervalInMinutes === 'number' &&
      'autoArchiveIntervalInMinutes' in value &&
      typeof value.autoArchiveIntervalInMinutes === 'number' &&
      'autoDeleteIntervalInMinutes' in value &&
      typeof value.autoDeleteIntervalInMinutes === 'number'
    );
  }
  if (value.type === 'microsandbox') {
    return (
      'gatewayUrl' in value &&
      typeof value.gatewayUrl === 'string' &&
      'idleTimeoutMinutes' in value &&
      typeof value.idleTimeoutMinutes === 'number' &&
      'maxDurationMinutes' in value &&
      typeof value.maxDurationMinutes === 'number'
    );
  }
  return false;
}

/** Catalog rows carry no `gatewayUrl`; `gatewayUrl` is only present on configured manifests. */
export function configFromHarness(
  provider: TrueForgeApi.SandboxProviderManifest | TrueForgeApi.CatalogSandboxProvider,
): SandboxProviderConfig {
  if (provider.type === 'daytona') {
    return {
      type: 'daytona',
      execTimeoutMs: provider.execTimeoutMs,
      autoStopIntervalInMinutes: provider.autoStopIntervalInMinutes,
      autoArchiveIntervalInMinutes: provider.autoArchiveIntervalInMinutes,
      autoDeleteIntervalInMinutes: provider.autoDeleteIntervalInMinutes,
    };
  }
  return {
    type: 'microsandbox',
    gatewayUrl: 'gatewayUrl' in provider ? provider.gatewayUrl : '',
    execTimeoutMs: provider.execTimeoutMs,
    idleTimeoutMinutes: provider.idleTimeoutMinutes,
    maxDurationMinutes: provider.maxDurationMinutes,
  };
}

export function toUiCatalogEntry(provider: TrueForgeApi.CatalogSandboxProvider): UiSandboxProviderCatalogEntry {
  return {
    id: provider.type,
    name: displayNameForType(provider.type),
    ...configFromHarness(provider),
  };
}

export function toUiSandboxProvider(
  provider: TrueForgeApi.SandboxProviderManifest,
  lastSwitch?: TrueForgeApi.SandboxProviderLastSwitch,
): UiSandboxProvider {
  return {
    id: provider.type,
    name: displayNameForType(provider.type),
    catalogId: provider.type,
    isConnected: true,
    ...(lastSwitch ? { lastSwitch } : {}),
    ...configFromHarness(provider),
  };
}

export function filterUiSandboxProviders({
  providers,
  query,
}: {
  providers: UiSandboxProvider[];
  query?: string;
}): UiSandboxProvider[] {
  const normalizedQuery = query?.trim().toLowerCase();
  if (normalizedQuery === undefined || normalizedQuery === '') {
    return providers;
  }
  return providers.filter(
    provider =>
      provider.name.toLowerCase().includes(normalizedQuery) || provider.id.toLowerCase().includes(normalizedQuery),
  );
}

export function toHarnessManifest(
  req: SandboxProviderConfig & { apiKey: string },
): TrueForgeApi.SandboxProviderManifest {
  switch (req.type) {
    case 'daytona':
      return {
        type: 'daytona',
        execTimeoutMs: req.execTimeoutMs,
        autoStopIntervalInMinutes: req.autoStopIntervalInMinutes,
        autoArchiveIntervalInMinutes: req.autoArchiveIntervalInMinutes,
        autoDeleteIntervalInMinutes: req.autoDeleteIntervalInMinutes,
        auth: { apiKey: req.apiKey },
      };
    case 'microsandbox':
      return {
        type: 'microsandbox',
        gatewayUrl: req.gatewayUrl,
        execTimeoutMs: req.execTimeoutMs,
        idleTimeoutMinutes: req.idleTimeoutMinutes,
        maxDurationMinutes: req.maxDurationMinutes,
        auth: { apiKey: req.apiKey },
      };
    default: {
      // Hosts that bypass the union at runtime (untyped callers) still get a clear failure.
      const unsupported: { type: string } = req;
      throw new Error(`Unsupported sandbox provider type: ${unsupported.type}`);
    }
  }
}

/** Settings sandbox-catalog port for `createTrueForgeServer`. Delete omitted (no BE route). */
export function createSandboxProviderCatalog(client: TrueForge): SandboxProviderCatalogServer {
  async function resolveApiKey(apiKey: string | undefined): Promise<string> {
    const trimmed = apiKey?.trim();
    if (trimmed !== undefined && trimmed !== '') {
      return trimmed;
    }
    const existing = await client.settings.sandboxProviders.get();
    return existing.data.manifest.auth.apiKey;
  }

  return {
    getSandboxProviderCatalog: async () => {
      const body = await client.catalogs.sandboxProviders.list();
      return body.data.map(toUiCatalogEntry);
    },
    listSandboxProviders: async req => {
      let providers: UiSandboxProvider[];
      try {
        const body = await client.settings.sandboxProviders.get();
        providers = [toUiSandboxProvider(body.data.manifest, body.data.lastSwitch)];
      } catch (err) {
        if (err instanceof TrueForgeApi.NotFoundError) {
          providers = [];
        } else {
          throw err;
        }
      }
      return filterUiSandboxProviders({ providers, query: req?.query });
    },
    createSandboxProvider: async req => {
      const body = await client.settings.sandboxProviders.createOrUpdate({
        manifest: toHarnessManifest({ ...req, apiKey: req.apiKey }),
      });
      return toUiSandboxProvider(body.data.manifest);
    },
    updateSandboxProvider: async req => {
      const apiKey = await resolveApiKey(req.apiKey);
      const body = await client.settings.sandboxProviders.createOrUpdate({
        manifest: toHarnessManifest({ ...req, apiKey }),
      });
      return toUiSandboxProvider(body.data.manifest);
    },
    testSandboxProvider: async req => {
      const apiKey = await resolveApiKey(req.apiKey);
      const { data } = await client.settings.sandboxProviders.test({
        manifest: toHarnessManifest({ ...req, apiKey }),
      });
      return {
        reachable: data.reachable,
        authOk: data.authOk,
        ...(data.errorCode === undefined ? {} : { errorCode: data.errorCode }),
        ...(data.backend === undefined ? {} : { backend: { name: data.backend.name, version: data.backend.version } }),
      };
    },
  };
}
