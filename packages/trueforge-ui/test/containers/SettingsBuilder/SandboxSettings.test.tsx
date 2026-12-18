// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';

import SandboxSettings from '@/containers/SettingsBuilder/SandboxSettings.js';
import type {
  UiCreateSandboxProviderRequest,
  UiSandboxProvider,
  UiSandboxProviderCatalogEntry,
  UiUpdateSandboxProviderRequest,
} from '@/plugins/trueforge-agent-server-adapter/catalogs/sandboxProviderCatalog.js';
import { ServerProvider } from '@/server/ServerContext.js';
import type { SandboxProviderTestResult } from '@/server/types.js';
import { createMockAgentUIServer, createMockCatalog } from '../../server/mockServer.js';

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute('open');
  };
});

const catalogEntry: UiSandboxProviderCatalogEntry = {
  id: 'cat-daytona',
  name: 'Daytona',
  type: 'daytona',
  execTimeoutMs: 300000,
  autoStopIntervalInMinutes: 15,
  autoArchiveIntervalInMinutes: 10080,
  autoDeleteIntervalInMinutes: 43200,
};

const msbCatalogEntry: UiSandboxProviderCatalogEntry = {
  id: 'microsandbox',
  name: 'microsandbox',
  type: 'microsandbox',
  gatewayUrl: '',
  execTimeoutMs: 120000,
  idleTimeoutMinutes: 30,
  maxDurationMinutes: 1440,
};

const daytonaProvider: UiSandboxProvider = {
  id: 'sb-1',
  name: 'Daytona',
  catalogId: 'cat-daytona',
  isConnected: true,
  type: 'daytona',
  execTimeoutMs: 60000,
  autoStopIntervalInMinutes: 30,
  autoArchiveIntervalInMinutes: 1440,
  autoDeleteIntervalInMinutes: 10080,
};

const msbProvider: UiSandboxProvider = {
  id: 'microsandbox',
  name: 'microsandbox',
  catalogId: 'microsandbox',
  isConnected: true,
  type: 'microsandbox',
  gatewayUrl: 'https://msb.example.com',
  execTimeoutMs: 120000,
  idleTimeoutMinutes: 30,
  maxDurationMinutes: 1440,
};

function createFakeHost(
  initial: UiSandboxProvider[] = [],
  testResult?: SandboxProviderTestResult | ((callNumber: number) => Promise<SandboxProviderTestResult>),
) {
  let providers = [...initial];
  const created: UiCreateSandboxProviderRequest[] = [];
  const updated: UiUpdateSandboxProviderRequest[] = [];
  const tested: UiUpdateSandboxProviderRequest[] = [];

  const sandboxCatalog = {
    getSandboxProviderCatalog: async () => [catalogEntry, msbCatalogEntry],
    listSandboxProviders: async () => providers,
    createSandboxProvider: async (req: UiCreateSandboxProviderRequest) => {
      created.push(req);
      const { apiKey: _apiKey, ...config } = req;
      const provider: UiSandboxProvider = {
        ...config,
        id: `sb-${req.catalogId}`,
        isConnected: true,
      };
      providers = [...providers, provider];
      return provider;
    },
    updateSandboxProvider: async (req: UiUpdateSandboxProviderRequest) => {
      updated.push(req);
      const { apiKey: _apiKey, id: _id, ...config } = req;
      providers = providers.map(provider => (provider.id === req.id ? { ...provider, ...config } : provider));
      const next = providers.find(provider => provider.id === req.id);
      if (next === undefined) {
        throw new Error(`Sandbox provider "${req.id}" not found`);
      }
      return next;
    },
    ...(testResult === undefined
      ? {}
      : {
          testSandboxProvider: async (req: UiUpdateSandboxProviderRequest) => {
            tested.push(req);
            return typeof testResult === 'function' ? testResult(tested.length) : testResult;
          },
        }),
  };

  const server = createMockAgentUIServer({
    catalog: createMockCatalog({ sandboxCatalog }),
  });

  return {
    created,
    updated,
    tested,
    wrapper: ({ children }: { children: ReactNode }) => <ServerProvider server={server}>{children}</ServerProvider>,
  };
}

