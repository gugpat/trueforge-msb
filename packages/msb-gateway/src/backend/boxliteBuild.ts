import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { GatewayConfig } from '../config';
import { PRIVATE_DIR } from './boxliteHardening';
import { isNotFound } from './execLog';
import {
  buildDockerfile,
  buildNetworkHint,
  BuildStepError,
  entrypointFromImageConfig,
  runQuiet,
  writeBuildContext,
  type RunCommand,
} from './imageBuild';

const IMAGES_DIR = 'images';
// Prefixed so the gateway's entries never clash with whatever BoxLite keeps in its own `images/`.
const LAYOUT_PREFIX = 'msb-gateway-';
const STAGING_PREFIX = '.msb-gateway-build-';

const REASON = {
  timeout: 'image build timed out',
  docker_unavailable: 'docker is unavailable',
  base_image: 'base image not found or cannot be pulled',
  script: 'build script failed',
  build: 'image build failed',
  export: 'image export failed',
  invalid_image_uri: 'invalid image_uri',
  no_entrypoint: 'image has no entrypoint',
} as const;

/** sha256 of the image name: a fixed-length path segment and docker tag. */
function imageId(image: string): string {
  return createHash('sha256').update(image).digest('hex');
}

/** The OCI layout directory a built image lives in; boxes boot from it through `rootfsPath` (spike G2). */
export function imageLayoutPath({ boxlite_home, image }: { boxlite_home: string; image: string }): string {
  return join(boxlite_home, IMAGES_DIR, `${LAYOUT_PREFIX}${imageId(image)}`);
}

// Digest-checked so a descriptor can never point outside `blobs/sha256`.
const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const DescriptorSchema = z.object({
  mediaType: z.string(),
  digest: DigestSchema,
  platform: z.object({ os: z.string() }).optional(),
});
const OciIndexSchema = z.object({ manifests: z.array(DescriptorSchema) });
const OciManifestSchema = z.object({ config: z.object({ digest: DigestSchema }) });
const ImageConfigSchema = z.object({
  config: z.object({ Entrypoint: z.array(z.string()).nullish(), Cmd: z.array(z.string()).nullish() }).nullish(),
});
type Descriptor = z.infer<typeof DescriptorSchema>;

// `docker save` writes a manifest or, with the containerd store, a nested index; attestations have os `unknown`.
const MAX_INDEX_DEPTH = 3;

async function readBlob({ layout, digest }: { layout: string; digest: string }): Promise<unknown> {
  return JSON.parse(await readFile(join(layout, 'blobs', 'sha256', digest.slice('sha256:'.length)), 'utf8'));
}

function imageManifest(manifests: Descriptor[]): Descriptor {
  const descriptor = manifests.find(({ platform }) => platform?.os !== 'unknown');
  if (descriptor === undefined) {
    throw new Error('oci index has no image manifest');
  }
  return descriptor;
}

/** ENTRYPOINT and CMD from the image config an OCI layout's `index.json` leads to. */
export async function readLayoutImageConfig(
  layout: string,
): Promise<{ entrypoint: string[] | null; cmd: string[] | null }> {
  let descriptor = imageManifest(
    OciIndexSchema.parse(JSON.parse(await readFile(join(layout, 'index.json'), 'utf8'))).manifests,
  );
  for (let depth = 0; /index|manifest\.list/.test(descriptor.mediaType); depth += 1) {
    if (depth >= MAX_INDEX_DEPTH) {
      throw new Error('oci index nests too deep');
    }
    descriptor = imageManifest(OciIndexSchema.parse(await readBlob({ layout, digest: descriptor.digest })).manifests);
  }
  const manifest = OciManifestSchema.parse(await readBlob({ layout, digest: descriptor.digest }));
  const { config } = ImageConfigSchema.parse(await readBlob({ layout, digest: manifest.config.digest }));
  return { entrypoint: config?.Entrypoint ?? null, cmd: config?.Cmd ?? null };
}

/**
 * `docker build` -> `docker save` -> OCI layout under `<boxlite_home>/images` (spike G2). Every failure is a
 * BuildStepError with a fixed text; docker output is never read, so neither it nor the script can reach a reason.
 * Builds run one at a time (BuildService), so publishing needs no lock.
 */
