/**
 * Prompt-prefix sharing: subagents and compaction summaries reuse the main conversation's cached
 * prefix, hand-offs are compact, and the savings are measured against a simulation of Anthropic
 * prompt caching in the mock server (no API key is needed, and the numbers are SIMULATED).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, describe, test } from 'node:test';
import type { AgentEvent } from '../src/agent/loop.ts';
import { SUMMARY_REQUEST_HEAD, summarize } from '../src/agent/compact.ts';
import { cachedShare, estimateCost, priceFor } from '../src/agent/pricing.ts';
import { formatBench } from '../src/cad/bench.ts';
import { Controller } from '../src/core/controller.ts';
import { AnthropicProvider, SESSION_PART_MARKER, systemBlocks } from '../src/providers/anthropic.ts';
import { ModelClient, type ModelProfile } from '../src/providers/index.ts';
import { OpenAIProvider } from '../src/providers/openai.ts';
import type { Message } from '../src/types.ts';
import { tempProject, writeFiles } from './helpers.ts';
import { PromptCacheSim, startMockServer, type MockRequest, type MockServer, type MockTurn } from './mock-server.ts';

let servers: MockServer[] = [];
let controllers: Controller[] = [];
const savedEnv = { sharing: process.env.COCO_PREFIX_SHARING, handoffs: process.env.COCO_COMPACT_HANDOFFS };

before(() => {
  // The A/B switches are read from the environment first; these tests set them through settings.
  delete process.env.COCO_PREFIX_SHARING;
  delete process.env.COCO_COMPACT_HANDOFFS;
});
after(() => {
  if (savedEnv.sharing !== undefined) process.env.COCO_PREFIX_SHARING = savedEnv.sharing;
  if (savedEnv.handoffs !== undefined) process.env.COCO_COMPACT_HANDOFFS = savedEnv.handoffs;
});
afterEach(async () => {
  for (const c of controllers) await c.shutdown();
  for (const s of servers) await s.close();
  servers = [];
  controllers = [];
});

async function collect(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

// ---------------------------------------------------------------- helpers over request bodies

type Body = Record<string, any>;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: any) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b.content) : ''))
    .join('\n');
}

function systemText(body: Body): string {
  if (typeof body.system === 'string') return body.system;
  if (Array.isArray(body.system)) return body.system.map((b: any) => b.text).join('');
  // OpenAI shape: the system prompt is the first message.
  const first = body.messages?.[0];
  return first?.role === 'system' ? textOf(first.content) : '';
}

function firstUserText(body: Body): string {
  const first = (body.messages as any[]).find((m) => m.role === 'user');
  return textOf(first?.content);
}

function lastUserText(body: Body): string {
  const users = (body.messages as any[]).filter((m) => m.role === 'user');
  return textOf(users.at(-1)?.content);
}

function isSubagent(body: Body): boolean {
  return firstUserText(body).startsWith('<subagent-instructions>') || /read-only search subagent/.test(systemText(body));
}

function isSummary(body: Body): boolean {
  return !body.tools?.length || lastUserText(body).includes(SUMMARY_REQUEST_HEAD);
}

// ---------------------------------------------------------------------------- unit pieces

describe('prompt cache simulation', () => {
  const tools = [{ name: 'Read', description: 'Read a file. '.repeat(200), input_schema: { type: 'object' } }];
  const system = [{ type: 'text', text: 'You are a test agent. '.repeat(200), cache_control: { type: 'ephemeral' } }];

  test('an identical prefix is read back; a tool_choice change keeps tools+system but not the messages', () => {
    const sim = new PromptCacheSim();
    const body = { model: 'm', tools, system, messages: [{ role: 'user', content: 'hello '.repeat(800) }], cache_control: { type: 'ephemeral' } };
    const first = sim.process(body) as any;
    assert.equal(first.cache_read_input_tokens, 0);
    assert.equal(first.cache_creation_input_tokens, first.total);
    const second = sim.process(body) as any;
    assert.equal(second.cache_read_input_tokens, second.total);
    const forced = sim.process({ ...body, tool_choice: { type: 'none' } }) as any;
    const prefix = (sim.process({ model: 'm', tools, system, messages: [{ role: 'user', content: 'x' }] }) as any).cache_read_input_tokens;
    assert.equal(forced.cache_read_input_tokens, prefix, 'only the tools + system entry survives a tool_choice change');
    assert.ok(forced.cache_read_input_tokens < second.cache_read_input_tokens);
  });

  test('more than 4 breakpoints is refused, and a short prefix is not cached', () => {
    const sim = new PromptCacheSim();
    const many = Array.from({ length: 5 }, (_, i) => ({ type: 'text', text: `s${i}`, cache_control: { type: 'ephemeral' } }));
    assert.ok('error' in sim.process({ model: 'm', system: many, messages: [{ role: 'user', content: 'x' }] }));
    const short = sim.process({ model: 'm', messages: [{ role: 'user', content: 'tiny' }], cache_control: { type: 'ephemeral' } }) as any;
    assert.equal(short.cache_creation_input_tokens, 0);
  });
});

describe('cacheable system prompt', () => {
  test('split into a stable block and a per-session block, both breakpoints', () => {
    const blocks = systemBlocks(`Stable rules.${SESSION_PART_MARKER}Working directory: /x\nDate: 2026-12-17`);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0]!.text, 'Stable rules.');
    assert.match(blocks[1]!.text, /^# Environment\nWorking directory: \/x/);
    assert.ok(blocks.every((b) => b.cache_control?.type === 'ephemeral'));
    assert.equal(blocks.map((b) => b.text).join('\n\n'), `Stable rules.${SESSION_PART_MARKER}Working directory: /x\nDate: 2026-12-17`);
  });

  test("coco's real system prompt keeps everything volatile after the stable block", async () => {
    const server = await startMockServer([{ text: 'hi' }], { models: ['claude-haiku-5-5'] });
    servers.push(server);
    const ctl = new Controller({ cwd: tempProject(), interactive: false, overrides: { provider: 'anthropic', baseUrl: server.root, apiKey: 'test-key', model: 'claude-haiku-5-5' } });
    controllers.push(ctl);
    await ctl.connect();
    await collect(ctl.submit('hi'));
    const body = server.requests[0]!.body;
    assert.equal(body.system.length, 2);
    assert.doesNotMatch(body.system[0].text, /Date:|Working directory:|Git status/);
    assert.match(body.system[1].text, /Date: \d{4}-\d\d-\d\d/);
  });
});

describe('usage accounting', () => {
  test('OpenAI-compatible servers: cached_tokens is read', async () => {
    const server = await startMockServer([{ text: 'ok', usage: { prompt: 1000, completion: 5, cached: 800 } }]);
    servers.push(server);
    const provider = new OpenAIProvider({ name: 'custom', baseUrl: server.url });
    let usage;
    for await (const ev of provider.chat({ model: 'mock-model', system: 's', messages: [{ role: 'user', content: 'x' }], tools: [] })) if (ev.type === 'usage') usage = ev.usage;
    assert.deepEqual(usage, { inputTokens: 1000, outputTokens: 5, cacheReadTokens: 800 });
  });

  test('llama.cpp: timings.cache_n counts as cached, prompt_n as new', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], timings: { prompt_n: 40, cache_n: 960, predicted_n: 3, predicted_ms: 30, predicted_per_second: 100 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const provider = new OpenAIProvider({ name: 'llamacpp', baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1` });
      let usage;
      for await (const ev of provider.chat({ model: 'm', system: 's', messages: [{ role: 'user', content: 'x' }], tools: [] })) if (ev.type === 'usage') usage = ev.usage;
      assert.deepEqual(usage, { inputTokens: 1000, outputTokens: 3, evalMs: 30, tokensPerSecond: 100, cacheReadTokens: 960 });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  test('headless --output-format json reports cache reads, writes and an estimated cost', async () => {
    const server = await startMockServer([{ toolCalls: [{ name: 'Glob', arguments: { pattern: '*.txt' } }] }, { text: 'One file.' }], { models: ['claude-haiku-5-5'] });
    servers.push(server);
    const dir = tempProject();
    writeFiles(dir, { 'a.txt': 'x' });
    const env: NodeJS.ProcessEnv = { ...process.env, COCO_CONFIG_DIR: path.join(dir, '.coco-home'), CLAUDE_CONFIG_DIR: path.join(dir, '.claude-home'), NO_COLOR: '1', OLLAMA_HOST: '127.0.0.1:1', ANTHROPIC_API_KEY: 'test-key' };
    delete env.COCO_MODEL;
    delete env.COCO_PROVIDER;
    const cli = fileURLToPath(new URL('../bin/coco.js', import.meta.url));
    const args = [cli, '-p', 'count', '--output-format', 'json', '--provider', 'anthropic', '--base-url', server.root, '--model', 'claude-haiku-5-5'];
    const stdout = await new Promise<string>((resolve) => {
      const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d));
      child.on('close', () => resolve(out));
    });
    const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
    assert.equal(result.result, 'One file.');
    const sim = server.cache.totals();
    assert.equal(result.usage.input_tokens, sim.total);
    assert.equal(result.usage.cache_read_input_tokens, sim.cache_read_input_tokens);
    assert.equal(result.usage.cache_creation_input_tokens, sim.cache_creation_input_tokens);
    assert.ok(result.usage.cache_read_input_tokens > 0, 'the second request reads the first one\'s cache');
    assert.ok(result.total_cost_usd > 0);
  });

  test('estimated cost: Haiku 5.5 list prices, cache writes 1.25x and reads 0.1x input', () => {
    assert.ok(priceFor('claude-haiku-5-5-20261001'));
    assert.equal(estimateCost('qwen3-coder', { inputTokens: 1e6, outputTokens: 0 }), undefined);
    const cost = estimateCost('claude-haiku-5-5', { inputTokens: 3_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 })!;
    assert.ok(Math.abs(cost - (0.1 + 0.01 + 0.125 + 0.5)) < 1e-9, String(cost));
  });

  test('opencad bench shows input, cache read, cache write, output and cost per task and in total', () => {
    const table = formatBench(
      [
        { id: 'plate', passed: true, checks: [], seconds: 10, turns: 3, inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 8000, cacheWriteTokens: 1500, model: 'claude-haiku-5-5', costUsd: 0.0005 },
        { id: 'spacer', passed: false, checks: [], error: 'no part was built', seconds: 5, turns: 1, inputTokens: 2000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 2000, costUsd: 0.0003 },
      ],
      'claude-haiku-5-5 · prefix sharing on',
    );
    assert.match(table, /\| Input tok \| Cache read \| Cache write \| Output tok \| Est\. cost \|/);
    assert.match(table, /\| plate \| (\w+)? ?\| pass \| 3 \| 10000 \| 8000 \(80%\) \| 1500 \| 500 \| ~\$0\.0005 \|/);
    assert.match(table, /\| \*\*total\*\* \| \| 1\/2 \| \| 12000 \| 8000 \(67%\) \| 3500 \| 600 \| ~\$0\.0008 \|/);
    assert.match(table, /estimate/);
  });
});

// --------------------------------------------------------------------- subagents share the prefix

describe('subagents share the parent prefix', () => {
  test('same tools and system as the parent, the brief and task in the first message, limits enforced per call', async () => {
    const server = await startMockServer((req: MockRequest) => {
      const body = req.body;
      const toolResults = (body.messages as any[]).filter((m) => m.role === 'tool');
      if (isSubagent(body)) {
        if (toolResults.length === 0) return { toolCalls: [{ name: 'Write', arguments: { file_path: 'pwned.txt', content: 'x' } }] };
        if (toolResults.length === 1) return { toolCalls: [{ name: 'Grep', arguments: { pattern: 'needle' } }] };
        return { text: 'STATUS: done\nRESULT: needle is in hay.txt\nFINDINGS:\n- needle (hay.txt:1)\nCHANGED: none\nOPEN: none' };
      }
      return toolResults.length === 0
        ? { toolCalls: [{ name: 'Agent', arguments: { description: 'find needle', prompt: 'Find the needle.', subagent_type: 'explore' } }] }
        : { text: 'It is in hay.txt.' };
    });
    servers.push(server);
    const dir = tempProject();
    writeFiles(dir, { 'hay.txt': 'needle here\n' });
    const ctl = new Controller({ cwd: dir, interactive: false, overrides: { baseUrl: server.url, model: 'mock-model' } });
    controllers.push(ctl);
    await ctl.connect();
    const events = await collect(ctl.submit('where is the needle?'));

    const parent = server.requests[0]!.body;
    const subs = server.requests.filter((r) => isSubagent(r.body));
    assert.equal(subs.length, 3);
    for (const sub of subs) {
      assert.deepEqual(sub.body.tools, parent.tools, 'the exact same tool definitions');
      assert.deepEqual(sub.body.messages[0], parent.messages[0], 'the exact same system prompt');
    }
    const brief = firstUserText(subs[0]!.body);
    assert.match(brief, /read-only search subagent/);
    assert.match(brief, /You may use only these tools: Read, Bash, Glob, Grep, WebFetch, WebSearch\./);
    assert.match(brief, /STATUS: done \| partial \| blocked/);
    assert.match(brief, /# Task\nFind the needle\.$/);
    // Write is in the definitions it is sent, but not allowed for an explore agent.
    const refused = (subs[1]!.body.messages as any[]).find((m) => m.role === 'tool');
    assert.match(String(refused.content), /The tool Write is not available to this agent\. Use only: .*Grep/);
    assert.equal((await import('node:fs')).existsSync(`${dir}/pwned.txt`), false);
    const agentResult = events.find((e) => e.type === 'tool_end' && e.call.name === 'Agent') as Extract<AgentEvent, { type: 'tool_end' }>;
    assert.match(agentResult.result.content, /^STATUS: done/);
  });

  test('a subagent on another model keeps its own prompt and tools', async () => {
    const server = await startMockServer((req: MockRequest) => {
      const body = req.body;
      if (/You only read\./.test(systemText(body))) return { text: 'done' };
      return (body.messages as any[]).some((m) => m.role === 'tool') ? { text: 'ok' } : { toolCalls: [{ name: 'Agent', arguments: { description: 'x', prompt: 'Look.', subagent_type: 'reader' } }] };
    }, { models: ['mock-model', 'other-model'] });
    servers.push(server);
    const dir = tempProject();
    writeFiles(dir, { '.coco/agents/reader.md': '---\nname: reader\ndescription: Reads\ntools: Read, Glob\nmodel: other-model\n---\nYou only read.' });
    const ctl = new Controller({ cwd: dir, interactive: false, overrides: { baseUrl: server.url, model: 'mock-model' } });
    controllers.push(ctl);
    await ctl.connect();
    await collect(ctl.submit('go'));
    const sub = server.requests.find((r) => r.body.model === 'other-model')!;
    assert.match(systemText(sub.body), /^You only read\./);
    assert.deepEqual((sub.body.tools as any[]).map((t) => t.function.name).sort(), ['Glob', 'Read']);
    assert.match(systemText(sub.body), /STATUS: done \| partial \| blocked/, 'the compact report format applies here too');
  });
});

// ------------------------------------------------------------------- compaction shares the prefix

describe('compaction summaries share the prefix', () => {
  function anthropicClient(server: MockServer, window = 100_000): ModelClient {
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: server.root, apiKey: 'test-key' });
    const profile: ModelProfile = { contextWindow: window, maxOutputTokens: 8000, toolMode: 'native', vision: false, notes: [] };
    return new ModelClient(provider, 'claude-haiku-5-5', profile, {});
  }
  const system = `${'You are a coding agent. Follow the rules. '.repeat(120)}${SESSION_PART_MARKER}Working directory: /p`;
  const tools = [{ name: 'Read', description: 'Read a file from disk. '.repeat(60), parameters: { type: 'object', properties: { file_path: { type: 'string' } } } }];
  const conversation: Message[] = [
    { role: 'user', content: 'Rename parse() to parseConfig() in src/config.ts and fix the callers.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_1', name: 'Read', arguments: { file_path: 'src/config.ts' } }] },
    { role: 'tool', toolCallId: 'toolu_1', name: 'Read', content: 'export function parse(text: string) {\n  return JSON.parse(text);\n}\n'.repeat(80) },
    { role: 'assistant', content: 'Renamed it; the only caller is src/main.ts:12.' },
  ];

  test('the summary request is the conversation plus one message, and reads its cache', async () => {
    const server = await startMockServer((req: MockRequest) => ({ text: isSummary(req.body) ? 'GOAL: "Rename parse() to parseConfig()"\nSTATE: done' : 'ok' }), { models: ['claude-haiku-5-5'] });
    servers.push(server);
    const client = anthropicClient(server);
    // The conversation's own last request, which writes the cache.
    for await (const _ of client.chat({ system, tools, messages: conversation.slice(0, 3) })) void _;
    const res = await summarize(client, conversation, { shared: { system, tools, contextTokens: 5000 } });
    assert.equal(res.method, 'shared');
    assert.match(res.summary, /^GOAL:/);
    const req = server.requests.at(-1)!.body;
    assert.deepEqual(req.tools.map((t: any) => t.name), ['Read']);
    assert.equal(req.tool_choice, undefined, 'tool_choice would invalidate the messages cache, so it is not sent on the first try');
    assert.match(lastUserText(req), /GOAL: <user's request, quoting their key wording>/);
    assert.ok(res.usage[0]!.cacheReadTokens! > 0.8 * res.usage[0]!.inputTokens, JSON.stringify(res.usage));
  });

  test('forcing tool_choice none would lose the messages cache (why it is only a retry)', async () => {
    const reads: Record<string, number> = {};
    for (const force of [false, true]) {
      const server = await startMockServer(() => ({ text: 'GOAL: x' }), { models: ['claude-haiku-5-5'] });
      servers.push(server);
      const client = anthropicClient(server);
      for await (const _ of client.chat({ system, tools, messages: conversation.slice(0, 3) })) void _;
      const res = await summarize(client, conversation, { shared: { system, tools, contextTokens: 5000 }, forceToolChoiceNone: force });
      reads[String(force)] = res.usage[0]!.cacheReadTokens!;
    }
    // With tool_choice none only the tools + system entry is read; the conversation is written again.
    assert.ok(reads.false! > reads.true! * 1.5, JSON.stringify(reads));
  });

  test('a stray tool call is retried with tool_choice none; a conversation that does not fit uses the transcript', async () => {
    const server = await startMockServer(
      (req: MockRequest) => {
        if (!req.body.tools?.length) return { text: 'GOAL: from transcript' };
        return req.body.tool_choice?.type === 'none' ? { text: 'GOAL: on retry' } : { toolCalls: [{ name: 'Read', arguments: { file_path: 'x' } }] };
      },
      { models: ['claude-haiku-5-5'] },
    );
    servers.push(server);
    const client = anthropicClient(server);
    const retried = await summarize(client, conversation, { shared: { system, tools, contextTokens: 5000 } });
    assert.equal(retried.summary, 'GOAL: on retry');
    assert.equal(retried.usage.length, 2);
    const tooBig = await summarize(anthropicClient(server, 20_000), conversation, { shared: { system, tools, contextTokens: 17_000 } });
    assert.equal(tooBig.method, 'transcript');
    assert.equal(tooBig.summary, 'GOAL: from transcript');
  });
});

// ----------------------------------------------------------------------------- the measurement

interface Measured {
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost: number;
  share: number;
}

/**
 * A scripted session against the Anthropic mock with simulated prompt caching: the main agent
 * delegates a search to an explore subagent (3 requests), reads files over two user turns, the
 * conversation is compacted, and the work continues.
 */
