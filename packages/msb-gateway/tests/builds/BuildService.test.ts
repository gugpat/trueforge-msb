import type { BuildRequest } from '../../src/api/schemas';
import { makeDeps } from '../helpers';

const request = (build_ref: string): { build_ref: string; request: BuildRequest } => ({
  build_ref,
  request: { tenant: 'acme', image_uri: 'docker.io/library/alpine', build_script: null },
});

describe('BuildService.stop', () => {
  it('awaits the running job, skips queued ones and starts nothing afterwards', async () => {
    const h = makeDeps();
    const original = h.backend.buildImage.bind(h.backend);
    const releases: (() => void)[] = [];
    const started: string[] = [];
    h.backend.buildImage = async params => {
      started.push(params.image);
      await new Promise<void>(resolve => releases.push(resolve));
      return original(params);
    };

    h.deps.builds.request(request('acme.one'));
    h.deps.builds.request(request('acme.two'));
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['msb-gateway/acme.one']);

    let stopped = false;
    const stopping = h.deps.builds.stop().then(() => {
      stopped = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(stopped).toBe(false);

    releases.shift()?.();
    await stopping;
    expect(h.store.getBuild('acme.one')?.status).toBe('ready');
    expect(h.store.getBuild('acme.two')?.status).toBe('pending');
    expect(started).toEqual(['msb-gateway/acme.one']);

    h.deps.builds.request(request('acme.three'));
    await new Promise(resolve => setImmediate(resolve));
    expect(started).toEqual(['msb-gateway/acme.one']);
    expect(h.store.getBuild('acme.three')?.status).toBe('pending');
    expect(h.deps.builds.failInterruptedBuilds()).toBe(2);
  });

  it('resolves immediately when idle', async () => {
    await expect(makeDeps().deps.builds.stop()).resolves.toBeUndefined();
  });
});
