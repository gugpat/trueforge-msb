import { EventType } from '@truefoundry/trueforge-core/core/events/schema';
import type { ILLM, LLMCreateParamsStreaming } from '@truefoundry/trueforge-core/core/llm/ILLM';
import {
  getEmptyUsage,
  type ExtendedChatCompletionChunk,
  type RawAssistantMessageWithUsage,
} from '@truefoundry/trueforge-core/core/llm/LLMTypes';
import { AgentThread } from '@truefoundry/trueforge-core/core/runtime/AgentThread';
import { InternalEventType } from '@truefoundry/trueforge-core/core/runtime/AgentThread.types';
import { AgentThreadOrchestrator } from '@truefoundry/trueforge-core/core/runtime/AgentThreadOrchestrator';
import { Sandbox } from '@truefoundry/trueforge-core/core/sandbox/Sandbox';
import type { ISkillMounter } from '@truefoundry/trueforge-core/core/sandbox/skills/ISkillMounter';
import { NOOP_AGENT_TRACING } from '@truefoundry/trueforge-core/core/tracing/NoopAgentTracing';
import { createHash, randomBytes } from 'node:crypto';
import { shellQuote } from './hostInspector';
import {
  createProvider,
  e2eEnvironment,
  E2eResources,
  ensureBuildReady,
  execOk,
  GatewayAdmin,
  hostInspector,
  hostRun,
  memoryLogger,
  newSentinel,
  requireE2eConfig,
} from './support';

// BoxLite-only acceptance tests (AK 1, 3 with an echo server, 7); the msb run skips this file.
const config = requireE2eConfig();
const host = hostInspector(config);
const boxlite = host.backend === 'boxlite';
const { logger } = memoryLogger();
const admin = new GatewayAdmin(config);
const resources = new E2eResources();
const provider = createProvider({ config, logger, idleTimeoutMinutes: 10, maxDurationMinutes: 30 });

// The echo server answers with the request it received (spike G6 recipe); nothing is provisioned from here.
const echoHost = process.env['MSB_E2E_ECHO_HOST'] ?? '';
const echoUrl = process.env['MSB_E2E_ECHO_URL'] ?? '';
const echoConfigured = echoHost !== '' && echoUrl !== '';
if (boxlite && !echoConfigured) {
  console.warn('AK 3 echo test skipped: MSB_E2E_ECHO_HOST and MSB_E2E_ECHO_URL are not set');
}

const SKILL = Buffer.from('---\nname: demo\ndescription: E2E skill\n---\n\n# Demo\n');
const UPLOAD = Buffer.from('agent run input\n');
const OUTPUT_PATH = '/tmp/e2e-agent-output.txt';
const SENTINEL_PATTERN = 'E2ESENTINEL-[0-9a-f]*';
const PLACEHOLDER_PREFIX = '<BOXLITE_SECRET:';

/** Installs one skill the way a real mounter does: uploads first, then the init command. */
const demoSkill: ISkillMounter = {
  instruction: () => undefined,
  getSandboxInit: ({ skillsDir }) => ({
    command: `test -f ${shellQuote(`${skillsDir}/demo/SKILL.md`)}`,
    timeoutSeconds: 60,
    uploads: [{ remotePath: `${skillsDir}/demo/SKILL.md`, content: SKILL }],
  }),
};

