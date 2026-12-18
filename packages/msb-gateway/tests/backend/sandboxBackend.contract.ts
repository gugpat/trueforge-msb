import { randomUUID } from 'node:crypto';
import { BackendFileError, type BackendSandboxSpec, type SandboxBackend } from '../../src/backend/SandboxBackend';

export interface ContractSubject {
  backend: SandboxBackend;
  /** A creatable spec for `name`; the host suite supplies a real image and a free port. */
  spec: (name: string) => BackendSandboxSpec;
  /** Releases what the subject created (host suite); optional for in-memory subjects. */
  cleanup?: () => Promise<void>;
}

/** Lifecycle, idempotence and `list()` promises of the seam, shared by fake, mocked and host runs. */
export function describeSandboxBackendContract(name: string, factory: () => Promise<ContractSubject>): void {
  describe(`${name}: SandboxBackend contract`, () => {
    let subject: ContractSubject;
    const ownedName = (): string => `contract.${randomUUID()}`;

    beforeEach(async () => {
      subject = await factory();
    });

    afterEach(async () => {
      await subject.cleanup?.();
    });

    it('lists a created sandbox as running', async () => {
      const { backend, spec } = subject;
      const id = ownedName();
      await backend.createSandbox(spec(id));
      expect(await backend.list()).toContainEqual({ name: id, state: 'running' });
      expect(await backend.state(id)).toBe('running');
    });

    it('stop and start are idempotent; a stopped sandbox stays listed', async () => {
      const { backend, spec } = subject;
      const id = ownedName();
      await backend.createSandbox(spec(id));
      await backend.stop(id);
      await backend.stop(id);
      expect(await backend.list()).toContainEqual({ name: id, state: 'stopped' });
      expect(await backend.state(id)).toBe('stopped');
      await backend.start(id);
      await backend.start(id);
      expect(await backend.state(id)).toBe('running');
    });

    it('removes a running sandbox, and removing an unknown one resolves', async () => {
      const { backend, spec } = subject;
      const id = ownedName();
      await backend.createSandbox(spec(id));
      await backend.remove(id);
      expect(await backend.state(id)).toBeUndefined();
      expect((await backend.list()).map(vm => vm.name)).not.toContain(id);
      await expect(backend.remove(id)).resolves.toBeUndefined();
      await expect(backend.remove(ownedName())).resolves.toBeUndefined();
    });

    it('reports undefined state for an unknown sandbox and stopping it resolves', async () => {
      const { backend } = subject;
      const id = ownedName();
      expect(await backend.state(id)).toBeUndefined();
      await expect(backend.stop(id)).resolves.toBeUndefined();
    });

    it('lists only names shaped <tenant>.<uuid>', async () => {
      const { backend, spec } = subject;
      const foreign = `foreign-${randomUUID()}`;
      await backend.createSandbox(spec(foreign));
      try {
        expect((await backend.list()).map(vm => vm.name)).not.toContain(foreign);
      } finally {
        await backend.remove(foreign);
      }
    });

    describe('exec and files', () => {
      const FILE = '/tmp/deep/er/blob.bin';
      let id: string;

      beforeEach(async () => {
        id = ownedName();
        await subject.backend.createSandbox(subject.spec(id));
      });

      const run = ({
        command,
        cwd = null,
        env = {},
        timeout_ms = 60_000,
      }: {
        command: string;
        cwd?: string | null;
        env?: Record<string, string>;
        timeout_ms?: number;
      }) => subject.backend.exec({ name: id, command, cwd, env, timeout_ms });

      it('returns exit code and stdout then stderr combined', async () => {
        expect(await run({ command: 'echo out; echo err >&2; exit 3' })).toEqual({
          exit_code: 3,
          output: 'out\nerr\n',
          timed_out: false,
        });
      });

      it('passes cwd and env', async () => {
        expect(await run({ command: 'pwd; echo "$GREETING"', cwd: '/tmp', env: { GREETING: 'hi there' } })).toEqual({
          exit_code: 0,
          output: '/tmp\nhi there\n',
          timed_out: false,
        });
      });

      it('reports a timeout', async () => {
        expect(await run({ command: 'sleep 100', timeout_ms: 500 })).toMatchObject({ timed_out: true });
      });

      it('never starts a stopped sandbox for exec or files', async () => {
        await subject.backend.stop(id);
        await expect(run({ command: 'echo hi' })).rejects.toThrow();
        await expect(subject.backend.readFile({ name: id, path: FILE, max_bytes: 10 })).rejects.toThrow();
        await expect(subject.backend.writeFile({ name: id, path: FILE, content: Buffer.from('x') })).rejects.toThrow();
        expect(await subject.backend.state(id)).toBe('stopped');
      });

      it('round-trips binary content above 1 MiB, creating parent directories', async () => {
        const content = Buffer.alloc(1.5 * 1024 * 1024);
        for (let index = 0; index < content.length; index += 1) {
          content[index] = index % 256;
        }
        await subject.backend.writeFile({ name: id, path: FILE, content });
        const read = await subject.backend.readFile({ name: id, path: FILE, max_bytes: 26_214_400 });
        expect(read.equals(content)).toBe(true);
      });

      it('fails file reads with fixed texts that carry no path', async () => {
        await subject.backend.writeFile({ name: id, path: FILE, content: Buffer.from('payload') });
        await expect(subject.backend.readFile({ name: id, path: FILE, max_bytes: 3 })).rejects.toEqual(
          new BackendFileError('too_large', 'File exceeds 3 bytes'),
        );
        await expect(subject.backend.readFile({ name: id, path: '/tmp/nope', max_bytes: 10 })).rejects.toEqual(
          new BackendFileError('not_found', 'No such file'),
        );
        await expect(subject.backend.readFile({ name: id, path: '/tmp/deep', max_bytes: 10 })).rejects.toEqual(
          new BackendFileError('is_directory', 'Path is a directory'),
        );
      });
    });
  });
}
