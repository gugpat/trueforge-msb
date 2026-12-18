import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { shellQuote } from './hostInspector';
import {
  createProvider,
  e2eEnvironment,
  E2eResources,
  ensureBuildReady,
  eventually,
  execOk,
  GatewayAdmin,
  hostInspector,
  hostRun,
  installMcpClient,
  memoryLogger,
  newSentinel,
  pingDispatcher,
  pingEventually,
  reaperDeadline,
  requireE2eConfig,
  sleep,
} from './support';

async function lookupAddress(hostname: string): Promise<string | undefined> {
  try {
    return (await lookup(hostname)).address;
  } catch {
    return undefined;
  }
}

const config = requireE2eConfig();
const host = hostInspector(config);
const { logger, lines } = memoryLogger();
const admin = new GatewayAdmin(config);
const resources = new E2eResources();
const provider = createProvider({ config, logger, idleTimeoutMinutes: 10, maxDurationMinutes: 30 });
// Removed by the reaper after one minute (AK 5).
const shortLivedProvider = createProvider({ config, logger, idleTimeoutMinutes: 0, maxDurationMinutes: 1 });
const dispatcher = pingDispatcher(logger);

// Fake token: sending it to api.github.com (answer 401) is intended.
const sentinel = newSentinel();
const shortLivedValue = newSentinel();
const suffix = randomBytes(4).toString('hex');
const githubSecretName = `e2e-gh-${suffix}`;
const shortLivedSecretName = `e2e-ak5-${suffix}`;
const ALLOWED_HOST = 'api.github.com';

const secretStore = `/${host.secretStoreDir}`;

// Host clock; the suite runs on the msb host or close to its time. The margin covers skew.
const journalSince = Math.floor(Date.now() / 1000) - 60;

let githubSecretId = '';
let shortLivedSecretId = '';
let shortLivedSandbox = '';
let shortLivedCreatedAt = 0;
let shortLivedListedBefore = false;
let shortLivedBindingBefore: number | null = null;
let allowListSandbox = '';
let blockAllSandbox = '';

/** Exit code of `grep -rlF` for `value` under `dir` (relative to MSB_HOME): 0 found, 1 not found, 2 error. */
async function grepHost(params: {
  dir: string;
  value: string;
  excludeDir?: string;
}): Promise<{ code: number | null; files: string }> {
  const exclude = params.excludeDir === undefined ? '' : ` --exclude-dir=${shellQuote(params.excludeDir)}`;
  const result = await hostRun(
    config,
    `grep -rlF -D skip${exclude} -- ${shellQuote(params.value)} "$MSB_HOME"${shellQuote(params.dir)}`,
  );
  return { code: result.code, files: result.stdout.trim() };
}

beforeAll(async () => {
  await ensureBuildReady(provider);
  githubSecretId = await resources.createSecret(provider, {
    name: githubSecretName,
    value: sentinel,
    hosts: [ALLOWED_HOST],
  });
  shortLivedSecretId = await resources.createSecret(provider, {
    name: shortLivedSecretName,
    value: shortLivedValue,
    hosts: [ALLOWED_HOST],
  });
  // Created first so its one-minute lifetime runs while the other tests do.
  shortLivedCreatedAt = Date.now();
  shortLivedSandbox = await resources.createSandbox(
    shortLivedProvider,
    e2eEnvironment({
      networking: { domain_allow_list: ALLOWED_HOST },
      mounted_secrets: { GH_TOKEN: shortLivedSecretName },
    }),
  );
  shortLivedListedBefore = (await host.sandboxNames()).includes(shortLivedSandbox);
  shortLivedBindingBefore = (await grepHost({ dir: secretStore, value: shortLivedValue })).code;
}, 25 * 60_000);

afterAll(async () => {
  dispatcher.close();
  await resources.releaseAll({ provider, admin });
}, 5 * 60_000);

