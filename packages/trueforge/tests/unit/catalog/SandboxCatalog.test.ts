import { SandboxCatalog } from '../../../src/catalog/SandboxCatalog';

describe('SandboxCatalog', () => {
  it('ships daytona and microsandbox presets with defaults and without secrets', () => {
    const providers = SandboxCatalog.load().list();

    expect(providers).toEqual([
      {
        type: 'daytona',
        exec_timeout_ms: 120000,
        auto_stop_interval_in_minutes: 5,
        auto_archive_interval_in_minutes: 60,
        auto_delete_interval_in_minutes: 7200,
      },
      {
        type: 'microsandbox',
        exec_timeout_ms: 120000,
        idle_timeout_minutes: 30,
        max_duration_minutes: 1440,
      },
    ]);
  });
});
