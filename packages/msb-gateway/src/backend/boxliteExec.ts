import type { Boxlite } from '@boxlite-ai/boxlite';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { MAX_EXEC_OUTPUT_BYTES, TIMEOUT_EXIT_CODE, truncationNote } from './execLimits';
import { BackendFileError } from './SandboxBackend';

type SdkBox = Awaited<ReturnType<Boxlite['create']>>;
type SdkExecution = Awaited<ReturnType<SdkBox['exec']>>;
type GuestExecution = Pick<SdkExecution, 'stdin' | 'stdout' | 'stderr' | 'wait' | 'kill'>;

/** The part of a running box the guest operations use; the real `JsBox` satisfies it. */
export interface GuestBox {
  exec(...args: Parameters<SdkBox['exec']>): Promise<GuestExecution>;
}

export interface GuestRun {
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  truncated: boolean;
}

const FILE_STEP_TIMEOUT_MS = 120_000;
const REAP_TIMEOUT_MS = 5000;
const EXEC_ID_ENV = 'MSB_EXEC_ID';
// A multiple of 3, so every stdin chunk is complete base64.
const WRITE_CHUNK_BYTES = 768 * 1024;

/**
 * Runs `argv` in the guest and reads it to its end, keeping at most `max_bytes` of each stream. On timeout the guest
 * process is killed and the output read so far is returned. Failures of the SDK itself carry a fixed text.
 */
