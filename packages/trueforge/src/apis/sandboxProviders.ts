import { OpenAPIHono, type RouteHandler } from '@hono/zod-openapi';
import { OutboundUrlBlockedError } from '@truefoundry/trueforge-core/core';
import { HTTPException } from 'hono/http-exception';
import type { Logger } from 'winston';
import { createdBySubjectFromRequestContext, type ResolveRequestContext } from '../auth/identity';
import type { ISandboxEnvironmentStore } from '../db/sandboxEnvironmentStore';
import type { ISandboxProviderStore, SandboxProviderRecord } from '../db/sandboxProviderStore';
import type { WithTransaction } from '../db/transaction';
import {
  getSandboxProviderRoute,
  putSandboxProviderRoute,
  testSandboxProviderRoute,
} from '../routes/sandboxProviderRoutes';
import { ensureReservedSandboxEnvironment } from '../sandbox/environment/reservedEnv';
import {
  rebaseEnvironmentsOnProviderSwitch,
  rebaseErrorLogFields,
  SandboxProviderChangedError,
} from '../sandbox/environment/switchProvider';
import { resolveSandboxEnvironmentIdentity } from '../sandbox/environment/version';
import {
  getSandboxProviderAuthorizationErrorMessage,
  isDaytonaPermissionError,
  isMicrosandboxGatewayMove,
  testSandboxProviderAccess,
  validateSandboxProviderAccess,
} from '../sandbox/providerUtils';
import type {
  SandboxProviderLastSwitch,
  SandboxProviderManifest,
  UpdateSandboxProviderRequest,
} from '../schemas/sandboxProvider';
import { MissingStoredSecretError, resolveStoredSecretValue, toRedactedSecretValue } from '../utils/secretRedaction';

export interface SandboxProvidersRouterDeps<TTransaction> {
  sandboxProviderStore: ISandboxProviderStore<TTransaction>;
  sandboxEnvironmentStore: ISandboxEnvironmentStore<TTransaction>;
  withTransaction: WithTransaction<TTransaction>;
  logger: Logger;
  resolveRequestContext: ResolveRequestContext;
}

function redactSandboxProvider(manifest: SandboxProviderManifest): SandboxProviderManifest {
  switch (manifest.type) {
    case 'daytona':
      return { ...manifest, auth: { api_key: toRedactedSecretValue(manifest.auth.api_key) } };
    case 'microsandbox':
      return { ...manifest, auth: { api_key: toRedactedSecretValue(manifest.auth.api_key) } };
  }
}

/** Settings API covers Daytona and microsandbox; TFY may synthesize a `truefoundry` row without `auth`. */
function storedApiKey(record: SandboxProviderRecord | undefined): string | undefined {
  const manifest = record?.manifest;
  if (manifest?.type !== 'daytona' && manifest?.type !== 'microsandbox') {
    return undefined;
  }
  return manifest.auth.api_key;
}

/**
 * Stored key of the same provider only: a type switch is never a key rotation, a foreign key is never
 * reused, and a moved gateway never receives the key stored for the old one.
 */
function storedApiKeyFor({
  record,
  manifest,
}: {
  record: SandboxProviderRecord | undefined;
  manifest: SandboxProviderManifest;
}): string | undefined {
  if (
    record?.manifest.type !== manifest.type ||
    isMicrosandboxGatewayMove({ previous: record.manifest, next: manifest })
  ) {
    return undefined;
  }
  return storedApiKey(record);
}

/** A redacted incoming key resolves to the stored key of the same provider (see `storedApiKeyFor`). */
function resolveManifestKey({
  incoming,
  existing,
}: {
  incoming: SandboxProviderManifest;
  existing: SandboxProviderRecord | undefined;
}): SandboxProviderManifest {
  return {
    ...incoming,
    auth: {
      api_key: resolveStoredSecretValue({
        incoming: incoming.auth.api_key,
        existing: storedApiKeyFor({ record: existing, manifest: incoming }),
      }),
    },
  };
}

