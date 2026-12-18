import { join } from 'node:path/posix';
import {
  createProvider,
  e2eEnvironment,
  E2eResources,
  ensureBuildReady,
  eventually,
  execOk,
  GatewayAdmin,
  memoryLogger,
  reaperDeadline,
  requireE2eConfig,
} from './support';

const config = requireE2eConfig();
const { logger } = memoryLogger();
const admin = new GatewayAdmin(config);
const resources = new E2eResources();
// Idle stop after one minute is part of what this file checks.
const provider = createProvider({ config, logger, idleTimeoutMinutes: 1, maxDurationMinutes: 30 });

const SKILL_PATH = 'skills/demo/SKILL.md';
const SKILL_CONTENT = Buffer.from('---\nname: demo\ndescription: E2E skill\n---\n\n# Demo\n\nUmlaut: äöü\n');

let sandboxId = '';

beforeAll(async () => {
  await ensureBuildReady(provider);
  sandboxId = await resources.createSandbox(provider, e2eEnvironment());
}, 25 * 60_000);

afterAll(async () => {
  await resources.releaseAll({ provider, admin });
}, 5 * 60_000);

describe('MicrosandboxSandboxProvider against msb-gateway', () => {
  it('runs a command', async () => {
    const result = await execOk(provider, { sandboxId, command: 'echo ok' });

    expect(result).toEqual({ exitCode: 0, output: 'ok\n' });
  });

  it('uploads a skill file and downloads the same bytes', async () => {
    await provider.uploadFile({ sandboxId, remotePath: SKILL_PATH, content: SKILL_CONTENT });

    const downloaded = await provider.downloadFile({ sandboxId, path: SKILL_PATH });

    expect(downloaded.equals(SKILL_CONTENT)).toBe(true);
  });

  it('finds the uploaded skill from an exec in the skills directory', async () => {
    const result = await execOk(provider, {
      sandboxId,
      command: 'test -f demo/SKILL.md && head -n 2 demo/SKILL.md',
      cwd: provider.getSkillsDir(),
    });

    expect(provider.getSkillsDir()).toBe(join('/opt', 'tf', 'skills'));
    expect(result).toEqual({ exitCode: 0, output: '---\nname: demo\n' });
  });

  it(
    'idle-stops the sandbox and starts it again on the next exec',
    async () => {
      const lastActivity = Date.now();
      // Idle limit one minute; the reaper acts on its next tick after that.
      const state = await eventually({
        probe: () => admin.sandboxState(sandboxId),
        until: value => value === 'stopped',
        timeoutMs: reaperDeadline({ since: lastActivity, limitMinutes: 1, ticks: 3 }) - Date.now(),
        intervalMs: 5_000,
      });
      expect(state).toBe('stopped');

      const result = await execOk(provider, { sandboxId, command: 'echo again' });

      expect(result).toEqual({ exitCode: 0, output: 'again\n' });
      expect(await admin.sandboxState(sandboxId)).toBe('running');
      // The file system survives the stop.
      expect((await provider.downloadFile({ sandboxId, path: SKILL_PATH })).equals(SKILL_CONTENT)).toBe(true);
    },
    6 * 60_000,
  );
});
