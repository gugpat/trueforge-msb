/**
 * Sandbox environments API (mounted at /api/v1/sandbox-environments).
 * Snapshot builds are not started here — versions land in `pending` for a future controller.
 * Networking secrets sync to Daytona on create/update (plaintext is never persisted).
 */
import { DaytonaError } from '@daytona/sdk';
import { OpenAPIHono, type RouteHandler } from '@hono/zod-openapi';
import { InvalidPageTokenError } from '@truefoundry/trueforge-core/agent-session';
import { MicrosandboxGatewayError } from '@truefoundry/trueforge-core/core';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Logger } from 'winston';
import type { Authorizer } from '../auth/authorizer';
import {
  canManageOrDeleteEnvironment,
  createdBySubjectFromRequestContext,
  type ResolveRequestContext,
} from '../auth/identity';
import type { IAgentStore } from '../db/agentStore';
import {
  SandboxEnvironmentDefaultConflictError,
  SandboxEnvironmentDisabledError,
  SandboxEnvironmentNameConflictError,
  SandboxEnvironmentVersionConflictError,
  type ExistingSandboxEnvironmentVersion,
  type ISandboxEnvironmentStore,
  type SandboxEnvironmentWithVersion,
} from '../db/sandboxEnvironmentStore';
import type { ISandboxProviderStore, SandboxProviderRecord } from '../db/sandboxProviderStore';
import {
  createSandboxEnvironmentRoute,
  deleteSandboxEnvironmentRoute,
  getSandboxEnvironmentRoute,
  listSandboxEnvironmentAgentsRoute,
  listSandboxEnvironmentsRoute,
  patchSandboxEnvironmentRoute,
  putSandboxEnvironmentRoute,
  rebuildSandboxEnvironmentRoute,
} from '../routes/sandboxEnvironmentRoutes';
import { isProviderSwitchSecretsFailure } from '../sandbox/environment/switchProvider';
import {
  deleteSandboxEnvironmentSecrets,
  SandboxEnvironmentSecretSyncError,
  syncSandboxEnvironmentSecrets,
} from '../sandbox/environment/syncSecrets';
import {
  buildNextVersion,
  isBuiltElsewhere,
  redactManifestSecrets,
  resolveSandboxEnvironmentIdentity,
} from '../sandbox/environment/version';
import {
  getSandboxProviderAuthorizationErrorMessage,
  toSandboxGatewayRejectionMessage,
  toSandboxProviderFromRecord,
} from '../sandbox/providerUtils';
import {
  RESERVED_SANDBOX_ENVIRONMENT_NAME,
  type CreateSandboxEnvironmentRequest,
  type PatchSandboxEnvironmentRequest,
  type SandboxEnvironment,
  type UpdateSandboxEnvironmentRequest,
} from '../schemas/sandboxEnvironment';
import { MissingStoredSecretError } from '../utils/secretRedaction';

const FORBIDDEN_SANDBOX_ENVIRONMENT_WRITE = 'User does not have permission to edit Sandbox environment';

/** Shared by the delete pre-check and the store's race-safe backstop, so both answer alike. */
function defaultEnvironmentDeleteRejection(name: string): string {
  return `Sandbox environment "${name}" is the default and cannot be deleted`;
}

/** Shared by the disable pre-check and the store's race-safe backstop. */
function defaultEnvironmentDisableRejection(name: string): string {
  return `Sandbox environment "${name}" is the default and cannot be disabled. Make another one the default first.`;
}

function reservedEnvironmentDeleteRejection(): string {
  return `Sandbox environment "${RESERVED_SANDBOX_ENVIRONMENT_NAME}" cannot be deleted`;
}

export interface SandboxEnvironmentsRouterDeps<TTransaction> {
  sandboxEnvironmentStore: ISandboxEnvironmentStore<TTransaction>;
  authorizer: Authorizer;
  resolveAgentStore: (c: Context) => IAgentStore<TTransaction>;
  sandboxProviderStore: ISandboxProviderStore<TTransaction>;
  resolveRequestContext: ResolveRequestContext;
  logger: Logger;
}