/** Admin/settings sandbox provider surface (mounted at /api/v1/settings/sandbox-providers). */
export function createSandboxProvidersRouter<TTransaction>(deps: SandboxProvidersRouterDeps<TTransaction>) {
  const getHandler: RouteHandler<typeof getSandboxProviderRoute> = async c => {
    const requestContext = deps.resolveRequestContext(c);
    const store = deps.sandboxProviderStore;
    const record = await store.getSandboxProvider(requestContext.tenant_id);
    if (record?.manifest.type !== 'daytona' && record?.manifest.type !== 'microsandbox') {
      return c.json({ error: { message: 'No sandbox provider configured' } }, 404);
    }
    const lastSwitch = await toWireLastSwitch(record);
    return c.json(
      {
        data: {
          manifest: redactSandboxProvider(record.manifest),
          ...(lastSwitch === undefined ? {} : { last_switch: lastSwitch }),
        },
      },
      200,
    );
  };

  /** Failures are listed only while the environment is still failed at the version the switch left, so fixing or re-saving it clears the warning. The reason is the environment's current one. */
  const toWireLastSwitch = async (record: SandboxProviderRecord): Promise<SandboxProviderLastSwitch | undefined> => {
    const stored = record.last_switch;
    if (stored === undefined) {
      return undefined;
    }
    if (stored.failed.length === 0) {
      return { rebased: stored.rebased, failed: [] };
    }
    const { data: environments } = await deps.sandboxEnvironmentStore.listEnvironments({
      tenant_id: record.tenant_id,
      limit: undefined,
      page_token: undefined,
    });
    const failed = stored.failed.flatMap(({ environment_id, reason, version }) => {
      const loaded = environments.find(item => item.environment.id === environment_id);
      return loaded?.version.status === 'failed' && (version === undefined || loaded.version.version === version)
        ? [{ environment_name: loaded.environment.name, reason: loaded.version.status_reason ?? reason }]
        : [];
    });
    return { rebased: stored.rebased, failed };
  };

  const putHandler: RouteHandler<typeof putSandboxProviderRoute> = async c => {
    const body: UpdateSandboxProviderRequest = c.req.valid('json');
    const requestContext = deps.resolveRequestContext(c);
    const store = deps.sandboxProviderStore;
    const incoming = body.manifest;
    const resolveManifest = (existing: SandboxProviderRecord | undefined): SandboxProviderManifest =>
      resolveManifestKey({ incoming, existing });
    try {
      const existing = await store.getSandboxProvider(requestContext.tenant_id);
      const resolved = resolveManifest(existing);
      await validateSandboxProviderAccess({
        manifest: resolved,
        tenant_id: requestContext.tenant_id,
        logger: deps.logger,
      });

      const outcome = await deps.withTransaction(async transaction => {
        const locked = await store.getSandboxProviderForUpdate(requestContext.tenant_id, transaction);
        const lockedResolved = resolveManifest(locked);
        const previousKey = storedApiKeyFor({ record: locked, manifest: lockedResolved });
        const keyChanged = previousKey !== undefined && previousKey !== lockedResolved.auth.api_key;

        const record = await store.upsertSandboxProvider(
          {
            tenant_id: requestContext.tenant_id,
            manifest: lockedResolved,
          },
          transaction,
        );

        await ensureReservedSandboxEnvironment({
          store: deps.sandboxEnvironmentStore,
          tenant_id: requestContext.tenant_id,
          created_by_subject: createdBySubjectFromRequestContext(requestContext),
          identity: resolveSandboxEnvironmentIdentity(lockedResolved),
          resetPending: keyChanged,
          transaction,
        });

        return { manifest: lockedResolved, previous: locked, next: record };
      });
      // Remote secret/provider calls stay outside the transaction above. Every save re-checks
      // for environments still built for another provider, so a crashed or partial rebase is
      // finished by the next save. The provider is already stored: a rebase failure is logged,
      // never turned into an error response.
      try {
        const result = await rebaseEnvironmentsOnProviderSwitch({
          deps: { sandboxEnvironmentStore: deps.sandboxEnvironmentStore, sandboxProviderStore: store },
          tenant_id: requestContext.tenant_id,
          previous: outcome.previous,
          next: outcome.next,
          logger: deps.logger,
        });
        if (result.rebased.length > 0 || result.failed.length > 0) {
          await store.setLastSwitch({
            tenant_id: requestContext.tenant_id,
            last_switch: { rebased: result.rebased.length, failed: result.failed },
          });
          deps.logger.info('Sandbox environments rebased onto the configured provider', {
            tenant_id: requestContext.tenant_id,
            rebased: result.rebased,
            failed: result.failed.map(item => item.environment_id),
          });
        }
      } catch (error) {
        if (error instanceof SandboxProviderChangedError) {
          deps.logger.info('Sandbox provider changed during the rebase; left to the newer save', {
            tenant_id: requestContext.tenant_id,
          });
        } else {
          deps.logger.error('Sandbox environments could not be rebased onto the configured provider', {
            tenant_id: requestContext.tenant_id,
            ...rebaseErrorLogFields(error),
          });
        }
      }
      return c.json(
        {
          data: {
            manifest: redactSandboxProvider(outcome.manifest),
          },
        },
        200,
      );
    } catch (error) {
      if (error instanceof MissingStoredSecretError) {
        throw new HTTPException(400, { message: 'API key is required', cause: error });
      }
      if (error instanceof OutboundUrlBlockedError) {
        throw new HTTPException(400, { message: error.message, cause: error });
      }
      if (isDaytonaPermissionError(error)) {
        throw new HTTPException(422, {
          message:
            'Sandbox provider denied access: the API key is missing required permissions. Grant write:sandboxes, write:snapshots, and delete:snapshots on the key, then try again.',
          cause: error,
        });
      }
      const authorizationMessage = getSandboxProviderAuthorizationErrorMessage(error);
      if (authorizationMessage !== undefined) {
        throw new HTTPException(422, { message: authorizationMessage, cause: error });
      }
      throw error;
    }
  };

  const testHandler: RouteHandler<typeof testSandboxProviderRoute> = async c => {
    const body: UpdateSandboxProviderRequest = c.req.valid('json');
    const requestContext = deps.resolveRequestContext(c);
    try {
      const existing = await deps.sandboxProviderStore.getSandboxProvider(requestContext.tenant_id);
      const result = await testSandboxProviderAccess({
        manifest: resolveManifestKey({ incoming: body.manifest, existing }),
        tenant_id: requestContext.tenant_id,
        logger: deps.logger,
      });
      return c.json({ data: result }, 200);
    } catch (error) {
      if (error instanceof MissingStoredSecretError) {
        throw new HTTPException(400, { message: 'API key is required', cause: error });
      }
      if (error instanceof OutboundUrlBlockedError) {
        throw new HTTPException(400, { message: error.message, cause: error });
      }
      throw error;
    }
  };

  const router = new OpenAPIHono();
  router.openapi(testSandboxProviderRoute, testHandler);
  router.openapi(getSandboxProviderRoute, getHandler);
  router.openapi(putSandboxProviderRoute, putHandler);
  return router;
}