describe('SandboxSettings', () => {
  it('autofills create form from catalog except apiKey', async () => {
    const host = createFakeHost();
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByText('Daytona')).toBeTruthy();
    });

    const [configureDaytona] = screen.getAllByRole('button', { name: 'Configure' });
    if (configureDaytona === undefined) throw new Error('Configure button for Daytona missing');
    fireEvent.click(configureDaytona);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Advanced settings/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByLabelText('Exec timeout (ms)')).toHaveProperty('value', '300000');
    expect(screen.getByLabelText('Auto-stop interval (minutes)')).toHaveProperty('value', '15');
    expect(screen.getByLabelText('Auto-archive interval (minutes)')).toHaveProperty('value', '10080');
    expect(screen.getByLabelText('Auto-delete interval (minutes)')).toHaveProperty('value', '43200');
    expect(screen.getByLabelText('API key')).toHaveProperty('value', '');

    fireEvent.change(screen.getByLabelText('API key'), {
      target: { value: 'dtn_secret' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(host.created).toHaveLength(1);
    });
    expect(host.created[0]).toMatchObject({
      catalogId: 'cat-daytona',
      name: 'Daytona',
      type: 'daytona',
      execTimeoutMs: 300000,
      autoStopIntervalInMinutes: 15,
      autoArchiveIntervalInMinutes: 10080,
      autoDeleteIntervalInMinutes: 43200,
      apiKey: 'dtn_secret',
    });
  });

  it('prefills update form and allows saving without re-entering apiKey', async () => {
    const existing = daytonaProvider;
    const host = createFakeHost([existing]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.getByText('Connected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Advanced settings/ })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByLabelText('Exec timeout (ms)')).toHaveProperty('value', '60000');
    expect(screen.getByLabelText('Auto-stop interval (minutes)')).toHaveProperty('value', '30');
    expect(screen.getByLabelText(/API key/)).toHaveProperty('value', '');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(host.updated).toHaveLength(1);
    });
    expect(host.updated[0]).toEqual({
      id: 'sb-1',
      type: 'daytona',
      execTimeoutMs: 60000,
      autoStopIntervalInMinutes: 30,
      autoArchiveIntervalInMinutes: 1440,
      autoDeleteIntervalInMinutes: 10080,
    });
    expect(host.updated[0]).not.toHaveProperty('apiKey');
  });

  it('offers only the other catalog providers as switch targets once one is configured', async () => {
    const host = createFakeHost([daytonaProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Switch' })).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Configure' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Switch' })).toHaveLength(1);
    expect(screen.getByText('microsandbox')).toBeTruthy();
  });

  it('shows microsandbox fields on update and keeps the type without re-entering the key', async () => {
    const host = createFakeHost([msbProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Gateway-URL')).toHaveProperty('value', 'https://msb.example.com');
    });
    fireEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByLabelText('Exec-Timeout (ms)')).toHaveProperty('value', '120000');
    expect(screen.getByLabelText('Leerlauf (Minuten)')).toHaveProperty('value', '30');
    expect(screen.getByLabelText('Höchstdauer (Minuten)')).toHaveProperty('value', '1440');
    expect(screen.getAllByText('0 = nie').length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Auto-stop interval (minutes)')).toBeNull();

    fireEvent.change(screen.getByLabelText('Gateway-URL'), { target: { value: 'https://msb2.example.com' } });
    fireEvent.change(screen.getByLabelText('Leerlauf (Minuten)'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(host.updated).toHaveLength(1);
    });
    expect(host.updated[0]).toEqual({
      id: 'microsandbox',
      type: 'microsandbox',
      gatewayUrl: 'https://msb2.example.com',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 0,
      maxDurationMinutes: 1440,
    });
  });

  it('rejects a non-http gateway URL', async () => {
    const host = createFakeHost([msbProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Gateway-URL')).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText('Gateway-URL'), { target: { value: 'ftp://msb.example.com' } });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
  });

  it('shows the status from a real connection test instead of a fixed label', async () => {
    const host = createFakeHost([msbProvider], { reachable: true, authOk: false, errorCode: 'key_rejected' });
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('Key rejected');
    });
    // The stored key is used: the check sends no apiKey.
    expect(host.tested[0]).toMatchObject({ id: 'microsandbox', type: 'microsandbox' });
    expect(host.tested[0]?.apiKey).toBeUndefined();
  });

  it('names the gateway backend next to a successful connection', async () => {
    const host = createFakeHost([msbProvider], {
      reachable: true,
      authOk: true,
      backend: { name: 'boxlite', version: '0.16.4' },
    });
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('Connected · BoxLite 0.16.4');
    });
  });

  it('names an invalid tenant id instead of calling the gateway unreachable', async () => {
    const host = createFakeHost([msbProvider], { reachable: false, authOk: false, errorCode: 'invalid_tenant' });
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('Invalid tenant ID');
    });
  });

  it('keeps the newer connection test when an older one finishes last', async () => {
    let resolveFirst: (result: SandboxProviderTestResult) => void = () => undefined;
    const host = createFakeHost([daytonaProvider], callNumber =>
      callNumber === 1
        ? new Promise<SandboxProviderTestResult>(resolve => {
            resolveFirst = resolve;
          })
        : Promise.resolve({ reachable: true, authOk: true }),
    );
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });

    // Saving refreshes the provider list, which starts a second test while the first one is still open.
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(host.tested).toHaveLength(2);
    });
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('Connected');
    });

    await act(async () => {
      resolveFirst({ reachable: true, authOk: false, errorCode: 'key_rejected' });
      await Promise.resolve();
    });
    expect(screen.getByRole('status').textContent).toBe('Connected');
  });

  it('warns about environments that failed in the last provider switch', async () => {
    const host = createFakeHost([
      {
        ...msbProvider,
        lastSwitch: { rebased: 2, failed: [{ environmentName: 'data-science', reason: 'secrets lost' }] },
      },
    ]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('1 environment could not be rebuilt (data-science)');
  });

  it('shows no switch warning when nothing failed', async () => {
    const host = createFakeHost([{ ...msbProvider, lastSwitch: { rebased: 2, failed: [] } }]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await screen.findByText(msbProvider.name);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the fixed Connected label when the host has no test endpoint', async () => {
    const host = createFakeHost([msbProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('Connected');
    });
    expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
  });

  it('tests the entered values from the form without saving', async () => {
    const host = createFakeHost([msbProvider], { reachable: true, authOk: true });
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Gateway-URL')).toBeTruthy();
    });
    host.tested.length = 0;
    fireEvent.change(screen.getByLabelText('Gateway-URL'), { target: { value: 'https://other.example.com' } });
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'new-key' } });
    const buttons = screen.getAllByRole('button', { name: 'Test connection' });
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);

    await waitFor(() => {
      expect(host.tested).toHaveLength(1);
    });
    expect(host.tested[0]).toMatchObject({ gatewayUrl: 'https://other.example.com', apiKey: 'new-key' });
    expect(host.updated).toHaveLength(0);
  });

  it('rejects plain http for a non-loopback gateway but accepts it for localhost', async () => {
    const host = createFakeHost([msbProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Gateway-URL')).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText('Gateway-URL'), { target: { value: 'http://msb.example.com' } });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText('Gateway-URL'), { target: { value: 'http://localhost:4444' } });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
  });

  it('caps the microsandbox exec timeout at one hour', async () => {
    const host = createFakeHost([msbProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Update' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Gateway-URL')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    const execTimeout = screen.getByLabelText('Exec-Timeout (ms)');
    expect(execTimeout.getAttribute('max')).toBe('3600000');

    fireEvent.change(execTimeout, { target: { value: '3600001' } });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    fireEvent.change(execTimeout, { target: { value: '3600000' } });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false);
  });

  it('confirms before switching providers and only then sends the new type', async () => {
    const host = createFakeHost([daytonaProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Switch' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));

    await waitFor(() => {
      expect(
        screen.getByText(
          'Switch to microsandbox: All sandbox environments will be rebuilt on the new provider. Running sandboxes of the previous provider will no longer be used. Secret values must then be re-entered in each environment.',
        ),
      ).toBeTruthy();
    });
    expect(host.updated).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Wechseln' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Gateway-URL')).toBeTruthy();
    });
    expect(host.updated).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Gateway-URL'), { target: { value: 'https://msb.example.com' } });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'msb_secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(host.updated).toHaveLength(1);
    });
    expect(host.updated[0]).toEqual({
      id: 'sb-1',
      type: 'microsandbox',
      gatewayUrl: 'https://msb.example.com',
      execTimeoutMs: 120000,
      idleTimeoutMinutes: 30,
      maxDurationMinutes: 1440,
      apiKey: 'msb_secret',
    });
    expect(host.created).toHaveLength(0);
  });

  it('sends nothing when the switch is cancelled', async () => {
    const host = createFakeHost([daytonaProvider]);
    const { wrapper: Wrapper } = host;
    render(
      <Wrapper>
        <SandboxSettings />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Switch' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Wechseln' })).toBeNull();
    });
    expect(screen.queryByLabelText('Gateway-URL')).toBeNull();
    expect(host.updated).toHaveLength(0);
  });
});
