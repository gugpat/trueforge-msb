import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildBoxliteImage, imageLayoutPath, readLayoutImageConfig } from '../../src/backend/boxliteBuild';
import { buildDockerfile, type RunCommand } from '../../src/backend/imageBuild';

const IMAGE = 'msb-gateway/trueforge-abc';
const BASE = 'trueforge-sandbox:latest';
const SCRIPT = 'echo SCRIPTMARK; exit 3';

type Outcome = number | 'timeout' | 'spawn-error';

interface Call {
  command: string;
  args: string[];
}

function sha(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeBlob({ layout, content }: { layout: string; content: string }): string {
  const hex = sha(content);
  mkdirSync(join(layout, 'blobs', 'sha256'), { recursive: true });
  writeFileSync(join(layout, 'blobs', 'sha256', hex), content);
  return `sha256:${hex}`;
}

const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const INDEX = 'application/vnd.oci.image.index.v1+json';

/** What `docker save` + `tar -x` leave behind: a plain manifest, or (containerd store) an index with an attestation. */
function writeLayout({ layout, config, nested = false }: { layout: string; config: unknown; nested?: boolean }): void {
  const configDigest = writeBlob({ layout, content: JSON.stringify(config) });
  const manifestDigest = writeBlob({ layout, content: JSON.stringify({ config: { digest: configDigest } }) });
  let top = { mediaType: MANIFEST, digest: manifestDigest };
  if (nested) {
    const attestation = writeBlob({ layout, content: JSON.stringify({ config: { digest: configDigest } }) + ' ' });
    const index = {
      manifests: [
        { mediaType: MANIFEST, digest: attestation, platform: { os: 'unknown', architecture: 'unknown' } },
        { mediaType: MANIFEST, digest: manifestDigest, platform: { os: 'linux', architecture: 'amd64' } },
      ],
    };
    top = { mediaType: INDEX, digest: writeBlob({ layout, content: JSON.stringify(index) }) };
  }
  writeFileSync(join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [top] }));
}

const SUPERVISORD = { config: { Entrypoint: ['/usr/bin/supervisord'], Cmd: ['-n'] } };

function argAfter({ args, flag }: { args: string[]; flag: string }): string {
  const value = args[args.indexOf(flag) + 1];
  if (value === undefined) {
    throw new Error(`missing ${flag}`);
  }
  return value;
}

/** Stand-in for docker and tar: outcomes per step, a fake layout on extract, and a record of every call. */
function fakeRun({
  outcomes = {},
  config = SUPERVISORD,
  nested = false,
  onBuild,
}: {
  outcomes?: Partial<Record<string, Outcome>>;
  config?: unknown;
  nested?: boolean;
  onBuild?: (args: string[]) => void;
}): { run: RunCommand; calls: Call[] } {
  const calls: Call[] = [];
  const run: RunCommand = ({ command, args }) => {
    calls.push({ command, args });
    const step = command === 'tar' ? 'tar' : args[0] === 'image' ? 'inspect' : (args[0] ?? '');
    const outcome = outcomes[step] ?? 0;
    if (outcome === 'spawn-error') {
      return Promise.reject(new Error(`spawn ${command} ENOENT`));
    }
    if (outcome === 0 && step === 'build') {
      onBuild?.(args);
    }
    if (outcome === 0 && step === 'tar') {
      writeLayout({ layout: argAfter({ args, flag: '--directory' }), config, nested });
    }
    return Promise.resolve(outcome);
  };
  return { run, calls };
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'boxlite-build-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function build({
  run,
  build_script = SCRIPT,
  image_uri = BASE,
  timeout_ms = 60_000,
  network = 'none',
}: {
  run: RunCommand;
  build_script?: string | null;
  image_uri?: string;
  timeout_ms?: number;
  network?: 'none' | 'default';
}): Promise<string[]> {
  return buildBoxliteImage({ image: IMAGE, image_uri, build_script, boxlite_home: home, timeout_ms, network, run });
}

function stagingLeft(): string[] {
  const images = join(home, 'images');
  return existsSync(images) ? readdirSync(images).filter(entry => entry.startsWith('.')) : [];
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof Error)) {
    throw new Error('expected a rejection with an Error');
  }
  return error;
}