export async function runGuest({
  box,
  argv,
  env = {},
  cwd = null,
  timeout_ms,
  max_bytes = MAX_EXEC_OUTPUT_BYTES,
  stdin,
  reap = true,
}: {
  box: GuestBox;
  argv: string[];
  env?: Record<string, string>;
  cwd?: string | null;
  timeout_ms: number;
  max_bytes?: number;
  stdin?: Buffer[];
  reap?: boolean;
}): Promise<GuestRun> {
  const [command, ...args] = argv;
  if (command === undefined) {
    throw new Error('empty command');
  }
  const out: string[] = [];
  const err: string[] = [];
  let size = 0;
  let truncated = false;
  const drain = async (stream: { next(): Promise<string | null> }, sink: string[]): Promise<void> => {
    for (;;) {
      const chunk = await stream.next();
      if (chunk === null) {
        return;
      }
      const room = max_bytes - size;
      const bytes = Buffer.byteLength(chunk);
      truncated ||= bytes > room;
      if (room > 0) {
        sink.push(bytes <= room ? chunk : Buffer.from(chunk).subarray(0, room).toString());
        size += Math.min(bytes, room);
      }
    }
  };
  // Killing the exec handle only ends the shell; the marker lets a timeout find the whole process tree.
  const execId = randomUUID();
  const guestEnv: [string, string][] = Object.entries(env);
  if (reap) {
    guestEnv.push([EXEC_ID_ENV, execId]);
  }
  const reapTree = async (): Promise<void> => {
    if (reap) {
      await reapGuest({ box, execId });
    }
  };
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  let execution: GuestExecution | undefined;
  // The deadline covers the setup too: a wedged box must not block the caller forever.
  const deadline = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve('timeout');
    }, timeout_ms);
  });
  const work = async (): Promise<number> => {
    const started = await box.exec(command, args, guestEnv, false, null, null, cwd);
    if (timedOut) {
      // Setup finished after the deadline: nobody reads this process any more.
      await started.kill().catch(() => undefined);
      await reapTree();
      return TIMEOUT_EXIT_CODE;
    }
    execution = started;
    // Stdin is always closed, so a command that reads it sees EOF instead of hanging until the deadline.
    const input = await started.stdin();
    const feed = async (): Promise<void> => {
      for (const chunk of stdin ?? []) {
        await input.write(chunk);
      }
      await input.close();
    };
    const [, , , result] = await Promise.all([
      drain(await started.stdout(), out),
      drain(await started.stderr(), err),
      feed(),
      started.wait(),
    ]);
    return result.exitCode;
  };
  try {
    const finished = work();
    const outcome = await Promise.race([finished, deadline]);
    if (outcome === 'timeout') {
      // The drains end once the kill closes the streams; their failures no longer matter.
      finished.catch(() => undefined);
      // Without an execution the setup is still pending; `work` reaps once it lands.
      if (execution !== undefined) {
        await execution.kill().catch(() => undefined);
        await reapTree();
      }
      return { exit_code: TIMEOUT_EXIT_CODE, stdout: out.join(''), stderr: err.join(''), timed_out: true, truncated };
    }
    return { exit_code: outcome, stdout: out.join(''), stderr: err.join(''), timed_out: false, truncated };
  } catch (error) {
    throw new Error('running the command in the box failed', { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

/** Kills every guest process that inherited the exec marker; best effort, as the box may already be gone. */
async function reapGuest({ box, execId }: { box: GuestBox; execId: string }): Promise<void> {
  const script = `for p in /proc/[0-9]*; do tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx '${EXEC_ID_ENV}=${execId}' && kill -9 "\${p#/proc/}"; done`;
  await runGuest({ box, argv: ['/bin/sh', '-c', script], timeout_ms: REAP_TIMEOUT_MS, reap: false }).catch(
    () => undefined,
  );
}

/** Combined output as the msb adapter reports it: stdout, then stderr. */
export function combinedOutput(run: GuestRun): string {
  return run.stdout + run.stderr + (run.truncated ? truncationNote(MAX_EXEC_OUTPUT_BYTES) : '');
}

async function step({
  box,
  argv,
  stdin,
  max_bytes,
}: {
  box: GuestBox;
  argv: string[];
  stdin?: Buffer[];
  max_bytes?: number;
}) {
  return runGuest({
    box,
    argv,
    timeout_ms: FILE_STEP_TIMEOUT_MS,
    ...(stdin === undefined ? {} : { stdin }),
    ...(max_bytes === undefined ? {} : { max_bytes }),
  });
}

/**
 * Binary-safe through base64 on stdout. Exec instead of the SDK's copyIn/copyOut, which would put plaintext guest
 * content in host temp files. Kind and size come from `stat`, and failures map to fixed texts, so neither
 * the path nor guest output (stderr, file content) reaches the client.
 */
export async function readGuestFile({
  box,
  path,
  max_bytes,
}: {
  box: GuestBox;
  path: string;
  max_bytes: number;
}): Promise<Buffer> {
  const tooLarge = new BackendFileError('too_large', `File exceeds ${String(max_bytes)} bytes`);
  const stat = await step({ box, argv: ['stat', '-L', '-c', '%F|%s', '--', path] });
  if (stat.exit_code !== 0 || stat.timed_out) {
    const exists = await step({ box, argv: ['test', '-e', path] });
    if (!exists.timed_out && exists.exit_code !== 0) {
      throw new BackendFileError('not_found', 'No such file');
    }
    throw new Error('reading the file failed');
  }
  const [kind, sizeText] = stat.stdout.trim().split('|');
  if (kind === 'directory') {
    throw new BackendFileError('is_directory', 'Path is a directory');
  }
  const size = Number(sizeText);
  // Devices and pipes report size 0 but never end.
  if ((kind !== 'regular file' && kind !== 'regular empty file') || !Number.isSafeInteger(size)) {
    throw new Error('reading the file failed');
  }
  if (size > max_bytes) {
    throw tooLarge;
  }
  // shortcut: up to 2x max_bytes of strings is buffered per read; lower max_bytes or stream if reads run concurrently.
  // The cap leaves room for base64's 4/3 growth and line breaks.
  const read = await step({ box, argv: ['base64', '--', path], max_bytes: max_bytes * 2 + 1024 });
  if (read.exit_code !== 0 || read.timed_out) {
    throw new Error('reading the file failed');
  }
  const content = Buffer.from(read.stdout, 'base64');
  // The file may have grown between stat and read.
  if (read.truncated || content.byteLength > max_bytes) {
    throw tooLarge;
  }
  return content;
}

export async function writeGuestFile({
  box,
  path,
  content,
}: {
  box: GuestBox;
  path: string;
  content: Buffer;
}): Promise<void> {
  // Argument arrays and a positional `$1`: the client-chosen path is never shell-parsed.
  const mkdir = await step({ box, argv: ['mkdir', '-p', '--', posix.dirname(path)] });
  if (mkdir.exit_code !== 0 || mkdir.timed_out) {
    throw new Error('creating the parent directory failed');
  }
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < content.byteLength; offset += WRITE_CHUNK_BYTES) {
    chunks.push(Buffer.from(content.subarray(offset, offset + WRITE_CHUNK_BYTES).toString('base64')));
  }
  // Synced: a crash of the VM drops unsynced guest writes (spike G7), and callers treat a written file as durable.
  const write = await step({ box, argv: ['sh', '-c', 'base64 -d > "$1" && sync', 'sh', path], stdin: chunks });
  if (write.exit_code !== 0 || write.timed_out) {
    throw new Error('writing the file failed');
  }
}
