'use client';

import { useEffect, useState, type FormEvent } from 'react';

import { cn } from '../../atoms/lib/cn.js';
import { auiInputClass } from '../../atoms/lib/inputClasses.js';
import { Accordion, AccordionDetails, AccordionSummary } from '../../atoms/primitives/Accordion.js';
import { Button } from '../../atoms/primitives/Button.js';
import { CenteredModal } from '../../atoms/primitives/CenteredModal.js';
import { Icon } from '../../icons/Icon.js';
import type { DaytonaSandboxConfig, SandboxProviderConfig, SandboxProviderTestResult } from '../../server/types.js';
import {
  describeSandboxProviderTest,
  SANDBOX_PROVIDER_TEST_FAILED_LABEL,
  type SandboxProviderHealth,
} from './sandboxProviderTest.js';

export type SandboxConfigDraft = SandboxProviderConfig & {
  apiKey: string;
};

type ConfigureSandboxFormProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (draft: SandboxConfigDraft) => void | Promise<void>;
  title: string;
  description?: string;
  /** Prefills config fields; apiKey is never autofilled. */
  initialConfig?: SandboxProviderConfig | null;
  /** When false (updates), empty apiKey means keep the existing key. */
  requireApiKey?: boolean;
  busy?: boolean;
  error?: string | null;
  /** Tests the entered values without saving; omitted when the host has no test endpoint. */
  onTest?: (draft: SandboxConfigDraft) => Promise<SandboxProviderTestResult>;
};

/** Sensible defaults so the advanced fields are never blank, even without a catalog preset. */
const EMPTY_CONFIG: DaytonaSandboxConfig = {
  type: 'daytona',
  execTimeoutMs: 300000,
  autoStopIntervalInMinutes: 15,
  autoArchiveIntervalInMinutes: 10080,
  autoDeleteIntervalInMinutes: 43200,
};

const inputClassName = auiInputClass('h-11 shadow-sm');

function parseNonNegInt(raw: string): number | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function parsePositiveInt(raw: string): number | null {
  const n = parseNonNegInt(raw);
  return n == null || n === 0 ? null : n;
}

/** The microsandbox gateway accepts exec timeouts of at most one hour (3600 s). */
const MICROSANDBOX_MAX_EXEC_TIMEOUT_MS = 3_600_000;

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The API key travels to the gateway, so the server accepts plain http only for loopback; the form
 * mirrors that rule so an operator is not told "valid" for a URL the save would reject.
 */
function isAllowedGatewayUrl(raw: string): boolean {
  try {
    const { protocol, hostname } = new URL(raw.trim());
    return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTNAMES.has(hostname));
  } catch {
    return false;
  }
}

