import { buildDockerfile, buildNetworkHint, entrypointFromImageConfig, runQuiet } from '../../src/backend/imageBuild';

const BASE = 'trueforge-sandbox:latest';
const SCRIPT = 'echo SCRIPTMARK; exit 3';

describe('buildNetworkHint', () => {
  it('points at the setting only when a script runs without network', () => {
    expect(buildNetworkHint({ network: 'none', build_script: 'apt-get update' })).toContain(
      'MSB_GATEWAY_BUILD_NETWORK',
    );
    expect(buildNetworkHint({ network: 'none', build_script: null })).toBe('');
    expect(buildNetworkHint({ network: 'none', build_script: '' })).toBe('');
    expect(buildNetworkHint({ network: 'default', build_script: 'apt-get update' })).toBe('');
  });
});

describe('entrypointFromImageConfig', () => {
  it('appends cmd to entrypoint', () => {
    expect(entrypointFromImageConfig({ entrypoint: ['/usr/bin/supervisord'], cmd: ['-n'] })).toEqual([
      '/usr/bin/supervisord',
      '-n',
    ]);
  });

  it('falls back to cmd', () => {
    expect(entrypointFromImageConfig({ entrypoint: null, cmd: ['/bin/sh'] })).toEqual(['/bin/sh']);
    expect(entrypointFromImageConfig({ entrypoint: [], cmd: ['/bin/sh'] })).toEqual(['/bin/sh']);
  });

  it('throws when neither is set', () => {
    expect(() => entrypointFromImageConfig({ entrypoint: null, cmd: null })).toThrow(
      new Error('image has no entrypoint'),
    );
  });
});

describe('runQuiet', () => {
  it('reports the exit code', async () => {
    expect(await runQuiet({ command: process.execPath, args: ['-e', 'process.exit(3)'] })).toBe(3);
  });

  it('kills the process past its timeout', async () => {
    const started = Date.now();
    expect(
      await runQuiet({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'], timeout_ms: 100 }),
    ).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('rejects when the command cannot be spawned', async () => {
    await expect(runQuiet({ command: 'msb-gateway-no-such-command', args: [] })).rejects.toThrow();
  });
});

describe('buildDockerfile', () => {
  it('mounts the script for its RUN only and never inlines it', () => {
    const dockerfile = buildDockerfile({ image_uri: BASE, build_script: SCRIPT });
    expect(dockerfile).not.toContain('SCRIPTMARK');
    expect(dockerfile).toBe(
      [
        `FROM ${BASE}`,
        'RUN --mount=type=bind,source=build.sh,target=/tmp/msb-gateway-build.sh ["bash", "-l", "/tmp/msb-gateway-build.sh"]',
        'ENTRYPOINT ["/usr/bin/supervisord", "-n"]',
        '',
      ].join('\n'),
    );
  });

  it('is the base alone without a script', () => {
    expect(buildDockerfile({ image_uri: BASE, build_script: null })).toBe(`FROM ${BASE}\n`);
    expect(buildDockerfile({ image_uri: BASE, build_script: '' })).toBe(`FROM ${BASE}\n`);
  });
});
