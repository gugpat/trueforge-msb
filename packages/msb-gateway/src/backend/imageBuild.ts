import { spawn } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GatewayConfig } from '../config';
import { PRIVATE_DIR, PRIVATE_FILE } from './boxliteHardening';

/** A build failure whose message is a fixed text, safe to report as the build reason. */
export class BuildStepError extends Error {
  override readonly name = 'BuildStepError';
}

/** Set explicitly after a build script; matches the TrueForge sandbox image. */
export const TRUEFORGE_ENTRYPOINT = '["/usr/bin/supervisord", "-n"]';

/** Whitespace would let the reference add Dockerfile instructions after `FROM`. */
export function assertImageUri(image_uri: string): void {
  if (/\s/.test(image_uri)) {
    throw new Error('invalid image_uri');
  }
}

const SCRIPT_FILE = 'build.sh';
const SCRIPT_TARGET = '/tmp/msb-gateway-build.sh';
const SCRIPT_MODE = 0o644;

/**
 * The script is a bind mount for its RUN only (BuildKit), so it lands in no layer and no image history. The explicit
 * ENTRYPOINT matches the TrueForge sandbox image.
 */
export function buildDockerfile({
  image_uri,
  build_script,
}: {
  image_uri: string;
  build_script: string | null;
}): string {
  assertImageUri(image_uri);
  if (build_script === null || build_script === '') {
    return `FROM ${image_uri}\n`;
  }
  return [
    `FROM ${image_uri}`,
    `RUN --mount=type=bind,source=${SCRIPT_FILE},target=${SCRIPT_TARGET} ["bash", "-l", "${SCRIPT_TARGET}"]`,
    `ENTRYPOINT ${TRUEFORGE_ENTRYPOINT}`,
    '',
  ].join('\n');
}

/** Writes the Dockerfile and the script into a new private `context` directory; returns the `docker build` args. */
export async function writeBuildContext({
  context,
  dockerfile,
  build_script,
  tag,
  network,
}: {
  context: string;
  dockerfile: string;
  build_script: string | null;
  tag: string;
  network: GatewayConfig['build_network'];
}): Promise<string[]> {
  await mkdir(context, { mode: PRIVATE_DIR });
  await writeFile(join(context, 'Dockerfile'), dockerfile, { mode: PRIVATE_FILE });
  if (build_script !== null && build_script !== '') {
    const script = join(context, SCRIPT_FILE);
    await writeFile(script, build_script, { mode: PRIVATE_FILE });
    // BuildKit keeps the mode but makes root the owner: a non-root USER in the base must still read it. The 0700
    // context dir keeps it private on the host; chmod because the service umask (077) masks writeFile's mode.
    await chmod(script, SCRIPT_MODE);
  }
  // `none` cuts RUN steps off the network; the daemon still pulls the FROM image.
  const networkArgs = network === 'none' ? ['--network=none'] : [];
  return ['build', '--tag', tag, ...networkArgs, '--file', join(context, 'Dockerfile'), context];
}

/** Fixed suffix for a failed build: scripts that fetch packages fail opaquely when the build network is off. */
export function buildNetworkHint({
  network,
  build_script,
}: {
  network: GatewayConfig['build_network'];
  build_script: string | null;
}): string {
  return network === 'none' && build_script !== null && build_script !== ''
    ? '; build network is disabled, see MSB_GATEWAY_BUILD_NETWORK'
    : '';
}

/** Docker semantics: ENTRYPOINT plus CMD as arguments, CMD alone otherwise. */
export function entrypointFromImageConfig(config: {
  entrypoint: readonly string[] | null;
  cmd: readonly string[] | null;
}): string[] {
  const entrypoint = config.entrypoint ?? [];
  const cmd = config.cmd ?? [];
  if (entrypoint.length > 0) {
    return [...entrypoint, ...cmd];
  }
  if (cmd.length > 0) {
    return [...cmd];
  }
  throw new Error('image has no entrypoint');
}

/**
 * Runs a command with an argument array (never a shell); output is discarded, only the exit code counts. Past
 * `timeout_ms` the process is killed and `'timeout'` returned.
 */
export function runQuiet({
  command,
  args,
  timeout_ms,
}: {
  command: string;
  args: string[];
  timeout_ms?: number;
}): Promise<number | 'timeout'> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore' });
    // shortcut: kills only the CLI; docker cancels the build when its client goes away, unverified on the host.
    const timer =
      timeout_ms === undefined
        ? undefined
        : setTimeout(() => {
            child.kill('SIGKILL');
            resolve('timeout');
          }, timeout_ms);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolve(code ?? -1);
    });
  });
}

export type RunCommand = typeof runQuiet;