const ConfigureSandboxForm = ({
  open,
  onOpenChange,
  onSave,
  title,
  description,
  initialConfig = null,
  requireApiKey = true,
  busy = false,
  error,
  onTest,
}: ConfigureSandboxFormProps) => {
  const providerType = (initialConfig ?? EMPTY_CONFIG).type;
  const [execTimeoutMs, setExecTimeoutMs] = useState('');
  const [autoStopIntervalInMinutes, setAutoStopIntervalInMinutes] = useState('');
  const [autoArchiveIntervalInMinutes, setAutoArchiveIntervalInMinutes] = useState('');
  const [autoDeleteIntervalInMinutes, setAutoDeleteIntervalInMinutes] = useState('');
  const [gatewayUrl, setGatewayUrl] = useState('');
  const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useState('');
  const [maxDurationMinutes, setMaxDurationMinutes] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // The outcome is tied to the values it was run with, so editing a field hides a verdict that no longer applies.
  const [testOutcome, setTestOutcome] = useState<{ key: string; health: SandboxProviderHealth } | null>(null);
  const [testing, setTesting] = useState(false);

  const resetForm = () => {
    setTestOutcome(null);
    setExecTimeoutMs('');
    setAutoStopIntervalInMinutes('');
    setAutoArchiveIntervalInMinutes('');
    setAutoDeleteIntervalInMinutes('');
    setGatewayUrl('');
    setIdleTimeoutMinutes('');
    setMaxDurationMinutes('');
    setApiKey('');
    setAdvancedOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const config = initialConfig ?? EMPTY_CONFIG;
    setExecTimeoutMs(String(config.execTimeoutMs));
    if (config.type === 'daytona') {
      setAutoStopIntervalInMinutes(String(config.autoStopIntervalInMinutes));
      setAutoArchiveIntervalInMinutes(String(config.autoArchiveIntervalInMinutes));
      setAutoDeleteIntervalInMinutes(String(config.autoDeleteIntervalInMinutes));
    } else {
      setGatewayUrl(config.gatewayUrl);
      setIdleTimeoutMinutes(String(config.idleTimeoutMinutes));
      setMaxDurationMinutes(String(config.maxDurationMinutes));
    }
    setApiKey('');
    setAdvancedOpen(false);
  }, [open, initialConfig]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) resetForm();
    onOpenChange(nextOpen);
  };

  const trimmedKey = apiKey.trim();
  const trimmedGatewayUrl = gatewayUrl.trim();

  // Each provider type validates only its own fields; the draft is built from the same parsed values.
  const buildDraft = (): SandboxConfigDraft | null => {
    if (requireApiKey && !trimmedKey) return null;
    if (providerType === 'microsandbox') {
      const execTimeout = parsePositiveInt(execTimeoutMs);
      const idleTimeout = parseNonNegInt(idleTimeoutMinutes);
      const maxDuration = parseNonNegInt(maxDurationMinutes);
      if (
        execTimeout == null ||
        execTimeout > MICROSANDBOX_MAX_EXEC_TIMEOUT_MS ||
        idleTimeout == null ||
        maxDuration == null ||
        !isAllowedGatewayUrl(trimmedGatewayUrl)
      ) {
        return null;
      }
      return {
        type: 'microsandbox',
        gatewayUrl: trimmedGatewayUrl,
        execTimeoutMs: execTimeout,
        idleTimeoutMinutes: idleTimeout,
        maxDurationMinutes: maxDuration,
        apiKey: trimmedKey,
      };
    }
    const execTimeout = parseNonNegInt(execTimeoutMs);
    const autoStop = parseNonNegInt(autoStopIntervalInMinutes);
    const autoArchive = parseNonNegInt(autoArchiveIntervalInMinutes);
    const autoDelete = parseNonNegInt(autoDeleteIntervalInMinutes);
    if (execTimeout == null || autoStop == null || autoArchive == null || autoDelete == null) return null;
    return {
      type: 'daytona',
      execTimeoutMs: execTimeout,
      autoStopIntervalInMinutes: autoStop,
      autoArchiveIntervalInMinutes: autoArchive,
      autoDeleteIntervalInMinutes: autoDelete,
      apiKey: trimmedKey,
    };
  };

  const draft = buildDraft();
  const isValid = draft != null;

  const draftKey = JSON.stringify(draft);
  const visibleTest = testOutcome?.key === draftKey ? testOutcome.health : null;

  const handleTest = async () => {
    if (draft == null || onTest == null || testing) return;
    setTesting(true);
    try {
      const health = describeSandboxProviderTest(await onTest(draft));
      setTestOutcome({ key: draftKey, health });
    } catch {
      setTestOutcome({ key: draftKey, health: { tone: 'error', label: SANDBOX_PROVIDER_TEST_FAILED_LABEL } });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (draft == null || busy) return;

    try {
      await onSave(draft);
      resetForm();
      onOpenChange(false);
    } catch {
      // Parent surfaces error; keep form open.
    }
  };

  return (
    <CenteredModal
      open={open}
      onOpenChange={handleOpenChange}
      title={title}
      description={description}
      contentSized
      headerIcon={
        <span
          className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary-bg text-text-primary"
          aria-hidden
        >
          <Icon name="cube" className="size-6" />
        </span>
      }
    >
      <form className="flex flex-col overflow-y-auto p-5 md:p-6" onSubmit={handleSubmit}>
        <div className="space-y-4">
          {providerType === 'microsandbox' ? (
            <div>
              <label htmlFor="sandbox-gateway-url" className="mb-1.5 block text-sm font-medium text-text-primary">
                Gateway-URL
              </label>
              <input
                id="sandbox-gateway-url"
                type="url"
                required
                value={gatewayUrl}
                onChange={event => {
                  setGatewayUrl(event.target.value);
                }}
                placeholder="https://gateway.example.com"
                autoFocus
                className={inputClassName}
              />
            </div>
          ) : null}

          <div>
            <label htmlFor="sandbox-api-key" className="mb-1.5 block text-sm font-medium text-text-primary">
              API key
              {!requireApiKey ? <span className="font-normal text-text-secondary"> (optional)</span> : null}
            </label>
            <input
              id="sandbox-api-key"
              type="password"
              required={requireApiKey}
              value={apiKey}
              onChange={event => {
                setApiKey(event.target.value);
              }}
              placeholder={
                requireApiKey ? (providerType === 'daytona' ? 'dtn_...' : '') : 'Leave blank to keep existing'
              }
              autoFocus={providerType === 'daytona'}
              className={inputClassName}
            />
          </div>

          <Accordion
            expanded={advancedOpen}
            onChange={(_event, next) => setAdvancedOpen(next)}
            className="rounded-md border border-border"
          >
            <AccordionSummary className="px-3 py-2.5">
              <span className="flex w-full items-center justify-between text-sm font-medium text-text-primary">
                Advanced settings
                <Icon
                  name="chevron-down"
                  className={cn(
                    'size-4 shrink-0 text-text-secondary transition-transform duration-200',
                    advancedOpen ? 'rotate-0' : '-rotate-90',
                  )}
                />
              </span>
            </AccordionSummary>
            <AccordionDetails className="space-y-4 border-t border-border px-3 pb-3 pt-4">
              {providerType === 'microsandbox' ? (
                <>
                  <div>
                    <label
                      htmlFor="sandbox-exec-timeout"
                      className="mb-1.5 block text-sm font-medium text-text-primary"
                    >
                      Exec-Timeout (ms)
                    </label>
                    <input
                      id="sandbox-exec-timeout"
                      type="number"
                      min={1}
                      max={MICROSANDBOX_MAX_EXEC_TIMEOUT_MS}
                      required
                      value={execTimeoutMs}
                      onChange={event => {
                        setExecTimeoutMs(event.target.value);
                      }}
                      placeholder="120000"
                      className={inputClassName}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="sandbox-idle-timeout"
                      className="mb-1.5 block text-sm font-medium text-text-primary"
                    >
                      Leerlauf (Minuten)
                    </label>
                    <input
                      id="sandbox-idle-timeout"
                      type="number"
                      min={0}
                      required
                      value={idleTimeoutMinutes}
                      onChange={event => {
                        setIdleTimeoutMinutes(event.target.value);
                      }}
                      placeholder="30"
                      className={inputClassName}
                    />
                    <p className="mt-1 text-xs text-text-secondary">0 = nie</p>
                  </div>

                  <div>
                    <label
                      htmlFor="sandbox-max-duration"
                      className="mb-1.5 block text-sm font-medium text-text-primary"
                    >
                      Höchstdauer (Minuten)
                    </label>
                    <input
                      id="sandbox-max-duration"
                      type="number"
                      min={0}
                      required
                      value={maxDurationMinutes}
                      onChange={event => {
                        setMaxDurationMinutes(event.target.value);
                      }}
                      placeholder="1440"
                      className={inputClassName}
                    />
                    <p className="mt-1 text-xs text-text-secondary">0 = nie</p>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    <label
                      htmlFor="sandbox-exec-timeout"
                      className="mb-1.5 block text-sm font-medium text-text-primary"
                    >
                      Exec timeout (ms)
                    </label>
                    <input
                      id="sandbox-exec-timeout"
                      type="number"
                      min={0}
                      required
                      value={execTimeoutMs}
                      onChange={event => {
                        setExecTimeoutMs(event.target.value);
                      }}
                      placeholder="300000"
                      className={inputClassName}
                    />
                  </div>

                  <div>
                    <label htmlFor="sandbox-auto-stop" className="mb-1.5 block text-sm font-medium text-text-primary">
                      Auto-stop interval (minutes)
                    </label>
                    <input
                      id="sandbox-auto-stop"
                      type="number"
                      min={0}
                      required
                      value={autoStopIntervalInMinutes}
                      onChange={event => {
                        setAutoStopIntervalInMinutes(event.target.value);
                      }}
                      placeholder="15"
                      className={inputClassName}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="sandbox-auto-archive"
                      className="mb-1.5 block text-sm font-medium text-text-primary"
                    >
                      Auto-archive interval (minutes)
                    </label>
                    <input
                      id="sandbox-auto-archive"
                      type="number"
                      min={0}
                      required
                      value={autoArchiveIntervalInMinutes}
                      onChange={event => {
                        setAutoArchiveIntervalInMinutes(event.target.value);
                      }}
                      placeholder="10080"
                      className={inputClassName}
                    />
                  </div>

                  <div>
                    <label htmlFor="sandbox-auto-delete" className="mb-1.5 block text-sm font-medium text-text-primary">
                      Auto-delete interval (minutes)
                    </label>
                    <input
                      id="sandbox-auto-delete"
                      type="number"
                      min={0}
                      required
                      value={autoDeleteIntervalInMinutes}
                      onChange={event => {
                        setAutoDeleteIntervalInMinutes(event.target.value);
                      }}
                      placeholder="43200"
                      className={inputClassName}
                    />
                  </div>
                </>
              )}
            </AccordionDetails>
          </Accordion>
        </div>

        <div className="mt-6 space-y-3">
          {onTest ? (
            <div className="flex items-center gap-3">
              <Button.Secondary
                type="button"
                size="small"
                disabled={!isValid || busy || testing}
                onClick={() => void handleTest()}
              >
                {testing ? 'Testing…' : 'Test connection'}
              </Button.Secondary>
              {visibleTest ? (
                <span
                  role="status"
                  className={cn(
                    'text-sm font-medium',
                    visibleTest.tone === 'ok' ? 'text-success-bg' : 'text-failure-bg',
                  )}
                >
                  {visibleTest.label}
                </span>
              ) : null}
            </div>
          ) : null}
          {error ? <p className="text-failure-bg text-sm">{error}</p> : null}
          <Button.Primary type="submit" size="large" disabled={!isValid || busy} className="w-full shrink-0">
            Save
          </Button.Primary>
        </div>
      </form>
    </CenteredModal>
  );
};

export default ConfigureSandboxForm;