async function scriptedSession(sharing: boolean): Promise<{ measured: Measured; server: MockServer }> {
  const main: MockTurn[] = [
    { text: 'Delegating the search.', toolCalls: [{ name: 'Agent', arguments: { description: 'find needle', prompt: 'Find where needle() is defined and every caller. Report path:line.', subagent_type: 'explore' } }] },
    { toolCalls: [{ name: 'Read', arguments: { file_path: 'src/needle.ts' } }] },
    { text: 'needle() is defined in src/needle.ts:1 and called from src/app.ts:3.' },
    { toolCalls: [{ name: 'Read', arguments: { file_path: 'src/app.ts' } }] },
    { text: 'src/app.ts calls needle() once, at line 3.' },
    { text: 'Continuing from the summary: next I will rename needle() to findNeedle().' },
  ];
  const sub: MockTurn[] = [
    { toolCalls: [{ name: 'Grep', arguments: { pattern: 'needle', output_mode: 'content' } }] },
    { toolCalls: [{ name: 'Read', arguments: { file_path: 'src/needle.ts' } }] },
    { text: 'STATUS: done\nRESULT: needle() is defined at src/needle.ts:1\nFINDINGS:\n- definition (src/needle.ts:1)\n- caller (src/app.ts:3)\nCHANGED: none\nOPEN: none' },
  ];
  const summary =
    'GOAL: "Find where needle() is defined", then "check src/app.ts"\nFILES:\n- src/needle.ts: read; defines needle() at line 1\n- src/app.ts: read; calls needle() at line 3\nSTATE: both files inspected\nNEXT:\n1. rename needle() to findNeedle()';
  const server = await startMockServer(
    (req: MockRequest) => {
      if (isSummary(req.body)) return { text: summary };
      if (isSubagent(req.body)) return sub.shift() ?? { text: 'STATUS: done' };
      return main.shift() ?? { text: 'done' };
    },
    { models: ['claude-haiku-5-5'] },
  );
  servers.push(server);
  const dir = tempProject();
  const body = Array.from({ length: 60 }, (_, i) => `  // step ${i}: keep scanning the haystack for the needle and log progress`).join('\n');
  writeFiles(dir, {
    'src/needle.ts': `export function needle(hay: string[]): number {\n${body}\n  return hay.indexOf('needle');\n}\n`,
    'src/app.ts': `import { needle } from './needle.ts';\n\nconsole.log(needle(['a', 'needle']));\n${body}\n`,
  });
  const ctl = new Controller({
    cwd: dir,
    interactive: false,
    overrides: { provider: 'anthropic', baseUrl: server.root, apiKey: 'test-key', model: 'claude-haiku-5-5', prefixSharing: sharing, autoMemoryEnabled: false },
  });
  controllers.push(ctl);
  await ctl.connect();
  await collect(ctl.submit('Find where needle() is defined and who calls it.'));
  await collect(ctl.submit('Now check src/app.ts as well.'));
  const compacted = await collect(ctl.compact());
  assert.ok(compacted.some((e) => e.type === 'compact' && e.phase === 'end'), 'the session was compacted');
  await collect(ctl.submit('Continue.'));

  const t = ctl.agent.totals;
  const sim = server.cache.totals();
  // What coco counted agrees with what the server reported.
  assert.equal(t.cacheReadTokens, sim.cache_read_input_tokens);
  assert.equal(t.cacheWriteTokens, sim.cache_creation_input_tokens);
  assert.equal(t.inputTokens, sim.total);
  assert.equal(t.requests, sim.requests);
  return {
    server,
    measured: {
      requests: t.requests,
      input: t.inputTokens,
      cacheRead: t.cacheReadTokens,
      cacheWrite: t.cacheWriteTokens,
      output: t.outputTokens,
      cost: estimateCost('claude-haiku-5-5', t)!,
      share: cachedShare(t),
    },
  };
}