function toSandboxEnvironment({ environment, version }: SandboxEnvironmentWithVersion): SandboxEnvironment {
  const { type, sandbox_provider, gateway_url, ...manifest } = version.manifest;
  void type;
  return {
    id: environment.id,
    name: environment.name,
    description: environment.description,
    lifecycle_stage: environment.lifecycle_stage,
    enabled: environment.enabled,
    is_default: environment.is_default,
    status: version.status,
    status_reason: version.status_reason,
    build: { provider_type: sandbox_provider, gateway_url: gateway_url ?? null, build_ref: version.external_ref },
    manifest: redactManifestSecrets(manifest),
    created_by_subject: environment.created_by_subject,
    created_at: environment.created_at,
    updated_at: environment.updated_at,
  };
}

/** Resolve the tenant sandbox provider record, if configured. */
async function resolveSandboxProviderRecord(
  providerStore: ISandboxProviderStore,
  tenant_id: string,
): Promise<SandboxProviderRecord | undefined> {
  return providerStore.getSandboxProvider(tenant_id);
}

function sandboxEnvironmentSecretHttpError(error: unknown): { status: 422 | 502; message: string } | undefined {
  if (!(error instanceof SandboxEnvironmentSecretSyncError)) {
    return undefined;
  }
  const authorizationMessage = getSandboxProviderAuthorizationErrorMessage(error.cause);
  if (authorizationMessage !== undefined) {
    return { status: 422, message: authorizationMessage };
  }
  if (error.cause instanceof MicrosandboxGatewayError) {
    const message = toSandboxGatewayRejectionMessage(error.cause);
    return { status: error.cause.status >= 400 && error.cause.status < 500 ? 422 : 502, message };
  }
  const statusCode = error.cause instanceof DaytonaError ? error.cause.statusCode : undefined;
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return { status: 422, message: error.message };
  }
  return { status: 502, message: error.message };
}