describe('msb-gateway sandbox isolation', () => {
  it(
    'keeps the secret out of the guest and substitutes it only toward its host (AK 3)',
    async () => {
      allowListSandbox = await resources.createSandbox(
        provider,
        e2eEnvironment({
          networking: { domain_allow_list: ALLOWED_HOST },
          mounted_secrets: { GH_TOKEN: githubSecretName },
        }),
      );

      const env = await execOk(provider, { sandboxId: allowListSandbox, command: 'env' });
      expect(env.output).toContain('GH_TOKEN=');
      expect(env.output).not.toContain(sentinel);

      // A response from GitHub itself (not a proxy policy denial): status 401 plus a GitHub-only header.
      const github = await execOk(provider, {
        sandboxId: allowListSandbox,
        command:
          'curl -s -o /dev/null -D - -w "code=%{http_code}\\n" --max-time 30 ' +
          `-H "Authorization: Bearer $GH_TOKEN" https://${ALLOWED_HOST}/user`,
      });
      expect(github.output).toContain('code=401');
      expect(github.output).toMatch(/^x-github-request-id:/im);
      expect(github.output).not.toContain(sentinel);

      const blocked = await execOk(provider, {
        sandboxId: allowListSandbox,
        command: 'curl -s -o /dev/null -w "code=%{http_code}" --max-time 20 https://example.com; echo " rc=$?"',
      });
      expect(blocked.output).toMatch(/^code=(000|403) rc=\d+/);

      // While the sandbox lives, the value belongs only in the secret store; its exec.log, runtime logs
      // and guest disk must not carry it.
      expect((await grepHost({ dir: secretStore, value: sentinel })).code).toBe(0);
      expect(await grepHost({ dir: '', value: sentinel, excludeDir: host.secretStoreDir })).toEqual({
        code: 1,
        files: '',
      });
    },
    5 * 60_000,
  );

  it('publishes sandbox NATS ports on 127.0.0.1 only', async () => {
    expect(await admin.sandboxState(allowListSandbox)).toBe('running');

    const result = await hostRun(config, 'ss -Hltnp');
    expect(result.code).toBe(0);
    const listeners = result.stdout
      .split('\n')
      .map(line => line.trim().split(/\s+/)[3] ?? '')
      .filter(address => address.length > 0)
      .map(address => {
        const separator = address.lastIndexOf(':');
        return { host: address.slice(0, separator), port: Number(address.slice(separator + 1)) };
      });
    const sandboxPorts = listeners.filter(({ port }) => port === 4444 || (port >= 40000 && port <= 40999));

    expect(sandboxPorts.length).toBeGreaterThan(0);
    expect(sandboxPorts.filter(({ host }) => host !== '127.0.0.1')).toEqual([]);
  });

  it(
    'blocks all egress and DNS with network_block_all while Code Mode keeps working (AK 4)',
    async () => {
      blockAllSandbox = await resources.createSandbox(
        provider,
        e2eEnvironment({ networking: { network_block_all: true } }),
      );

      // The same probes against the allowed host succeed in the allow-list sandbox (same image), so a failure
      // below means blocked, not a missing tool or a broken resolver. getent exits 2 when a name does not resolve.
      const probes = `command -v getent >/dev/null || echo "getent missing"
getent hosts ${ALLOWED_HOST} >/dev/null; echo "dns_allowed=$?"
getent hosts example.com >/dev/null; echo "dns_other=$?"
curl -s -o /dev/null -w "code=%{http_code}" --max-time 20 https://${ALLOWED_HOST}/; echo " rc=$?"
curl -s -o /dev/null -w "code=%{http_code}" --max-time 20 https://example.com; echo " rc=$?"`;

      const control = await execOk(provider, { sandboxId: allowListSandbox, command: probes });
      expect(control.output.split('\n').slice(0, 2)).toEqual(['dns_allowed=0', 'dns_other=2']);
      // First curl line is the allowed host: a real HTTP status from GitHub, not 000.
      expect(control.output.match(/^code=\d{3} rc=\d+$/gm)?.[0]).toMatch(/^code=[1-5]\d\d rc=0$/);

      const blocked = await execOk(provider, { sandboxId: blockAllSandbox, command: probes });
      expect(blocked.output).not.toContain('getent missing');
      // BoxLite resolves names allowed on the host-wide DNS filter even here (spike G5, accepted residual risk).
      expect(blocked.output).toMatch(host.blockAllDns === 'blocked' ? /^dns_allowed=2$/m : /^dns_allowed=0$/m);
      expect(blocked.output).toMatch(/^dns_other=2$/m);
      expect(blocked.output.match(/^code=000 rc=[1-9]\d*$/gm)).toHaveLength(2);
      if (host.backend === 'boxlite') {
        // By IP, so a refused DNS name cannot pass this for the wrong reason (spike G5 A: host services stay closed).
        const gatewayUrl = new URL(config.gatewayUrl);
        const port = gatewayUrl.port === '' ? '443' : gatewayUrl.port;
        const targets = [`127.0.0.1:${port}`];
        const hostAddress =
          isIP(gatewayUrl.hostname) === 0 ? await lookupAddress(gatewayUrl.hostname) : gatewayUrl.hostname;
        if (hostAddress === undefined) {
          console.warn(`skipping the host-address loopback probe: ${gatewayUrl.hostname} does not resolve here`);
        } else {
          targets.push(`${hostAddress.includes(':') ? `[${hostAddress}]` : hostAddress}:${port}`);
        }
        for (const target of targets) {
          const loopback = await execOk(provider, {
            sandboxId: blockAllSandbox,
            command: `curl -sk -o /dev/null -w "code=%{http_code}" --max-time 20 ${shellQuote(`https://${target}/healthz`)}; echo " rc=$?"`,
          });
          expect(loopback.output).toMatch(/^code=000 rc=[1-9]\d*$/m);
        }
      }

      const transport = resources.transport(provider);
      const clientPath = await installMcpClient({ provider, transport, sandboxId: blockAllSandbox });
      const ping = await pingEventually({
        provider,
        transport,
        dispatcher,
        sandboxId: blockAllSandbox,
        clientPath,
        timeoutMs: 90_000,
      });
      expect(ping).toContain('"pong": true');
    },
    5 * 60_000,
  );

  it(
    'removes a sandbox after max_duration_minutes, VM and secret binding included (AK 5)',
    async () => {
      expect(shortLivedListedBefore).toBe(true);
      expect(shortLivedBindingBefore).toBe(0);

      // One minute, then the reaper needs up to two ticks.
      await sleep(Math.max(0, reaperDeadline({ since: shortLivedCreatedAt, limitMinutes: 1, ticks: 2 }) - Date.now()));
      const state = await eventually({
        probe: () => admin.sandboxState(shortLivedSandbox),
        until: value => value === undefined,
        // Slack for one request round and a tick that runs long, not for another reaper interval.
        timeoutMs: 15_000,
        intervalMs: 3_000,
      });

      expect(state).toBeUndefined();
      expect(await host.sandboxNames()).not.toContain(shortLivedSandbox);
      // BoxLite keeps a removed binding's value in boxlite.db until the offline purge (spike G7b).
      await host.purgeSecretResidue();
      await admin.waitHealthy();
      expect(await grepHost({ dir: secretStore, value: shortLivedValue })).toEqual({ code: 1, files: '' });
    },
    // The BoxLite purge stops and restarts the gateway.
    15 * 60_000,
  );

  it(
    'never writes the secret value to the provider log, the gateway journal or the microsandbox home (AK 6)',
    async () => {
      // Mounted secrets live in the backend's secret store while their sandbox exists, so remove those first.
      await resources.releaseSandbox(admin, allowListSandbox);
      await resources.releaseSandbox(admin, blockAllSandbox);
      await resources.releaseSecret(provider, githubSecretId);
      await resources.releaseSecret(provider, shortLivedSecretId);
      await host.purgeSecretResidue();
      await admin.waitHealthy();

      expect(lines.some(line => line.includes(allowListSandbox))).toBe(true);
      expect(lines.filter(line => line.includes(sentinel))).toEqual([]);

      const journal = await hostRun(
        config,
        [
          `J="$(journalctl -u ${host.journalUnit} --since @${String(journalSince)} --no-pager -o cat)"`,
          `printf 'secret_requests=%s\\n' "$(printf '%s\\n' "$J" | grep -cF '"route":"/v1/secrets')"`,
          `printf 'hits=%s\\n' "$(printf '%s\\n' "$J" | grep -cF -- ${shellQuote(sentinel)})"`,
        ].join('\n'),
      );
      expect(journal.code).toBe(0);
      expect(journal.stdout).toMatch(/^secret_requests=[1-9]\d*$/m);
      expect(journal.stdout).toMatch(/^hits=0$/m);

      expect(await grepHost({ dir: '', value: sentinel })).toEqual({ code: 1, files: '' });
    },
    15 * 60_000,
  );
});
