import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SandboxBackend } from '../../src/backend/SandboxBackend';
import { SdkMicrosandboxBackend } from '../../src/backend/SdkMicrosandboxBackend';
import { captureLogger, newSandboxName, requireMsbHome, requireTestImage, sandboxSpec } from './support';

const IMAGE = requireTestImage(process.env);
const MSB_HOME = requireMsbHome(process.env);
// Where the installed gateway keeps its state; searched too when present on this host.
const GATEWAY_STATE_DIR = '/var/lib/msb-gateway';
const run = promisify(execFile);

const backend: SandboxBackend = new SdkMicrosandboxBackend({
  logger: captureLogger(),
  msb_home: MSB_HOME,
  build_timeout_ms: 30 * 60_000,
  build_network: 'none',
});
const created: string[] = [];

afterEach(async () => {
  for (const name of created.splice(0)) {
    await backend.remove(name);
  }
});

/** Files under the given roots that contain the text; grep exit 1 means none, anything else is a broken probe. */
async function filesContaining(text: string): Promise<string[]> {
  const roots = [MSB_HOME, GATEWAY_STATE_DIR].filter(root => existsSync(root));
  try {
    const { stdout } = await run('grep', ['-rlF', '--', text, ...roots], { maxBuffer: 1024 * 1024 });
    return stdout.split('\n').filter(line => line !== '');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 1) {
      return [];
    }
    throw error;
  }
}

function logFiles(name: string): { file: string; mode: number }[] {
  const dir = join(MSB_HOME, 'sandboxes', name, 'logs');
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).map(file => ({ file, mode: statSync(join(dir, file)).mode & 0o777 }));
}

/** The exec.log the running VM process holds open, read through its fd (also works for an unlinked file). */
async function openExecLog(name: string): Promise<{ target: string; size: number; content: string }> {
  const { stdout } = await run('pgrep', ['-f', `msb machine --name ${name}`]);
  const pid = stdout.split('\n').find(line => line !== '');
  if (pid === undefined) {
    throw new Error(`no VM process for ${name}`);
  }
  const fdDir = `/proc/${pid}/fd`;
  for (const fd of readdirSync(fdDir)) {
    let target: string;
    try {
      target = readlinkSync(join(fdDir, fd));
    } catch {
      continue;
    }
    if (target.includes('/logs/exec.log')) {
      const path = join(fdDir, fd);
      return { target, size: statSync(path).size, content: readFileSync(path, 'latin1') };
    }
  }
  throw new Error(`VM of ${name} holds no exec.log open`);
}

/** While the VM runs, exec.log keeps its path (so the next discard reaches it again) and holds no output. */
async function expectEmptyOpenExecLog({ name, texts }: { name: string; texts: string[] }): Promise<void> {
  const log = await openExecLog(name);
  expect(log.target).not.toMatch(/\(deleted\)$/);
  expect(log.size).toBe(0);
  for (const text of texts) {
    expect(log.content).not.toContain(text);
  }
}

it('no exec output persists in plaintext', async () => {
  const name = newSandboxName();
  created.push(name);
  await backend.createSandbox(sandboxSpec({ name, image: IMAGE }));
  // The commands never contain the sentinels themselves, so a hit can only be output or file content.
  const nonce = randomBytes(8).toString('hex');
  const sentinel = `LOGSENTINEL-${nonce}`;
  const fileSentinel = `FILESENTINEL-${nonce}`;
  const exec = (): ReturnType<SandboxBackend['exec']> =>
    backend.exec({ name, command: `printf 'LOGSENTINEL-%s\\n' ${nonce}`, cwd: null, env: {}, timeout_ms: 30_000 });

  for (let round = 1; round <= 3; round += 1) {
    expect((await exec()).output).toBe(`${sentinel}\n`);
    expect(await filesContaining(sentinel)).toEqual([]);
    await expectEmptyOpenExecLog({ name, texts: [sentinel] });
  }
  // What microsandbox writes besides exec.log (kernel/runtime diagnostics) stays owner-only.
  const logsDir = join(MSB_HOME, 'sandboxes', name, 'logs');
  expect(statSync(logsDir).mode & 0o077).toBe(0);
  expect(logFiles(name).filter(entry => (entry.mode & 0o077) !== 0)).toEqual([]);

  // Reading a file must not leave its content behind either.
  await backend.exec({
    name,
    command: `printf 'FILESENTINEL-%s' ${nonce} > /tmp/read-me.txt`,
    cwd: null,
    env: {},
    timeout_ms: 30_000,
  });
  expect((await backend.readFile({ name, path: '/tmp/read-me.txt', max_bytes: 1024 })).toString()).toBe(fileSentinel);
  expect(await filesContaining(fileSentinel)).toEqual([]);
  const afterRead = await openExecLog(name);
  expect(afterRead.content).not.toContain(fileSentinel);

  await backend.stop(name);
  expect(logFiles(name).map(entry => entry.file)).not.toContainEqual(expect.stringMatching(/^exec\.log/));

  // A resumed VM opens a fresh exec.log; the gateway empties that one as well.
  await backend.start(name);
  expect((await exec()).output).toBe(`${sentinel}\n`);
  expect(await filesContaining(sentinel)).toEqual([]);
  await expectEmptyOpenExecLog({ name, texts: [sentinel] });

  await backend.remove(name);
  expect(existsSync(join(MSB_HOME, 'sandboxes', name))).toBe(false);
  expect(await filesContaining(sentinel)).toEqual([]);
});