export async function buildBoxliteImage({
  image,
  image_uri,
  build_script,
  boxlite_home,
  timeout_ms,
  network,
  run = runQuiet,
}: {
  image: string;
  image_uri: string;
  build_script: string | null;
  boxlite_home: string;
  timeout_ms: number;
  network: GatewayConfig['build_network'];
  run?: RunCommand;
}): Promise<string[]> {
  let dockerfile: string;
  try {
    dockerfile = buildDockerfile({ image_uri, build_script });
  } catch (error) {
    throw new BuildStepError(REASON.invalid_image_uri, { cause: error });
  }
  const deadline = Date.now() + timeout_ms;
  // One deadline for the whole build, so a hung save or extract cannot block the build queue either.
  const step = async ({ command, args }: { command: string; args: string[] }): Promise<boolean> => {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new BuildStepError(REASON.timeout);
    }
    const exit = await run({ command, args, timeout_ms: left }).catch((error: unknown) => {
      throw new BuildStepError(command === 'docker' ? REASON.docker_unavailable : REASON.export, { cause: error });
    });
    if (exit === 'timeout') {
      throw new BuildStepError(REASON.timeout);
    }
    return exit === 0;
  };
  const tag = `msb-gateway/${imageId(image)}`;

  if (!(await step({ command: 'docker', args: ['version'] }))) {
    throw new BuildStepError(REASON.docker_unavailable);
  }
  // A local-only base (the TrueForge image on the host) must not be pulled; `--` keeps the reference an operand.
  if (
    !(await step({ command: 'docker', args: ['image', 'inspect', '--', image_uri] })) &&
    !(await step({ command: 'docker', args: ['pull', '--', image_uri] }))
  ) {
    throw new BuildStepError(REASON.base_image);
  }

  const images = join(boxlite_home, IMAGES_DIR);
  await mkdir(images, { recursive: true, mode: PRIVATE_DIR });
  // Builds run one at a time, so staging dirs left by a crashed run (each holds a full image.tar) are stale.
  for (const entry of await readdir(images)) {
    if (entry.startsWith(STAGING_PREFIX)) {
      await rm(join(images, entry), { recursive: true, force: true });
    }
  }
  // Staged next to the target (same filesystem for the rename); mkdtemp creates it 0700.
  const staging = await mkdtemp(join(images, STAGING_PREFIX));
  try {
    const buildArgs = await writeBuildContext({
      context: join(staging, 'context'),
      dockerfile,
      build_script,
      tag,
      network,
    });
    if (!(await step({ command: 'docker', args: buildArgs }))) {
      throw new BuildStepError(
        build_script === null || build_script === ''
          ? REASON.build
          : `${REASON.script}${buildNetworkHint({ network, build_script })}`,
      );
    }

    const archive = join(staging, 'image.tar');
    const layout = join(staging, 'layout');
    await mkdir(layout, { mode: PRIVATE_DIR });
    if (
      !(await step({ command: 'docker', args: ['save', '--output', archive, tag] })) ||
      !(await step({
        command: 'tar',
        args: ['--extract', '--no-same-owner', '--file', archive, '--directory', layout],
      }))
    ) {
      throw new BuildStepError(REASON.export);
    }
    await chmod(layout, PRIVATE_DIR);

    const config = await readLayoutImageConfig(layout).catch((error: unknown) => {
      throw new BuildStepError(REASON.export, { cause: error });
    });
    let entrypoint: string[];
    try {
      entrypoint = entrypointFromImageConfig(config);
    } catch (error) {
      throw new BuildStepError(REASON.no_entrypoint, { cause: error });
    }

    // Published last, so a failed build never leaves a store entry. BuildService rebuilds only failed refs, so no box
    // boots from the layout being replaced.
    const target = imageLayoutPath({ boxlite_home, image });
    // The old layout moves into staging first, so a crash between the renames never leaves the target missing.
    const previous = join(staging, 'previous');
    const hadPrevious = await rename(target, previous).then(
      () => true,
      (error: unknown) => {
        if (isNotFound(error)) {
          return false;
        }
        throw error;
      },
    );
    try {
      await rename(layout, target);
    } catch (error) {
      if (hadPrevious) {
        await rename(previous, target).catch(() => undefined);
      }
      throw error;
    }
    return entrypoint;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