/** CRUD for sandbox environments. */
export function createSandboxEnvironmentsRouter<TTransaction>(
  deps: SandboxEnvironmentsRouterDeps<TTransaction>,
): OpenAPIHono {
  const { sandboxEnvironmentStore: store, resolveAgentStore, resolveRequestContext, logger } = deps;

  /** Agents using the environment, split into the names the caller may read and a count of the rest. */
  const listUsingAgents = async ({
    c,
    environment_name,
  }: {
    c: Context;
    environment_name: string;
  }): Promise<{ names: string[]; hidden_count: number }> => {
    const context = resolveRequestContext(c);
    const agentStore = resolveAgentStore(c);
    const all = await agentStore.listAgentNamesUsingSandboxEnvironment({
      tenant_id: context.tenant_id,
      environment_name,
    });
    const access = await deps.authorizer.listAgentAccess({ context, action: 'read' });
    if (access.kind === 'all') {
      return { names: [...all], hidden_count: 0 };
    }
    const readable = await agentStore.listAgents({
      tenant_id: context.tenant_id,
      external_ids: access.agent_external_ids,
      agent_name: undefined,
      limit: undefined,
      page_token: undefined,
    });
    const readableNames = new Set(readable.data.map(agent => agent.name));
    const names = all.filter(agentName => readableNames.has(agentName));
    return { names, hidden_count: all.length - names.length };
  };

  const listHandler: RouteHandler<typeof listSandboxEnvironmentsRoute> = async c => {
    const { tenant_id } = resolveRequestContext(c);
    const { limit, page_token: pageToken } = c.req.valid('query');
    try {
      const listed = await store.listEnvironments({
        tenant_id,
        limit,
        page_token: pageToken,
      });
      return c.json({ data: listed.data.map(toSandboxEnvironment), pagination: listed.pagination }, 200);
    } catch (error) {
      if (error instanceof InvalidPageTokenError) {
        throw new HTTPException(400, { message: error.message, cause: error });
      }
      throw error;
    }
  };

  const getHandler: RouteHandler<typeof getSandboxEnvironmentRoute> = async c => {
    const { tenant_id } = resolveRequestContext(c);
    const { name } = c.req.valid('param');
    const loaded = await store.getEnvironment({
      tenant_id,
      name,
    });
    if (!loaded) {
      return c.json({ error: { message: `Sandbox environment not found: ${name}` } }, 404);
    }
    return c.json({ data: toSandboxEnvironment(loaded) }, 200);
  };

  type WriteSandboxEnvironmentOutcome =
    { kind: 'saved'; environment: SandboxEnvironment } | { kind: 'error'; status: 409 | 422; message: string };

  async function writeSandboxEnvironment({
    c,
    body,
    mode,
    existing,
    force_new_external_ref = false,
  }: {
    c: Context;
    body: CreateSandboxEnvironmentRequest | UpdateSandboxEnvironmentRequest;
    mode: 'create' | 'upsert';
    existing: SandboxEnvironmentWithVersion | undefined;
    /** A rebuild: a `ready` build is idempotent at the gateway, so a retry needs a new ref. */
    force_new_external_ref?: boolean;
  }): Promise<WriteSandboxEnvironmentOutcome> {
    const requestContext = resolveRequestContext(c);
    const { manifest } = body;
    // Persist under the existing owner so store owner filters still match when a
    // TrueFoundry tenant-admin updates another subject's environment.
    const created_by_subject =
      existing?.environment.created_by_subject ?? createdBySubjectFromRequestContext(requestContext);

    try {
      const provider = await resolveSandboxProviderRecord(deps.sandboxProviderStore, requestContext.tenant_id);
      if (provider === undefined) {
        return { kind: 'error', status: 422, message: 'No sandbox provider configured' };
      }
      const identity = resolveSandboxEnvironmentIdentity(provider.manifest);
      // Built at another provider or gateway: neither its secrets nor its build exist here, so start over.
      const builtElsewhere =
        existing !== undefined && isBuiltElsewhere({ manifest: existing.version.manifest, identity });
      const reusable = builtElsewhere ? undefined : existing;
      const existingSecrets = reusable
        ? await store.listSecretsByEnvironment({ environment_id: reusable.environment.id })
        : [];
      const synced_secrets = await syncSandboxEnvironmentSecrets({
        secrets: manifest.networking?.secrets ?? [],
        previous: reusable?.version.manifest.networking?.secrets ?? [],
        existing: existingSecrets,
        provider: toSandboxProviderFromRecord({
          record: provider,
          tenant_id: requestContext.tenant_id,
          logger,
        }),
        description: `Secret value of environment ${manifest.name}`,
      });

      const writeInput = {
        tenant_id: requestContext.tenant_id,
        name: manifest.name,
        description: manifest.description ?? '',
        created_by_subject,
        synced_secrets,
        buildVersion: ({
          environment_id,
          existing_version,
          existing_manifest,
          existing_external_ref,
        }: ExistingSandboxEnvironmentVersion) => {
          // A rebuild retries the failed version it read; a concurrent rebuild or save already replaced it.
          if (
            force_new_external_ref &&
            existing !== undefined &&
            (environment_id !== existing.environment.id || existing_version !== existing.version.version)
          ) {
            return Promise.reject(
              new SandboxEnvironmentVersionConflictError({ environment_id, version: existing.version.version }),
            );
          }
          return Promise.resolve({
            ...buildNextVersion({
              ...(existing_version !== undefined ? { existing_version } : {}),
              ...(existing_manifest ? { previous_manifest: existing_manifest } : {}),
              ...(existing_external_ref ? { previous_external_ref: existing_external_ref } : {}),
              manifest,
              identity,
              force_new_external_ref: builtElsewhere || force_new_external_ref,
            }),
            created_by_subject,
          });
        },
      };
      const result =
        mode === 'create' ? await store.createEnvironment(writeInput) : await store.upsertEnvironment(writeInput);

      return { kind: 'saved', environment: toSandboxEnvironment(result) };
    } catch (error) {
      if (error instanceof SandboxEnvironmentNameConflictError) {
        return { kind: 'error', status: 409, message: error.message };
      }
      if (error instanceof SandboxEnvironmentVersionConflictError) {
        return { kind: 'error', status: 409, message: 'Sandbox environment was updated concurrently; retry' };
      }
      if (error instanceof MissingStoredSecretError) {
        throw new HTTPException(400, { message: 'Secret value is required', cause: error });
      }
      const secretError = sandboxEnvironmentSecretHttpError(error);
      if (secretError !== undefined) {
        throw new HTTPException(secretError.status, { message: secretError.message, cause: error });
      }
      throw error;
    }
  }

  const createHandler: RouteHandler<typeof createSandboxEnvironmentRoute> = async c => {
    const requestContext = resolveRequestContext(c);
    const body = c.req.valid('json');
    if (!canManageOrDeleteEnvironment(requestContext, { action: 'create', name: body.manifest.name })) {
      return c.json({ error: { message: FORBIDDEN_SANDBOX_ENVIRONMENT_WRITE } }, 403);
    }
    const existing = await store.getEnvironment({ tenant_id: requestContext.tenant_id, name: body.manifest.name });
    if (existing) {
      return c.json({ error: { message: `Sandbox environment with name ${body.manifest.name} already exists` } }, 409);
    }
    const outcome = await writeSandboxEnvironment({ c, body, mode: 'create', existing });
    if (outcome.kind === 'error') {
      return c.json({ error: { message: outcome.message } }, outcome.status);
    }
    return c.json({ data: outcome.environment }, 201);
  };

  // Create-or-update keyed by manifest.name. Reserved `"default"` is rejected by the
  // request schema (400) and {@link canManageOrDeleteEnvironment}; delete uses
  // {@link reservedEnvironmentDeleteRejection}.
  const putHandler: RouteHandler<typeof putSandboxEnvironmentRoute> = async c => {
    const body = c.req.valid('json');
    const requestContext = resolveRequestContext(c);
    if (!canManageOrDeleteEnvironment(requestContext, { action: 'edit', name: body.manifest.name })) {
      return c.json({ error: { message: FORBIDDEN_SANDBOX_ENVIRONMENT_WRITE } }, 403);
    }
    const existing = await store.getEnvironment({
      tenant_id: requestContext.tenant_id,
      name: body.manifest.name,
    });
    const outcome = await writeSandboxEnvironment({ c, body, mode: 'upsert', existing });
    if (outcome.kind === 'error') {
      return c.json({ error: { message: outcome.message } }, outcome.status);
    }
    return c.json({ data: outcome.environment }, 200);
  };

  const listAgentsHandler: RouteHandler<typeof listSandboxEnvironmentAgentsRoute> = async c => {
    const { tenant_id } = resolveRequestContext(c);
    const { name } = c.req.valid('param');
    if (!(await store.getEnvironment({ tenant_id, name }))) {
      return c.json({ error: { message: `Sandbox environment not found: ${name}` } }, 404);
    }
    const { names, hidden_count } = await listUsingAgents({ c, environment_name: name });
    return c.json({ data: names.map(agentName => ({ name: agentName })), hidden_count }, 200);
  };

  const rebuildHandler: RouteHandler<typeof rebuildSandboxEnvironmentRoute> = async c => {
    const requestContext = resolveRequestContext(c);
    const { name } = c.req.valid('param');
    if (!canManageOrDeleteEnvironment(requestContext, { action: 'edit', name })) {
      return c.json({ error: { message: FORBIDDEN_SANDBOX_ENVIRONMENT_WRITE } }, 403);
    }
    const existing = await store.getEnvironment({ tenant_id: requestContext.tenant_id, name });
    if (!existing) {
      return c.json({ error: { message: `Sandbox environment not found: ${name}` } }, 404);
    }
    if (existing.version.status !== 'failed') {
      return c.json(
        { error: { message: `Sandbox environment "${name}" is not failed; only failed builds can be rebuilt` } },
        409,
      );
    }
    const { status_reason } = existing.version;
    if (isProviderSwitchSecretsFailure(status_reason)) {
      return c.json({ error: { message: status_reason } }, 409);
    }
    // The redacted stored manifest round-trips: redacted secret values keep the stored ones.
    const body: UpdateSandboxEnvironmentRequest = { manifest: toSandboxEnvironment(existing).manifest };
    const outcome = await writeSandboxEnvironment({ c, body, mode: 'upsert', existing, force_new_external_ref: true });
    if (outcome.kind === 'error') {
      return c.json({ error: { message: outcome.message } }, outcome.status);
    }
    return c.json({ data: outcome.environment }, 200);
  };

  const deleteHandler: RouteHandler<typeof deleteSandboxEnvironmentRoute> = async c => {
    const requestContext = resolveRequestContext(c);
    const { tenant_id } = requestContext;
    const { name } = c.req.valid('param');
    if (name === RESERVED_SANDBOX_ENVIRONMENT_NAME) {
      return c.json({ error: { message: reservedEnvironmentDeleteRejection() } }, 409);
    }
    if (!canManageOrDeleteEnvironment(requestContext, { action: 'delete', name })) {
      return c.json({ error: { message: FORBIDDEN_SANDBOX_ENVIRONMENT_WRITE } }, 403);
    }
    const { names, hidden_count } = await listUsingAgents({ c, environment_name: name });
    if (names.length > 0 || hidden_count > 0) {
      const hidden = hidden_count > 0 ? `${String(hidden_count)} agent(s) you cannot see` : undefined;
      const referenced = [...(names.length > 0 ? [names.join(', ')] : []), ...(hidden ? [hidden] : [])].join(' and ');
      return c.json(
        { error: { message: `Sandbox environment "${name}" is referenced by agent(s): ${referenced}` } },
        409,
      );
    }
    const provider = await resolveSandboxProviderRecord(deps.sandboxProviderStore, tenant_id);
    if (provider === undefined) {
      return c.json({ error: { message: 'No sandbox provider configured' } }, 422);
    }
    try {
      const deletedEnvironmentId = await store.deleteEnvironment({
        tenant_id,
        name,
      });
      if (deletedEnvironmentId === undefined) {
        return c.json({}, 200);
      }

      const secrets = await store.listSecretsByEnvironment({ environment_id: deletedEnvironmentId });
      if (secrets.length > 0) {
        await deleteSandboxEnvironmentSecrets({
          secrets,
          provider: toSandboxProviderFromRecord({
            record: provider,
            tenant_id,
            logger,
          }),
        });
      }
      await store.deleteSecretsByEnvironment({ environment_id: deletedEnvironmentId });
      return c.json({}, 200);
    } catch (error) {
      if (error instanceof SandboxEnvironmentDefaultConflictError) {
        return c.json({ error: { message: defaultEnvironmentDeleteRejection(name) } }, 409);
      }
      const secretError = sandboxEnvironmentSecretHttpError(error);
      if (secretError !== undefined) {
        throw new HTTPException(secretError.status, { message: secretError.message, cause: error });
      }
      throw error;
    }
  };

  const patchHandler: RouteHandler<typeof patchSandboxEnvironmentRoute> = async c => {
    const requestContext = resolveRequestContext(c);
    const { tenant_id } = requestContext;
    const { name } = c.req.valid('param');
    const body: PatchSandboxEnvironmentRequest = c.req.valid('json');

    if (!canManageOrDeleteEnvironment(requestContext, { action: 'patch', name })) {
      return c.json({ error: { message: FORBIDDEN_SANDBOX_ENVIRONMENT_WRITE } }, 403);
    }

    const existing = await store.getEnvironment({ tenant_id, name });
    if (!existing) {
      return c.json({ error: { message: `Sandbox environment not found: ${name}` } }, 404);
    }
    if (body.enabled === false && existing.environment.is_default) {
      return c.json({ error: { message: defaultEnvironmentDisableRejection(name) } }, 409);
    }

    let updated: SandboxEnvironmentWithVersion | undefined = existing;
    try {
      // Apply enabled first so `{ enabled: true, is_default: true }` can claim the slot in one call.
      if (body.enabled !== undefined) {
        updated = await store.setEnvironmentEnabled({ tenant_id, name, enabled: body.enabled });
      }
      if (body.is_default === true) {
        updated = await store.setDefaultEnvironment({ tenant_id, name });
      } else if (body.is_default === false) {
        updated = await store.clearDefaultEnvironment({ tenant_id, name });
      }
    } catch (error) {
      if (error instanceof SandboxEnvironmentDisabledError) {
        return c.json({ error: { message: `Sandbox environment "${name}" is disabled; enable it first` } }, 409);
      }
      if (error instanceof SandboxEnvironmentDefaultConflictError) {
        // Disable raced with set-default, or a concurrent default move during set-default.
        if (body.enabled === false) {
          return c.json({ error: { message: defaultEnvironmentDisableRejection(name) } }, 409);
        }
        return c.json({ error: { message: 'Default sandbox environment was changed concurrently; retry' } }, 409);
      }
      throw error;
    }
    if (!updated) {
      return c.json({ error: { message: `Sandbox environment not found: ${name}` } }, 404);
    }
    return c.json({ data: toSandboxEnvironment(updated) }, 200);
  };

  const router = new OpenAPIHono();
  router.openapi(listSandboxEnvironmentsRoute, listHandler);
  router.openapi(getSandboxEnvironmentRoute, getHandler);
  router.openapi(listSandboxEnvironmentAgentsRoute, listAgentsHandler);
  router.openapi(createSandboxEnvironmentRoute, createHandler);
  router.openapi(putSandboxEnvironmentRoute, putHandler);
  router.openapi(patchSandboxEnvironmentRoute, patchHandler);
  router.openapi(rebuildSandboxEnvironmentRoute, rebuildHandler);
  router.openapi(deleteSandboxEnvironmentRoute, deleteHandler);
  return router;
}
