import {
  createHostInspector,
  e2eBackend,
  type HostResult,
  type HostScriptRunner,
} from '../../../e2e/microsandbox/hostInspector';
import { requireE2eConfig } from '../../../e2e/microsandbox/support';

function runner(result: Partial<HostResult>): { run: HostScriptRunner; scripts: string[] } {
  const scripts: string[] = [];
  return {
    scripts,
    run: script => {
      scripts.push(script);
      return Promise.resolve({ code: 0, stdout: '', stderr: '', ...result });
    },
  };
}

describe('e2eBackend', () => {
  it('defaults to microsandbox when unset or empty', () => {
    expect(e2eBackend({})).toBe('microsandbox');
    expect(e2eBackend({ MSB_E2E_BACKEND: '' })).toBe('microsandbox');
  });

  it('selects boxlite and rejects anything else', () => {
    expect(e2eBackend({ MSB_E2E_BACKEND: 'boxlite' })).toBe('boxlite');
    expect(() => e2eBackend({ MSB_E2E_BACKEND: 'docker' })).toThrow('MSB_E2E_BACKEND');
  });
});

describe('createHostInspector', () => {
  it('lists msb sandboxes and treats the empty-host sentence as none', async () => {
    const names = createHostInspector({
      backend: 'microsandbox',
      ...runner({ stdout: '[{"name":"a"},{"name":"b"}]' }),
    });
    await expect(names.sandboxNames()).resolves.toEqual(['a', 'b']);
    const empty = createHostInspector({ backend: 'microsandbox', ...runner({ stdout: 'No sandboxes found\n' }) });
    await expect(empty.sandboxNames()).resolves.toEqual([]);
    expect(names.journalUnit).toBe('msb-gateway');
  });

  it('keeps the msb secret store and purges nothing', async () => {
    const { run, scripts } = runner({});
    const inspector = createHostInspector({ backend: 'microsandbox', run });
    await inspector.purgeSecretResidue();
    expect(scripts).toEqual([]);
    expect(inspector.secretStoreDir).toBe('secrets');
    expect(inspector.blockAllDns).toBe('blocked');
  });

  it('reads boxlite boxes from boxlite.db as the service user, never through the CLI', async () => {
    const { run, scripts } = runner({ stdout: '[{"id":"b1","name":"x"},{"id":"b2","name":null}]' });
    const inspector = createHostInspector({ backend: 'boxlite', run });
    await expect(inspector.sandboxNames()).resolves.toEqual(['x']);
    expect(scripts[0]).toContain('runuser -u boxlite-gateway -- node');
    expect(scripts[0]).toContain('"$MSB_HOME/db/boxlite.db"');
    expect(scripts[0]).not.toMatch(/\bboxlite (ls|stop)\b/);
    expect(inspector.journalUnit).toBe('boxlite-gateway');
    expect(inspector.secretStoreDir).toBe('db');
    expect(inspector.blockAllDns).toBe('host-filter');
  });

  it('stops a boxlite box out of band by killing the processes under its box directory', async () => {
    const { run, scripts } = runner({ stdout: '[{"id":"b1","name":"x"}]' });
    const inspector = createHostInspector({ backend: 'boxlite', run });
    await inspector.stopOutOfBand('x');
    expect(scripts[1]).toContain(`DIR="$MSB_HOME/boxes/"'b1'`);
    expect(scripts[1]).toContain('kill -KILL $PIDS');
    await expect(inspector.stopOutOfBand('missing')).rejects.toThrow('no box named missing');
  });

  it('rejects box ids that are not plain names', async () => {
    const inspector = createHostInspector({ backend: 'boxlite', ...runner({ stdout: '[{"id":"../x","name":"x"}]' }) });
    await expect(inspector.sandboxNames()).rejects.toThrow();
  });

  it('purges boxlite residue with the unit stopped and restarts it', async () => {
    const calls: { script: string; timeoutMs: number | undefined }[] = [];
    const inspector = createHostInspector({
      backend: 'boxlite',
      run: (script, timeoutMs) => {
        calls.push({ script, timeoutMs });
        return Promise.resolve({ code: 0, stdout: '', stderr: '' });
      },
    });
    await inspector.purgeSecretResidue();
    const script = calls[0]?.script ?? '';
    expect(script.indexOf('systemctl stop boxlite-gateway')).toBeLessThan(script.indexOf('boxlite:purge'));
    expect(script.indexOf('boxlite:purge')).toBeLessThan(script.indexOf('systemctl start boxlite-gateway'));
    expect(calls[0]?.timeoutMs).toBeGreaterThan(160_000);
  });

  it('fails loudly when the host command fails', async () => {
    const inspector = createHostInspector({ backend: 'microsandbox', ...runner({ code: 1, stderr: 'boom' }) });
    await expect(inspector.sandboxNames()).rejects.toThrow('boom');
    await expect(inspector.stopOutOfBand('s')).rejects.toThrow('boom');
  });
});

describe('requireE2eConfig backend data dir', () => {
  const base = {
    MSB_E2E_GATEWAY_URL: 'https://gw/',
    MSB_E2E_API_KEY: 'k',
    MSB_E2E_SSH: 'sudo -n',
    NODE_EXTRA_CA_CERTS: '/ca.pem',
  };

  it('keeps the msb home without MSB_E2E_BACKEND', () => {
    expect(requireE2eConfig({ ...base, MSB_E2E_MSB_HOME: '/m' }).msbHome).toBe('/m');
    expect(requireE2eConfig(base).backend).toBe('microsandbox');
  });

  it('uses MSB_GATEWAY_BOXLITE_HOME for boxlite and requires it', () => {
    const env = { ...base, MSB_E2E_BACKEND: 'boxlite' };
    expect(() => requireE2eConfig(env)).toThrow('MSB_GATEWAY_BOXLITE_HOME');
    expect(requireE2eConfig({ ...env, MSB_GATEWAY_BOXLITE_HOME: '/b' }).msbHome).toBe('/b');
    expect(requireE2eConfig({ ...env, MSB_GATEWAY_BOXLITE_HOME: '/b' }).backend).toBe('boxlite');
  });
});