describe('imageLayoutPath', () => {
  it('is a hash under <home>/images, whatever the build ref holds', () => {
    const path = imageLayoutPath({ boxlite_home: home, image: 'msb-gateway/..' });
    expect(dirname(path)).toBe(join(home, 'images'));
    expect(path).toBe(join(home, 'images', `msb-gateway-${sha('msb-gateway/..')}`));
    expect(imageLayoutPath({ boxlite_home: home, image: IMAGE })).toBe(
      imageLayoutPath({ boxlite_home: home, image: IMAGE }),
    );
  });
});

describe('readLayoutImageConfig', () => {
  it('follows a nested index past attestations', async () => {
    writeLayout({ layout: home, config: SUPERVISORD, nested: true });
    expect(await readLayoutImageConfig(home)).toEqual({ entrypoint: ['/usr/bin/supervisord'], cmd: ['-n'] });
  });

  it('rejects a digest that would leave blobs/sha256', async () => {
    writeFileSync(
      join(home, 'index.json'),
      JSON.stringify({ manifests: [{ mediaType: MANIFEST, digest: 'sha256:../../etc/passwd' }] }),
    );
    await expect(readLayoutImageConfig(home)).rejects.toThrow();
  });
});

describe('buildBoxliteImage', () => {
  it('builds, exports and publishes the layout, returning ENTRYPOINT plus CMD', async () => {
    let dockerfile = '';
    let script = '';
    const { run, calls } = fakeRun({
      onBuild: args => {
        const context = args.at(-1) ?? '';
        dockerfile = readFileSync(argAfter({ args, flag: '--file' }), 'utf8');
        script = readFileSync(join(context, 'build.sh'), 'utf8');
      },
    });

    expect(await build({ run })).toEqual(['/usr/bin/supervisord', '-n']);

    const tag = `msb-gateway/${sha(IMAGE)}`;
    expect(calls.map(({ command, args }) => [command, ...args.slice(0, 2)])).toEqual([
      ['docker', 'version'],
      ['docker', 'image', 'inspect'],
      ['docker', 'build', '--tag'],
      ['docker', 'save', '--output'],
      ['tar', '--extract', '--no-same-owner'],
    ]);
    expect(calls[1]?.args).toEqual(['image', 'inspect', '--', BASE]);
    expect(calls[2]?.args[2]).toBe(tag);
    expect(calls[3]?.args.at(-1)).toBe(tag);
    expect(dockerfile).toBe(buildDockerfile({ image_uri: BASE, build_script: SCRIPT }));
    expect(script).toBe(SCRIPT);

    const layout = imageLayoutPath({ boxlite_home: home, image: IMAGE });
    expect(await readLayoutImageConfig(layout)).toEqual({ entrypoint: ['/usr/bin/supervisord'], cmd: ['-n'] });
    expect(stagingLeft()).toEqual([]);
  });

  it('pulls a base that is not present locally', async () => {
    const { run, calls } = fakeRun({ outcomes: { inspect: 1 } });
    await build({ run, build_script: null });
    expect(calls[2]?.args).toEqual(['pull', '--', BASE]);
  });

  it('falls back to CMD when the image has no ENTRYPOINT', async () => {
    const { run } = fakeRun({ config: { config: { Cmd: ['/bin/sh'] } } });
    expect(await build({ run })).toEqual(['/bin/sh']);
  });

  it('replaces an earlier layout of the same image, and a failed rebuild keeps it', async () => {
    await build({ run: fakeRun({ config: { config: { Cmd: ['/old'] } } }).run });
    expect(await build({ run: fakeRun({}).run })).toEqual(['/usr/bin/supervisord', '-n']);
    await expect(build({ run: fakeRun({ outcomes: { build: 1 } }).run })).rejects.toThrow('build script failed');
    const layout = imageLayoutPath({ boxlite_home: home, image: IMAGE });
    expect(await readLayoutImageConfig(layout)).toEqual({ entrypoint: ['/usr/bin/supervisord'], cmd: ['-n'] });
    expect(stagingLeft()).toEqual([]);
  });

  it('sweeps staging left by a crashed build and keeps foreign entries', async () => {
    const images = join(home, 'images');
    mkdirSync(join(images, '.msb-gateway-build-crashed'), { recursive: true });
    mkdirSync(join(images, 'foreign'));
    await build({ run: fakeRun({}).run });
    expect(stagingLeft()).toEqual([]);
    expect(existsSync(join(images, 'foreign'))).toBe(true);
  });

  it.each<[string, Partial<Record<string, Outcome>>, string | null, string]>([
    ['docker cannot be spawned', { version: 'spawn-error' }, SCRIPT, 'docker is unavailable'],
    ['the daemon is down', { version: 1 }, SCRIPT, 'docker is unavailable'],
    [
      'the base is missing and the pull fails',
      { inspect: 1, pull: 1 },
      SCRIPT,
      'base image not found or cannot be pulled',
    ],
    [
      'the script fails',
      { build: 1 },
      SCRIPT,
      'build script failed; build network is disabled, see MSB_GATEWAY_BUILD_NETWORK',
    ],
    ['a script-less build fails', { build: 1 }, null, 'image build failed'],
    ['docker save fails', { save: 1 }, SCRIPT, 'image export failed'],
    ['tar fails', { tar: 2 }, SCRIPT, 'image export failed'],
    ['tar cannot be spawned', { tar: 'spawn-error' }, SCRIPT, 'image export failed'],
    ['the build times out', { build: 'timeout' }, SCRIPT, 'image build timed out'],
    ['the pull times out', { inspect: 1, pull: 'timeout' }, SCRIPT, 'image build timed out'],
  ])('fails with a fixed text when %s, and cleans up', async (_case, outcomes, build_script, reason) => {
    const error = await failure(build({ run: fakeRun({ outcomes }).run, build_script }));
    expect(error.name).toBe('BuildStepError');
    expect(error.message).toBe(reason);
    expect(stagingLeft()).toEqual([]);
    expect(existsSync(imageLayoutPath({ boxlite_home: home, image: IMAGE }))).toBe(false);
  });

  it('fails with fixed texts for an image without entrypoint or an unreadable layout', async () => {
    expect((await failure(build({ run: fakeRun({ config: { config: {} } }).run }))).message).toBe(
      'image has no entrypoint',
    );
    expect((await failure(build({ run: fakeRun({ config: 'not an image config' }).run }))).message).toBe(
      'image export failed',
    );
    expect(stagingLeft()).toEqual([]);
  });

  it('cuts the build script off the network unless build_network is default', async () => {
    const isolated = fakeRun({});
    await build({ run: isolated.run });
    expect(isolated.calls.find(call => call.args[0] === 'build')?.args).toContain('--network=none');
    const open = fakeRun({});
    await build({ run: open.run, network: 'default' });
    expect(open.calls.find(call => call.args[0] === 'build')?.args.join(' ')).not.toContain('--network');
  });

  it('rejects an image_uri that could add Dockerfile instructions, before running anything', async () => {
    const { run, calls } = fakeRun({});
    const error = await failure(build({ run, image_uri: `${BASE}\nRUN echo SCRIPTMARK` }));
    expect(error.message).toBe('invalid image_uri');
    expect(calls).toEqual([]);
  });

  it('times out once the overall deadline has passed', async () => {
    const { run, calls } = fakeRun({});
    expect((await failure(build({ run, timeout_ms: 0 }))).message).toBe('image build timed out');
    expect(calls).toEqual([]);
  });

  it('passes the remaining budget to every step', async () => {
    const budgets: (number | undefined)[] = [];
    const { run } = fakeRun({});
    await build({
      run: params => {
        budgets.push(params.timeout_ms);
        return run(params);
      },
      timeout_ms: 60_000,
    });
    expect(budgets).toHaveLength(5);
    expect(budgets.every(budget => budget !== undefined && budget > 0 && budget <= 60_000)).toBe(true);
  });

  it('never carries the script into an error message', async () => {
    for (const outcomes of [{ build: 1 }, { save: 1 }, { build: 'timeout' as const }]) {
      const error = await failure(build({ run: fakeRun({ outcomes }).run }));
      expect(error.message).not.toContain('SCRIPTMARK');
    }
  });
});
