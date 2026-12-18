import { z } from 'zod';

export type E2eBackend = 'microsandbox' | 'boxlite';

export interface HostResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a bash script on the sandbox host (see `hostRun`); `timeoutMs` overrides its default. */
export type HostScriptRunner = (script: string, timeoutMs?: number) => Promise<HostResult>;

/** What the E2E suites look at on the host, independent of the backend that runs the VMs. */
export interface HostInspector {
  backend: E2eBackend;
  /** systemd unit whose journal must stay free of secrets. */
  journalUnit: string;
  /** Directory under the data directory that holds secret values while their sandbox exists. */
  secretStoreDir: string;
  /** How a network_block_all sandbox resolves names: not at all, or through the host-wide DNS filter. */
  blockAllDns: 'blocked' | 'host-filter';
  /** Names of the VMs the backend knows on the host. */
  sandboxNames: () => Promise<string[]>;
  /** Stops a VM behind the gateway's back, as an operator or a crash would. */
  stopOutOfBand: (sandboxId: string) => Promise<void>;
  /** Erases secret values the backend keeps after their sandbox is gone; the gateway may restart meanwhile. */
  purgeSecretResidue: () => Promise<void>;
}

/** Unset means microsandbox, so existing runs behave as before; anything unknown fails loudly. */
export function e2eBackend(env: Record<string, string | undefined>): E2eBackend {
  const value = env['MSB_E2E_BACKEND'];
  if (value === undefined || value === '' || value === 'microsandbox') {
    return 'microsandbox';
  }
  if (value === 'boxlite') {
    return 'boxlite';
  }
  throw new Error(`MSB_E2E_BACKEND must be unset, "microsandbox" or "boxlite", got "${value}"`);
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** msb CLI as the gateway's service user, against the gateway's microsandbox home. */
const MSB_AS_SERVICE = 'runuser -u msb-gateway -- env MSB_HOME="$MSB_HOME" "$MSB_HOME/bin/msb"';

// Unit, user and checkout as installed by deploy/pve/install-boxlite-gateway.sh.
const BOXLITE_UNIT = 'boxlite-gateway';
const BOXLITE_USER = 'boxlite-gateway';
const BOXLITE_SERVICE_HOME = '/var/lib/boxlite-gateway-home';
const BOXLITE_CHECKOUT = '/opt/msb-gateway';
// Stopping the unit stops every box first (up to TimeoutStopSec=160), then the purge runs.
const PURGE_TIMEOUT_MS = 6 * 60_000;

// The BoxLite CLI must not touch the service home (runtime lock, AppArmor profile), so boxes are read from
// boxlite.db, read-only. unverified: the v0.16.4 schema; the script takes the one box table with id and name
// columns and fails with the schema otherwise.
const BOX_ROWS_JS = [
  'import { DatabaseSync } from "node:sqlite";',
  'const db = new DatabaseSync(process.argv[1], { readOnly: true });',
  'const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = \'table\'").all().map(row => String(row.name));',
  // JSON.stringify double-quotes the name, which SQLite reads as an identifier.
  'const columns = table => db.prepare("PRAGMA table_info(" + JSON.stringify(table) + ")").all().map(column => String(column.name));',
  'const fits = tables.filter(table => /box/i.test(table) && columns(table).includes("id") && columns(table).includes("name"));',
  'if (fits.length !== 1) {',
  '  process.stderr.write("unexpected boxlite.db schema: " + JSON.stringify(tables.map(table => [table, columns(table)])));',
  '  process.exit(3);',
  '}',
  'process.stdout.write(JSON.stringify(db.prepare("SELECT id, name FROM " + JSON.stringify(fits[0])).all()));',
].join('\n');

const NamesSchema = z.array(z.object({ name: z.string() }));

function parseNames(stdout: string): string[] {
  return NamesSchema.parse(JSON.parse(stdout)).map(entry => entry.name);
}

function mustSucceed({ label, result }: { label: string; result: HostResult }): HostResult {
  if (result.code !== 0) {
    throw new Error(`${label} failed (${String(result.code)}): ${result.stderr}`);
  }
  return result;
}

function microsandboxInspector(run: HostScriptRunner): HostInspector {
  return {
    backend: 'microsandbox',
    journalUnit: 'msb-gateway',
    secretStoreDir: 'secrets',
    blockAllDns: 'blocked',
    sandboxNames: async () => {
      const { stdout } = mustSucceed({ label: 'msb ls', result: await run(`${MSB_AS_SERVICE} ls --format json`) });
      // `msb ls` prints a sentence, not JSON, when no sandbox exists.
      return stdout.trim().startsWith('No sandboxes') ? [] : parseNames(stdout);
    },
    stopOutOfBand: async sandboxId => {
      const result = await run(`${MSB_AS_SERVICE} stop --quiet --timeout 20 -- ${shellQuote(sandboxId)}`);
      if (result.code !== 0 || result.stderr !== '') {
        throw new Error(`msb stop failed (${String(result.code)}): ${result.stderr}`);
      }
    },
    // microsandbox drops a binding's file together with its sandbox.
    purgeSecretResidue: () => Promise.resolve(),
  };
}

const BoxRowsSchema = z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]+$/), name: z.string().nullable() }));

