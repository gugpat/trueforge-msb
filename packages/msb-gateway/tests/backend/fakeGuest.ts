import { posix } from 'node:path';
import { TIMEOUT_EXIT_CODE } from '../../src/backend/execLimits';

export interface GuestOutcome {
  stdout: string;
  stderr: string;
  code: number;
  /** The process never ends on its own (a `sleep`): only a kill or the caller's deadline stops it. */
  hang?: boolean;
}

export interface GuestFs {
  files: Map<string, Buffer>;
  dirs: Set<string>;
  /** Exist, but `stat` fails on them with guest stderr that carries a secret. */
  denied: Set<string>;
}

const ok = (stdout = ''): GuestOutcome => ({ stdout, stderr: '', code: 0 });
const fail = (stderr: string): GuestOutcome => ({ stdout: '', stderr, code: 1 });

/** A tiny shell for the commands the shared contract uses: `echo`, `pwd`, `sleep`, `exit`, `;` and `>&2`. */
function shell({ script, env, cwd }: { script: string; env: Record<string, string>; cwd: string }): GuestOutcome {
  let stdout = '';
  let stderr = '';
  for (const raw of script.split(';')) {
    const line = raw.trim();
    const toStderr = line.endsWith('>&2');
    const words = line.replace(/>&2$/, '').trim();
    let text: string | undefined;
    if (words === 'pwd') {
      text = `${cwd}\n`;
    } else if (words.startsWith('echo ')) {
      const arg = words.slice(5).replace(/^"(.*)"$/, '$1');
      text = `${arg.replace(/\$(\w+)/g, (_match, key: string) => env[key] ?? '')}\n`;
    } else if (words.startsWith('sleep ')) {
      return { stdout, stderr, code: 0, hang: true };
    } else if (words.startsWith('exit ')) {
      return { stdout, stderr, code: Number(words.slice(5)) };
    }
    if (toStderr) {
      stderr += text ?? '';
    } else {
      stdout += text ?? '';
    }
  }
  return { stdout, stderr, code: 0 };
}

/** Emulates the guest commands the BoxLite adapter issues (stat, test, base64, mkdir, sh -c) over an in-memory fs. */
export function runFakeGuest({
  argv,
  env,
  cwd,
  stdin,
  fs,
}: {
  argv: string[];
  env: Record<string, string>;
  cwd: string | null;
  stdin: Buffer;
  fs: GuestFs;
}): GuestOutcome {
  const [command = '', ...args] = argv;
  if (command === '/bin/sh' && args[0] === '-c') {
    return shell({ script: args[1] ?? '', env, cwd: cwd ?? '/' });
  }
  const last = args[args.length - 1] ?? '';
  switch (command) {
    case 'stat': {
      const content = fs.files.get(last);
      if (fs.denied.has(last)) {
        return fail(`stat: cannot statx '${last}': SECRET-SENTINEL`);
      }
      if (fs.dirs.has(last)) {
        return ok('directory|4096\n');
      }
      return content === undefined
        ? fail(`stat: cannot statx '${last}'`)
        : ok(`regular file|${String(content.length)}\n`);
    }
    case 'test':
      return fs.files.has(last) || fs.dirs.has(last) || fs.denied.has(last) ? ok() : fail('');
    case 'base64': {
      const content = fs.files.get(last);
      return content === undefined ? fail('') : ok(content.toString('base64').replace(/(.{76})/g, '$1\n'));
    }
    case 'mkdir':
      for (let dir = last; dir !== '/' && dir !== '.'; dir = posix.dirname(dir)) {
        fs.dirs.add(dir);
      }
      return ok();
    case 'sh':
      fs.files.set(args[3] ?? '', Buffer.from(stdin.toString('latin1'), 'base64'));
      return ok();
    default:
      return fail(`${command}: not found`);
  }
}

/** `FakeSandboxBackend.execHandler` that answers the contract's shell commands like a real guest. */
export function fakeExecHandler({
  command,
  cwd,
  env,
}: {
  command: string;
  cwd: string | null;
  env: Record<string, string>;
}): { exit_code: number; output: string; timed_out: boolean } {
  const result = runFakeGuest({
    argv: ['/bin/sh', '-c', command],
    env,
    cwd,
    stdin: Buffer.alloc(0),
    fs: { files: new Map(), dirs: new Set(), denied: new Set() },
  });
  return {
    exit_code: result.hang === true ? TIMEOUT_EXIT_CODE : result.code,
    output: result.stdout + result.stderr,
    timed_out: result.hang === true,
  };
}