async function* toolCallStream(params: {
  name: string;
  args: string;
}): AsyncGenerator<ExtendedChatCompletionChunk, RawAssistantMessageWithUsage, unknown> {
  const call = { id: 'call-exec', type: 'function' as const, function: { name: params.name, arguments: params.args } };
  yield {
    id: 'chunk-exec',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'e2e-scripted',
    choices: [
      { index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' },
    ],
  };
  return {
    output: { role: 'assistant', content: null, tool_calls: [call] },
    usage: getEmptyUsage(),
    finish_reason: 'tool_calls',
  };
}

async function* textStream(
  text: string,
): AsyncGenerator<ExtendedChatCompletionChunk, RawAssistantMessageWithUsage, unknown> {
  yield {
    id: 'chunk-text',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'e2e-scripted',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  };
  return { output: { role: 'assistant', content: text }, usage: getEmptyUsage(), finish_reason: 'stop' };
}

/** The sandbox exec tool as the thread offers it to the model. */
function sandboxExecTool(body: LLMCreateParamsStreaming): string {
  const tool = (body.tools ?? []).find(
    candidate => candidate.type === 'function' && candidate.function.description?.startsWith('mcp server: sandbox'),
  );
  if (tool?.type !== 'function') {
    throw new Error('the thread offered no sandbox exec tool');
  }
  return tool.function.name;
}

/** A deterministic model: one exec call with `command`, then a final text. */
function scriptedModel(command: string): { client: ILLM; requests: LLMCreateParamsStreaming[] } {
  const requests: LLMCreateParamsStreaming[] = [];
  const client: ILLM = {
    create: body => {
      requests.push(body);
      return requests.length === 1
        ? toolCallStream({ name: sandboxExecTool(body), args: JSON.stringify({ intent: 'E2E', command }) })
        : textStream('done');
    },
    createNonStream: () => Promise.reject(new Error('the E2E model only streams')),
  };
  return { client, requests };
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Prints how often the echoed request carries the sentinel, its sha256 and the placeholder; never the value. */
function echoProbe({ header, insecure }: { header: string; insecure: boolean }): string {
  return [
    `BODY="$(curl -s${insecure ? 'k' : ''} --max-time 30 -H "Authorization: Bearer $${header}" -H "X-Api-Key: $${header}" ${shellQuote(echoUrl)})"`,
    'echo "rc=$?"',
    `printf '%s' "$BODY" | grep -o '${SENTINEL_PATTERN}' | sort -u | while read -r value; do printf 'sentinel=%s\\n' "$(printf '%s' "$value" | sha256sum | cut -d' ' -f1)"; done`,
    `printf 'placeholders=%s\\n' "$(printf '%s' "$BODY" | grep -cF ${shellQuote(PLACEHOLDER_PREFIX)})"`,
  ].join('\n');
}

const suite = boxlite ? describe : describe.skip;

suite('msb-gateway with backend=boxlite', () => {
  beforeAll(async () => {
    await ensureBuildReady(provider);
  }, 25 * 60_000);

  afterAll(async () => {
    await resources.releaseAll({ provider, admin });
  }, 5 * 60_000);

  it(
    'runs an agent turn with a deterministic model: exec, skill, upload and download (AK 1)',
    async () => {
      const sandboxId = await resources.createSandbox(provider, e2eEnvironment());
      const sandbox = new Sandbox({
        provider,
        existingSandboxId: sandboxId,
        skillMounter: demoSkill,
        codeModeApprovalsEnabled: false,
        codeModeApprovalTimeoutMs: 60_000,
        mcpRequestTimeoutMs: 30_000,
        mcpConnectTimeoutMs: 10_000,
        tracing: NOOP_AGENT_TRACING,
        logger,
      });
      try {
        const { filePath } = await sandbox.uploadUserFile({
          fileName: 'input.txt',
          content: UPLOAD,
          mime: 'text/plain',
        });
        const skillPath = `${provider.getSkillsDir()}/demo/SKILL.md`;
        const { client, requests } = scriptedModel(
          `head -n 2 ${shellQuote(skillPath)} && tr a-z A-Z < ${shellQuote(filePath)} > ${OUTPUT_PATH}`,
        );
        const thread = new AgentThread({
          definition: {
            instruction: 'E2E',
            messages: undefined,
            responseFormat: undefined,
            iterationLimit: 5,
            toolSets: undefined,
          },
          resolveModel: () =>
            Promise.resolve({ model: { client, name: 'e2e/scripted' }, autoRouted: false, decision: null }),
          threadId: 'thread_e2e',
          title: 'boxlite agent run',
          sandbox,
          lastUsedModel: null,
          resolveLastUsedModel: null,
          tracing: NOOP_AGENT_TRACING,
          logger,
        });
        const orchestrator = new AgentThreadOrchestrator({
          agentThreads: new Map([[thread.threadId, thread]]),
          createDynamicSubAgentThread: () => Promise.reject(new Error('no sub-agents in this test')),
          tracing: NOOP_AGENT_TRACING,
          logger,
          pendingTurnEvents: [],
          mcpServers: [],
        });

        for await (const event of orchestrator.send([{ type: EventType.USER_MESSAGE, content: 'run it' }])) {
          void event;
        }
        const iterator = orchestrator.execute({ signal: new AbortController().signal });
        let step = await iterator.next();
        while (!step.done) {
          if (step.value.type === InternalEventType.TURN_STATE && step.value.transition.status === 'paused') {
            throw new Error('the turn paused (approval?) instead of running to completion');
          }
          step = await iterator.next();
        }

        expect(step.value.root_agent_error).toBeUndefined();
        expect(requests).toHaveLength(2);
        const toolMessage = (requests[1]?.messages ?? []).find(message => message.role === 'tool');
        expect(JSON.stringify(toolMessage?.content)).toContain('name: demo');
        expect(JSON.stringify(toolMessage?.content)).toContain('exitCode');
        const downloaded = await provider.downloadFile({ sandboxId, path: OUTPUT_PATH });
        expect(downloaded.toString()).toBe(UPLOAD.toString().toUpperCase());
      } finally {
        await sandbox.close();
      }
    },
    10 * 60_000,
  );

  (echoConfigured ? it : it.skip)(
    'substitutes the secret only in the Authorization header toward its host, per the echo server (AK 3)',
    async () => {
      const suffix = randomBytes(4).toString('hex');
      const value = newSentinel();
      const foreignValue = newSentinel();
      const echoSecret = `e2e-echo-${suffix}`;
      const foreignSecret = `e2e-foreign-${suffix}`;
      await resources.createSecret(provider, { name: echoSecret, value, hosts: [echoHost] });
      await resources.createSecret(provider, { name: foreignSecret, value: foreignValue, hosts: ['api.github.com'] });

      const bound = await resources.createSandbox(
        provider,
        e2eEnvironment({
          networking: { domain_allow_list: echoHost },
          mounted_secrets: { ECHO_TOKEN: echoSecret },
        }),
      );
      const env = await execOk(provider, { sandboxId: bound, command: 'printf "%s" "$ECHO_TOKEN"' });
      expect(env.output.startsWith(PLACEHOLDER_PREFIX)).toBe(true);

      // Authorization carries the real value; X-Api-Key keeps the placeholder (header-only substitution, G6).
      const echoed = await execOk(provider, {
        sandboxId: bound,
        command: echoProbe({ header: 'ECHO_TOKEN', insecure: false }),
      });
      expect(echoed.output).toMatch(/^rc=0$/m);
      expect(echoed.output.match(/^sentinel=.*$/gm)).toEqual([`sentinel=${sha256(value)}`]);
      expect(echoed.output).toMatch(/^placeholders=[1-9]\d*$/m);
      expect(echoed.output).not.toContain(value);

      const blocked = await execOk(provider, {
        sandboxId: bound,
        command: 'curl -s -o /dev/null -w "code=%{http_code}" --max-time 20 https://example.com; echo " rc=$?"',
      });
      expect(blocked.output).toMatch(/^code=(000|403) rc=\d+/);

      // A secret bound to another host is not substituted toward the echo host. Without MITM the guest does not
      // trust the echo server's own certificate (G6), so only this probe skips verification.
      const foreign = await resources.createSandbox(
        provider,
        e2eEnvironment({
          networking: { domain_allow_list: `${echoHost},api.github.com` },
          mounted_secrets: { OTHER_TOKEN: foreignSecret },
        }),
      );
      const notSubstituted = await execOk(provider, {
        sandboxId: foreign,
        command: echoProbe({ header: 'OTHER_TOKEN', insecure: true }),
      });
      expect(notSubstituted.output).toMatch(/^rc=0$/m);
      expect(notSubstituted.output).not.toMatch(/^sentinel=/m);
      expect(notSubstituted.output).toMatch(/^placeholders=[1-9]\d*$/m);
    },
    10 * 60_000,
  );

  it(
    'runs the gateway as non-root and every box process jailed: non-root, NoNewPrivs, own user namespace (AK 7)',
    async () => {
      const sandboxId = await resources.createSandbox(provider, e2eEnvironment());
      expect(await admin.sandboxState(sandboxId)).toBe('running');

      // Box processes are descendants of the gateway (boxes are not detached).
      const result = await hostRun(
        config,
        [
          `MAIN="$(systemctl show -p MainPID --value ${host.journalUnit})"`,
          `echo "user=$(systemctl show -p User --value ${host.journalUnit})"`,
          `echo "gateway_uid=$(awk '/^Uid:/{print $2}' "/proc/$MAIN/status")"`,
          'GW_NS="$(readlink "/proc/$MAIN/ns/user")"',
          'desc() { for c in $(cat /proc/"$1"/task/*/children 2>/dev/null); do echo "$c"; desc "$c"; done; }',
          'for p in $(desc "$MAIN"); do',
          // A process that exits mid-scan is skipped rather than counted.
          '  status="$(cat "/proc/$p/status" 2>/dev/null)"; userns="$(readlink "/proc/$p/ns/user" 2>/dev/null)"',
          '  [ -n "$status" ] && [ -n "$userns" ] || continue',
          `  uid="$(printf '%s\\n' "$status" | awk '/^Uid:/{print $2}')"; nnp="$(printf '%s\\n' "$status" | awk '/^NoNewPrivs:/{print $2}')"`,
          '  ns=own; [ "$userns" = "$GW_NS" ] && ns=same',
          '  echo "proc uid=$uid nnp=$nnp userns=$ns"',
          'done',
        ].join('\n'),
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^user=boxlite-gateway$/m);
      expect(result.stdout).toMatch(/^gateway_uid=[1-9]\d*$/m);
      const processes = result.stdout.split('\n').filter(line => line.startsWith('proc '));
      expect(processes.length).toBeGreaterThan(0);
      expect(processes.filter(line => !/ uid=[1-9]\d* /.test(line))).toEqual([]);
      expect(processes.filter(line => !line.includes(' nnp=1 '))).toEqual([]);
      // Spike G4: the inner bwrap has its own user namespace; seccomp is off in v0.16.4 and not asserted.
      expect(processes.some(line => line.endsWith(' userns=own'))).toBe(true);
    },
    5 * 60_000,
  );
});