function boxliteInspector(run: HostScriptRunner): HostInspector {
  const boxRows = async (): Promise<z.infer<typeof BoxRowsSchema>> => {
    const { stdout } = mustSucceed({
      label: 'reading boxlite.db',
      result: await run(
        `umask 077\nrunuser -u ${BOXLITE_USER} -- node --input-type=module -e ${shellQuote(BOX_ROWS_JS)} "$MSB_HOME/db/boxlite.db"`,
      ),
    });
    return BoxRowsSchema.parse(JSON.parse(stdout));
  };
  return {
    backend: 'boxlite',
    journalUnit: BOXLITE_UNIT,
    // Spike G6/G7b: BoxLite keeps secret values in boxlite.db, also after the box is removed.
    secretStoreDir: 'db',
    // Spike G5: block-all is a dummy allow list; names resolve through the host's shared unbound filter.
    blockAllDns: 'host-filter',
    sandboxNames: async () => (await boxRows()).flatMap(row => (row.name === null ? [] : [row.name])),
    // Spike G7: SIGKILL on a box's host processes is a crash the runtime reports as stopped. unverified: that every
    // box process holds a file under boxes/<id>/ (disk, sockets, logs) and the gateway's own process is excluded.
    stopOutOfBand: async sandboxId => {
      const row = (await boxRows()).find(candidate => candidate.name === sandboxId);
      if (row === undefined) {
        throw new Error(`no box named ${sandboxId} in boxlite.db`);
      }
      mustSucceed({
        label: 'killing the box processes',
        result: await run(
          [
            `MAIN="$(systemctl show -p MainPID --value ${BOXLITE_UNIT})"`,
            `DIR="$MSB_HOME/boxes/"${shellQuote(row.id)}`,
            'PIDS=""',
            'for fd in /proc/[0-9]*/fd; do',
            '  pid="${fd#/proc/}"; pid="${pid%/fd}"',
            '  [ "$pid" = "$MAIN" ] || [ "$pid" = "$$" ] && continue',
            '  if ls -l "$fd" 2>/dev/null | grep -qF -- "$DIR/"; then PIDS="$PIDS $pid"; fi',
            'done',
            '[ -n "$PIDS" ] || { echo "no process holds files under $DIR" >&2; exit 1; }',
            'kill -KILL $PIDS',
          ].join('\n'),
        ),
      });
    },
    // Spike G7b: only an offline VACUUM erases them, so the unit (and with it every box) stops meanwhile.
    purgeSecretResidue: async () => {
      mustSucceed({
        label: 'boxlite:purge',
        result: await run(
          [
            `systemctl stop ${BOXLITE_UNIT} || exit 1`,
            `runuser -u ${BOXLITE_USER} -- env HOME=${BOXLITE_SERVICE_HOME} COREPACK_ENABLE_DOWNLOAD_PROMPT=0 sh -c ` +
              `'umask 077; cd ${BOXLITE_CHECKOUT} && corepack pnpm --filter msb-gateway boxlite:purge "$1"' sh "$MSB_HOME"`,
            'rc=$?',
            `systemctl start ${BOXLITE_UNIT} || exit 1`,
            'exit $rc',
          ].join('\n'),
          PURGE_TIMEOUT_MS,
        ),
      });
    },
  };
}

export function createHostInspector({ backend, run }: { backend: E2eBackend; run: HostScriptRunner }): HostInspector {
  return backend === 'boxlite' ? boxliteInspector(run) : microsandboxInspector(run);
}
