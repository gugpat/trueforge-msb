'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTrackAnalytics } from '@/analytics/AnalyticsProvider.js';
import { AnalyticsEvents } from '@/analytics/events.js';
import { Button } from '../../atoms/primitives/Button.js';
import ConfirmDeleteDialog from '../../atoms/primitives/ConfirmDeleteDialog.js';
import { Icon } from '../../icons/Icon.js';
import { isSandboxProviderConfig } from '../../plugins/trueforge-agent-server-adapter/catalogs/sandboxProviderCatalog.js';
import { useCatalogServer } from '../../server/ServerContext.js';
import type {
  SandboxProviderBase,
  SandboxProviderCatalogEntry,
  SandboxProviderConfig,
  SandboxProviderTestResult,
} from '../../server/types.js';
import { getErrorMessage } from '../../utils/getErrorMessage.js';
import { useToasterOptional } from '../ToasterContainer.js';
import ConfigureSandboxForm, { type SandboxConfigDraft } from './ConfigureSandboxForm.js';
import {
  describeSandboxProviderTest,
  SANDBOX_PROVIDER_TEST_FAILED_LABEL,
  type SandboxProviderHealth,
} from './sandboxProviderTest.js';

/** Drops the draft's `apiKey` so it is sent separately from the provider settings. */
const configFrom = (draft: SandboxConfigDraft): SandboxProviderConfig => {
  if (draft.type === 'daytona') {
    return {
      type: 'daytona',
      execTimeoutMs: draft.execTimeoutMs,
      autoStopIntervalInMinutes: draft.autoStopIntervalInMinutes,
      autoArchiveIntervalInMinutes: draft.autoArchiveIntervalInMinutes,
      autoDeleteIntervalInMinutes: draft.autoDeleteIntervalInMinutes,
    };
  }
  return {
    type: 'microsandbox',
    gatewayUrl: draft.gatewayUrl,
    execTimeoutMs: draft.execTimeoutMs,
    idleTimeoutMinutes: draft.idleTimeoutMinutes,
    maxDurationMinutes: draft.maxDurationMinutes,
  };
};

const switchConfirmationText = (name: string) =>
  `Switch to ${name}: All sandbox environments will be rebuilt on the new provider. Running sandboxes of the previous provider will no longer be used. Secret values must then be re-entered in each environment.`;

const ProviderHealth = ({ health }: { health: SandboxProviderHealth | 'checking' | null }) => {
  if (health === 'checking') {
    return <span className="text-sm text-text-secondary">Checking connection…</span>;
  }
  // Hosts without a test endpoint keep the former fixed label: a saved provider counts as connected.
  const { tone, label } = health ?? { tone: 'ok', label: 'Connected' };
  const toneClass = tone === 'ok' ? 'text-success-bg' : 'text-failure-bg';
  return (
    <span role="status" className={`inline-flex items-center gap-1.5 text-sm font-medium ${toneClass}`}>
      <span className={`size-2 rounded-full ${tone === 'ok' ? 'bg-success-bg' : 'bg-failure-bg'}`} aria-hidden />
      {label}
    </span>
  );
};

