import type { ExecEvent } from 'microsandbox';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunCommand } from '../../src/backend/imageBuild';
import type { SandboxBackend } from '../../src/backend/SandboxBackend';
import { collectExecOutput, SdkMicrosandboxBackend } from '../../src/backend/SdkMicrosandboxBackend';
import { createCaptureTransport, createLogger } from '../../src/logging';

// Loads the real SDK module (native binding included) but never talks to a microsandbox runtime.
describe('SdkMicrosandboxBackend without a runtime', () => {
  it('constructs without I/O and treats startDetached as a no-op', async () => {
    const backend: SandboxBackend = new SdkMicrosandboxBackend({
      logger: createLogger({ transports: [createCaptureTransport([])] }),
      msb_home: '/nonexistent/.microsandbox',
      build_timeout_ms: 60_000,
      build_network: 'none',
    });
    await expect(backend.startDetached({ name: 'acme.x', command: ['/bin/false'] })).resolves.toBeUndefined();
  });

  it('fails a build that hangs once the build timeout is spent, so it cannot block the build queue', async () => {
    const run_command = jest.fn<ReturnType<RunCommand>, Parameters<RunCommand>>(() => Promise.resolve('timeout'));
    const backend = new SdkMicrosandboxBackend({
      logger: createLogger({ transports: [createCaptureTransport([])] }),
      msb_home: '/nonexistent/.microsandbox',
      build_timeout_ms: 5_000,
      build_network: 'none',
      run_command,
    });
    await expect(
      backend.buildImage({ image: 'msb-gateway/x', image_uri: 'ubuntu:24.04', build_script: 'sleep infinity' }),
    ).rejects.toThrow('image build timed out');
    const timeout = run_command.mock.calls[0]?.[0].timeout_ms;
    expect(timeout).toBeGreaterThan(0);
    expect(timeout).toBeLessThanOrEqual(5_000);
  });

  it('builds from a context dir with the script mounted, off the network by default', async () => {
    let dockerfile = '';
    let script = '';
    const run_command = jest.fn<ReturnType<RunCommand>, Parameters<RunCommand>>(({ args }) => {
      const context = args.at(-1) ?? '';
      dockerfile = readFileSync(join(context, 'Dockerfile'), 'utf8');
      script = readFileSync(join(context, 'build.sh'), 'utf8');
      // Non-zero stops before docker save and the real Image.load.
      return Promise.resolve(1);
    });
    const backend = new SdkMicrosandboxBackend({
      logger: createLogger({ transports: [createCaptureTransport([])] }),
      msb_home: '/nonexistent/.microsandbox',
      build_timeout_ms: 5_000,
      build_network: 'none',
      run_command,
    });
    await expect(
      backend.buildImage({ image: 'msb-gateway/x', image_uri: 'ubuntu:24.04', build_script: 'echo SCRIPTMARK' }),
    ).rejects.toThrow(
      'image build failed (docker build exit 1); build network is disabled, see MSB_GATEWAY_BUILD_NETWORK',
    );
    expect(run_command).toHaveBeenCalledTimes(1);
    expect(run_command.mock.calls[0]?.[0].args).toContain('--network=none');
    expect(dockerfile).not.toContain('SCRIPTMARK');
    expect(script).toBe('echo SCRIPTMARK');
  });
});

function fakeStream(events: ExecEvent[], { hangAfter = false } = {}) {
  const queue = [...events];
  const kill = jest.fn(() => Promise.resolve());
  return {
    kill,
    stream: {
      recv: () => {
        const next = queue.shift();
        return next !== undefined || !hangAfter ? Promise.resolve(next ?? null) : new Promise<null>(() => undefined);
      },
      wait: () => Promise.resolve({ code: 0 }),
      kill,
    },
  };
}

const text = (value: string) => new TextEncoder().encode(value);

describe('collectExecOutput', () => {
  it('returns stdout before stderr, whatever order they arrive in, with the exit code', async () => {
    const { stream } = fakeStream([
      { kind: 'started', pid: 1 },
      { kind: 'stderr', data: text('err') },
      { kind: 'stdout', data: text('out ') },
      { kind: 'exited', code: 3 },
    ]);
    await expect(collectExecOutput({ stream, timeout_ms: 1_000, max_bytes: 100 })).resolves.toEqual({
      exit_code: 3,
      output: 'out err',
      timed_out: false,
    });
  });

  it('cuts output at max_bytes and says so', async () => {
    const { stream } = fakeStream([
      { kind: 'stdout', data: text('abcdef') },
      { kind: 'stdout', data: text('ghi') },
      { kind: 'exited', code: 0 },
    ]);
    const result = await collectExecOutput({ stream, timeout_ms: 1_000, max_bytes: 4 });
    expect(result.output).toBe('abcd\n[output truncated after 4 bytes]');
    expect(result.exit_code).toBe(0);
  });

  it('kills the process on timeout and returns the output read so far', async () => {
    const { stream, kill } = fakeStream([{ kind: 'stdout', data: text('partial') }], { hangAfter: true });
    await expect(collectExecOutput({ stream, timeout_ms: 20, max_bytes: 100 })).resolves.toEqual({
      exit_code: 124,
      output: 'partial',
      timed_out: true,
    });
    expect(kill).toHaveBeenCalledTimes(1);
  });
});
