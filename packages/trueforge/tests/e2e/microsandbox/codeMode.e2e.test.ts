import {
  createProvider,
  e2eEnvironment,
  E2eResources,
  ensureBuildReady,
  GatewayAdmin,
  hostInspector,
  installMcpClient,
  memoryLogger,
  pingDispatcher,
  pingEventually,
  pingThroughGuest,
  requireE2eConfig,
  sleep,
  wsHandshakeStatus,
} from './support';

const config = requireE2eConfig();
const host = hostInspector(config);
const { logger, lines } = memoryLogger();
const admin = new GatewayAdmin(config);
const resources = new E2eResources();
// No idle stop: an open NATS WebSocket keeps the sandbox busy anyway, and stops here are explicit.
const provider = createProvider({ config, logger, idleTimeoutMinutes: 0, maxDurationMinutes: 30 });
const dispatcher = pingDispatcher(logger);

const SESSION_INVALIDATED = 'session invalidated';

let sandboxA = '';
let sandboxB = '';
let clientPath = '';

/** Stops the VM outside the gateway, as an operator or a crash would; the gateway notices on its next reaper tick. */
async function stopOutOfBand(sandboxId: string): Promise<void> {
  await host.stopOutOfBand(sandboxId);
}

function tamper(url: string): string {
  const parsed = new URL(url);
  const token = parsed.searchParams.get('token') ?? '';
  const last = token.slice(-1) === 'A' ? 'B' : 'A';
  parsed.searchParams.set('token', `${token.slice(0, -1)}${last}`);
  return parsed.toString();
}

function invalidations(): number {
  return lines.filter(line => line.includes(SESSION_INVALIDATED)).length;
}

beforeAll(async () => {
  await ensureBuildReady(provider);
  sandboxA = await resources.createSandbox(provider, e2eEnvironment());
  sandboxB = await resources.createSandbox(provider, e2eEnvironment());
  clientPath = await installMcpClient({ provider, transport: provider.createCodeModeTransport(), sandboxId: sandboxA });
}, 25 * 60_000);

afterAll(async () => {
  dispatcher.close();
  await resources.releaseAll({ provider, admin });
}, 5 * 60_000);

describe('Code Mode over the msb-gateway NATS WebSocket', () => {
  const transport = resources.transport(provider);

  it(
    'connects and round-trips a ping from the guest',
    async () => {
      const output = await pingEventually({
        provider,
        transport,
        dispatcher,
        sandboxId: sandboxA,
        clientPath,
        timeoutMs: 90_000,
      });

      expect(output).toContain('"pong": true');
    },
    3 * 60_000,
  );

  it('rejects the same URL with a tampered token', async () => {
    const { url } = await admin.issueNatsUrl(sandboxA);

    expect(await wsHandshakeStatus(url)).toBe(101);
    expect(await wsHandshakeStatus(tamper(url))).toBe(401);
  });

  it("rejects another sandbox's token", async () => {
    const { url } = await admin.issueNatsUrl(sandboxB);
    const foreign = url.replace(
      `/v1/sandboxes/${encodeURIComponent(sandboxB)}/nats`,
      `/v1/sandboxes/${encodeURIComponent(sandboxA)}/nats`,
    );

    expect(foreign).not.toBe(url);
    expect(await wsHandshakeStatus(foreign)).toBe(401);
  });

  it(
    'reconnects after the sandbox was stopped outside the gateway and resumed',
    async () => {
      await stopOutOfBand(sandboxA);

      const output = await pingEventually({
        provider,
        transport,
        dispatcher,
        sandboxId: sandboxA,
        clientPath,
        timeoutMs: 4 * 60_000,
      });

      expect(output).toContain('"pong": true');
    },
    6 * 60_000,
  );

  it(
    'rebuilds the connection with a fresh URL once the token expired (401 on reconnect)',
    async () => {
      await transport.stop();
      const fresh = resources.transport(provider);
      // The transport resolves its URL here; the admin token below is issued right after, so it expires no earlier.
      expect(
        await pingThroughGuest({ provider, transport: fresh, dispatcher, sandboxId: sandboxA, clientPath }),
      ).toContain('"pong": true');
      const { url, expiresAt } = await admin.issueNatsUrl(sandboxA);

      await sleep(Math.max(0, expiresAt - Date.now()) + 5_000);
      expect(await wsHandshakeStatus(url)).toBe(401);
      // An established connection is not cut when its token expires.
      expect(
        await pingThroughGuest({ provider, transport: fresh, dispatcher, sandboxId: sandboxA, clientPath }),
      ).toContain('"pong": true');

      const before = invalidations();
      await stopOutOfBand(sandboxA);
      // The NATS client retries its stale URL (401) until it gives up; the next start resolves a new token.
      const output = await pingEventually({
        provider,
        transport: fresh,
        dispatcher,
        sandboxId: sandboxA,
        clientPath,
        timeoutMs: 5 * 60_000,
      });

      expect(output).toContain('"pong": true');
      expect(invalidations()).toBeGreaterThan(before);
    },
    14 * 60_000,
  );
});