const SandboxSettings = () => {
  const { sandboxCatalog } = useCatalogServer();
  const toaster = useToasterOptional();
  const track = useTrackAnalytics();

  const [providers, setProviders] = useState<SandboxProviderBase[]>([]);
  const [catalog, setCatalog] = useState<SandboxProviderCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [createEntry, setCreateEntry] = useState<SandboxProviderCatalogEntry | null>(null);
  const [updateProvider, setUpdateProvider] = useState<SandboxProviderBase | null>(null);
  // Switching replaces the singleton provider: confirm first, then collect the new provider's settings.
  const [pendingSwitch, setPendingSwitch] = useState<SandboxProviderCatalogEntry | null>(null);
  const [switchEntry, setSwitchEntry] = useState<SandboxProviderCatalogEntry | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<SandboxProviderBase | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Status dots come from a real connection test; 'checking' covers the moment before its answer.
  const [healthById, setHealthById] = useState<Record<string, SandboxProviderHealth | 'checking'>>({});

  // Save right after opening the page: the slower test of the old settings must not overwrite the newer result.
  const latestTestByProvider = useRef(new Map<string, number>());
  // Opening the page or a plain refresh must not hit the gateway again; only a changed provider or a save does.
  const testedConfig = useRef(new Map<string, string>());

  const testProvider = useCallback(
    async (provider: SandboxProviderBase) => {
      const test = sandboxCatalog?.testSandboxProvider;
      if (test === undefined) return;
      const testNumber = (latestTestByProvider.current.get(provider.id) ?? 0) + 1;
      latestTestByProvider.current.set(provider.id, testNumber);
      setHealthById(current => ({ ...current, [provider.id]: 'checking' }));
      let health: SandboxProviderHealth;
      let outcome: 'ok' | 'error';
      try {
        // No apiKey: the server tests with the stored key.
        health = describeSandboxProviderTest(await test(provider));
        outcome = health.tone;
      } catch {
        health = { tone: 'error', label: SANDBOX_PROVIDER_TEST_FAILED_LABEL };
        outcome = 'error';
      }
      if (latestTestByProvider.current.get(provider.id) !== testNumber) return;
      setHealthById(current => ({ ...current, [provider.id]: health }));
      track(AnalyticsEvents.Settings.SANDBOX_PROVIDER_TESTED, { provider_name: provider.name, outcome });
    },
    [sandboxCatalog, track],
  );

  const refresh = useCallback(
    async ({ quiet = false }: { quiet?: boolean } = {}) => {
      if (!sandboxCatalog) return;
      if (!quiet) setLoading(true);
      setError(null);
      try {
        const [listed, available] = await Promise.all([
          sandboxCatalog.listSandboxProviders(),
          sandboxCatalog.getSandboxProviderCatalog(),
        ]);
        setProviders(listed);
        setCatalog(available);
      } catch (err) {
        setError(getErrorMessage(err, 'Failed to load sandbox providers'));
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [sandboxCatalog],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Re-checks run for providers whose settings changed and after every save, not on a plain refresh.
  useEffect(() => {
    for (const provider of providers) {
      const config = JSON.stringify(provider);
      if (testedConfig.current.get(provider.id) === config) continue;
      testedConfig.current.set(provider.id, config);
      void testProvider(provider);
    }
  }, [providers, testProvider]);

  // Tenant/UI-wide: only one sandbox provider may be configured at a time.
  const hasConfiguredProvider = providers.length > 0;
  const availableEntries = useMemo(() => {
    const connectedCatalogIds = new Set(providers.map(provider => provider.catalogId));
    return catalog.filter(entry => !connectedCatalogIds.has(entry.id));
  }, [catalog, providers]);

  const formInitialConfig = useMemo(() => {
    const source = updateProvider ?? switchEntry ?? createEntry;
    if (source == null || !isSandboxProviderConfig(source)) return null;
    return source;
  }, [updateProvider, switchEntry, createEntry]);

  if (!sandboxCatalog) {
    return <p className="text-sm text-text-secondary">Sandbox provider catalog is not available.</p>;
  }

  const runMutation = async (fn: () => Promise<void>, setMutationError = setError) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      // A new API key leaves the provider's shape unchanged, so a save always re-tests.
      testedConfig.current.clear();
      await refresh({ quiet: true });
    } catch (err) {
      setMutationError(getErrorMessage(err, 'Request failed'));
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async (draft: SandboxConfigDraft) => {
    if (!createEntry) return;
    setFormError(null);
    await runMutation(async () => {
      await sandboxCatalog.createSandboxProvider({
        catalogId: createEntry.id,
        name: createEntry.name,
        ...configFrom(draft),
        apiKey: draft.apiKey,
      });
    }, setFormError);
    setCreateEntry(null);
    setTimeout(() => {
      toaster?.showSuccess({ title: `${createEntry.name} configured` });
      track(AnalyticsEvents.Settings.SANDBOX_PROVIDER_SAVED, { provider_name: createEntry.name, mode: 'create' });
    }, 0);
  };

  const handleUpdate = async (draft: SandboxConfigDraft) => {
    if (!updateProvider) return;
    setFormError(null);
    await runMutation(async () => {
      await sandboxCatalog.updateSandboxProvider({
        id: updateProvider.id,
        ...configFrom(draft),
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
      });
    }, setFormError);
    setUpdateProvider(null);
    setTimeout(() => {
      toaster?.showSuccess({ title: `${updateProvider.name} updated` });
      track(AnalyticsEvents.Settings.SANDBOX_PROVIDER_SAVED, { provider_name: updateProvider.name, mode: 'update' });
    }, 0);
  };

  const handleSwitch = async (draft: SandboxConfigDraft) => {
    const current = providers[0];
    if (!switchEntry || !current) return;
    setFormError(null);
    await runMutation(async () => {
      await sandboxCatalog.updateSandboxProvider({
        id: current.id,
        ...configFrom(draft),
        apiKey: draft.apiKey,
      });
    }, setFormError);
    setSwitchEntry(null);
    setTimeout(() => {
      toaster?.showSuccess({ title: `Switched to ${switchEntry.name}` });
      track(AnalyticsEvents.Settings.SANDBOX_PROVIDER_SAVED, { provider_name: switchEntry.name, mode: 'switch' });
    }, 0);
  };

  const handleConfirmSwitch = () => {
    setFormError(null);
    setCreateEntry(null);
    setUpdateProvider(null);
    setSwitchEntry(pendingSwitch);
    setPendingSwitch(null);
  };

  const handleTestDraft = (draft: SandboxConfigDraft): Promise<SandboxProviderTestResult> => {
    const test = sandboxCatalog.testSandboxProvider;
    if (test === undefined) return Promise.reject(new Error('Connection test is not available'));
    const id = updateProvider?.id ?? providers[0]?.id ?? (switchEntry ?? createEntry)?.id ?? '';
    return test({ id, ...configFrom(draft), ...(draft.apiKey ? { apiKey: draft.apiKey } : {}) });
  };

  const closeRemoveDialog = () => {
    if (busy) return;
    setPendingRemoval(null);
    setRemoveError(null);
  };

  const handleRemove = (provider: SandboxProviderBase) => {
    const deleteSandboxProvider = sandboxCatalog.deleteSandboxProvider;
    if (!deleteSandboxProvider) return;
    setRemoveError(null);
    void runMutation(async () => {
      await deleteSandboxProvider({ id: provider.id });
      track(AnalyticsEvents.Settings.SANDBOX_PROVIDER_DELETED, { provider_name: provider.name });
      setPendingRemoval(null);
    }, setRemoveError).catch(() => {});
  };

  const formOpen = createEntry != null || updateProvider != null || switchEntry != null;
  const isUpdate = updateProvider != null;
  const formTitle = updateProvider
    ? `Update ${updateProvider.name}`
    : (switchEntry ?? createEntry)
      ? `Configure ${(switchEntry ?? createEntry)?.name}`
      : 'Configure sandbox provider';

  return (
    <>
      <h3 className="text-xl font-semibold tracking-tight text-text-primary">Sandbox providers</h3>
      <p className="mt-1 text-sm text-text-secondary">
        Choose a provider that runs sandboxes for code, files and shell commands. Only one can be active at a time.
      </p>

      {error ? (
        <p className="mt-3 rounded-md border border-failure-bg/30 bg-failure-bg/10 px-3 py-2 text-sm text-failure-bg">
          {error}
        </p>
      ) : null}

      <div className="mt-4 flex-1 overflow-y-auto">
        {loading ? (
          <p className="text-sm text-text-secondary">Loading sandbox providers…</p>
        ) : (
          <div className="space-y-6">
            {providers.length > 0 ? (
              <section>
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">
                  Configured · {providers.length}
                </h4>
                <div className="overflow-hidden rounded-xl border border-border bg-card-bg">
                  {providers.map(provider => (
                    <article
                      key={provider.id}
                      className="flex flex-col gap-3 border-b border-border p-3 last:border-b-0"
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <span
                            className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary-bg text-text-primary"
                            aria-hidden
                          >
                            <Icon name="cube" className="size-4.5" />
                          </span>
                          <div className="min-w-0">
                            <h5 className="truncate text-sm font-medium text-text-primary">{provider.name}</h5>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2.5 sm:justify-end">
                          <ProviderHealth
                            health={sandboxCatalog.testSandboxProvider ? (healthById[provider.id] ?? 'checking') : null}
                          />
                          {sandboxCatalog.testSandboxProvider ? (
                            <Button.Secondary
                              size="small"
                              type="button"
                              disabled={busy || healthById[provider.id] === 'checking'}
                              onClick={() => void testProvider(provider)}
                            >
                              Test connection
                            </Button.Secondary>
                          ) : null}
                          <Button.Secondary
                            size="small"
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setFormError(null);
                              setCreateEntry(null);
                              setUpdateProvider(provider);
                            }}
                          >
                            Update
                          </Button.Secondary>

                          {sandboxCatalog.deleteSandboxProvider ? (
                            <Button.Ghost
                              size="small"
                              className="text-text-secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setRemoveError(null);
                                setPendingRemoval(provider);
                              }}
                            >
                              Remove
                            </Button.Ghost>
                          ) : null}
                        </div>
                      </div>
                      {provider.lastSwitch !== undefined && provider.lastSwitch.failed.length > 0 ? (
                        <p
                          role="alert"
                          className="rounded-md border border-warning-bg/30 bg-warning-bg/10 px-3 py-2 text-sm text-text-primary"
                        >
                          Last provider switch: {provider.lastSwitch.failed.length} environment
                          {provider.lastSwitch.failed.length === 1 ? '' : 's'} could not be rebuilt (
                          {provider.lastSwitch.failed.map(item => item.environmentName).join(', ')}). Open them under
                          Environments to see why and save them again.
                        </p>
                      ) : null}
                    </article>
                  ))}{' '}
                </div>
              </section>
            ) : null}

            {!hasConfiguredProvider || availableEntries.length > 0 ? (
              <section>
                <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">
                  Available · {availableEntries.length}
                </h4>
                {availableEntries.length === 0 ? (
                  <p className="text-sm text-text-secondary">
                    {catalog.length > 0
                      ? 'All catalog providers are configured.'
                      : 'No sandbox providers in the catalog.'}
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-border bg-card-bg">
                    {availableEntries.map(entry => (
                      <article
                        key={entry.id}
                        className="flex flex-col gap-3 border-b border-border p-3 last:border-b-0 sm:flex-row sm:items-center"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <span
                            className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary-bg text-text-primary"
                            aria-hidden
                          >
                            <Icon name="cube" className="size-4.5" />
                          </span>
                          <div className="min-w-0">
                            <h5 className="truncate text-sm font-medium text-text-primary">{entry.name}</h5>
                          </div>
                        </div>

                        <Button.Secondary
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (hasConfiguredProvider) {
                              setPendingSwitch(entry);
                              return;
                            }
                            setFormError(null);
                            setUpdateProvider(null);
                            setCreateEntry(entry);
                          }}
                        >
                          {hasConfiguredProvider ? 'Switch' : 'Configure'}
                        </Button.Secondary>
                      </article>
                    ))}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        )}
      </div>

      {pendingRemoval ? (
        <ConfirmDeleteDialog
          title="Remove sandbox provider?"
          description={`“${pendingRemoval.name}” will stop running sandboxes for code, files and shell commands.`}
          busy={busy}
          error={removeError}
          onCancel={closeRemoveDialog}
          onConfirm={() => {
            handleRemove(pendingRemoval);
          }}
        />
      ) : null}

      {pendingSwitch ? (
        <ConfirmDeleteDialog
          title="Provider wechseln?"
          description={switchConfirmationText(pendingSwitch.name)}
          confirmLabel="Wechseln"
          onCancel={() => {
            setPendingSwitch(null);
          }}
          onConfirm={handleConfirmSwitch}
        />
      ) : null}

      <ConfigureSandboxForm
        open={formOpen}
        onOpenChange={open => {
          if (!open) {
            setFormError(null);
            setCreateEntry(null);
            setUpdateProvider(null);
            setSwitchEntry(null);
          }
        }}
        onSave={isUpdate ? handleUpdate : switchEntry ? handleSwitch : handleCreate}
        title={formTitle}
        description={
          isUpdate
            ? 'Update this sandbox provider. Leave API key blank to keep the existing key.'
            : 'Configure this sandbox provider. API key is never stored in the catalog.'
        }
        initialConfig={formInitialConfig}
        requireApiKey={!isUpdate}
        busy={busy}
        error={formError}
        {...(sandboxCatalog.testSandboxProvider ? { onTest: handleTestDraft } : {})}
      />
    </>
  );
};

export default SandboxSettings;