describe('measured savings (SIMULATED prompt caching)', () => {
  test('sharing the prefix raises the cached share of a session with a subagent and a compaction', async () => {
    const off = await scriptedSession(false);
    const on = await scriptedSession(true);
    const row = (label: string, m: Measured) =>
      `| ${label} | ${m.requests} | ${m.input} | ${m.cacheRead} (${(m.share * 100).toFixed(1)}%) | ${m.cacheWrite} | ${m.input - m.cacheRead - m.cacheWrite} | ${m.output} | $${(m.cost * 1e3).toFixed(4)}e-3 |`;
    console.log(
      [
        '',
        'SIMULATED (mock-server prompt-cache model, ~4 chars/token, Claude Haiku 5.5 list prices):',
        '| Prefix sharing | Requests | Input tok | Cache read | Cache write | Uncached | Output tok | Est. cost |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
        row('off (COCO_PREFIX_SHARING=0)', off.measured),
        row('on (default)', on.measured),
        '',
      ].join('\n'),
    );
    assert.equal(on.measured.requests, off.measured.requests, 'the same scripted work');
    assert.ok(on.measured.share > off.measured.share + 0.1, `cached share ${on.measured.share} vs ${off.measured.share}`);
    assert.ok(on.measured.cost < off.measured.cost);

    // Where the difference comes from: the subagent's first request and the summary request.
    const firstSub = (s: MockServer) => s.cache.log[s.requests.findIndex((r) => isSubagent(r.body))]!;
    const summaryReq = (s: MockServer) => s.cache.log[s.requests.findIndex((r) => isSummary(r.body))]!;
    const afterCompaction = (s: MockServer) => s.cache.log.at(-1)!;
    const part = (label: string, f: (s: MockServer) => { total: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }) =>
      `${label}: off ${f(off.server).cache_read_input_tokens}/${f(off.server).total} read, ${f(off.server).cache_creation_input_tokens} written; ` +
      `on ${f(on.server).cache_read_input_tokens}/${f(on.server).total} read, ${f(on.server).cache_creation_input_tokens} written`;
    console.log(
      ['SIMULATED per request:', part('  first subagent request', firstSub), part('  summary request', summaryReq), part('  first request after compaction', afterCompaction), ''].join('\n'),
    );
    assert.equal(firstSub(off.server).cache_read_input_tokens, 0, 'unshared: the subagent starts cold');
    assert.ok(firstSub(on.server).cache_read_input_tokens > 0.5 * firstSub(on.server).total, 'shared: it reads the parent prefix');
    assert.equal(summaryReq(off.server).cache_read_input_tokens, 0, 'unshared: the summary re-sends a transcript');
    assert.ok(summaryReq(on.server).cache_read_input_tokens > 0.8 * summaryReq(on.server).total, 'shared: it reads the whole conversation');
  });
});
