import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, test } from 'node:test';
import { AnthropicProvider, toAnthropicMessages } from '../src/providers/anthropic.ts';
import { PRESETS, hostedWithKey, profileModel, resolveProvider } from '../src/providers/index.ts';
import type { StreamEvent } from '../src/providers/types.ts';
import { ProviderError } from '../src/providers/types.ts';
import type { Message } from '../src/types.ts';

interface Recorded {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

type Handler = (req: Recorded, res: http.ServerResponse) => void;

async function server(handler: Handler): Promise<{ url: string; requests: Recorded[]; close(): Promise<void> }> {
  const requests: Recorded[] = [];
  const srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const rec = { path: req.url ?? '', headers: req.headers, body: data ? JSON.parse(data) : undefined };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => srv.close(() => r())) };
}

function sse(res: http.ServerResponse, events: Record<string, unknown>[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

const MODEL_INFO = {
  type: 'model',
  id: 'claude-haiku-5-5',
  display_name: 'Claude Haiku 5.5',
  created_at: '2026-10-01T00:00:00Z',
  max_input_tokens: 1_000_000,
  max_tokens: 128_000,
  capabilities: {
    image_input: { supported: true },
    thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: false } } },
  },
};

/** A streamed reply: thinking, text, then a tool call whose input arrives in pieces. */
function toolReply(): Record<string, unknown>[] {
  return [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 90 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Need the file.' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading it.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'path":"a.txt"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } },
    { type: 'message_stop' },
  ];
}

async function collect(gen: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe('Anthropic provider', () => {
  const servers: { close(): Promise<void> }[] = [];
  after(async () => {
    for (const s of servers) await s.close();
  });

  test('streams thinking, text and a tool call, and keeps the raw blocks', async () => {
    const s = await server((req, res) => {
      if (req.path.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(MODEL_INFO));
        return;
      }
      sse(res, toolReply());
    });
    servers.push(s);
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: s.url, apiKey: 'test-key' });
    const events = await collect(
      provider.chat({
        model: 'claude-haiku-5-5',
        system: 'You are a CAD agent.',
        messages: [{ role: 'user', content: 'read a.txt' }],
        tools: [{ name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
        temperature: 0.2,
      }),
    );
    const call = events.find((e) => e.type === 'tool_call');
    assert.ok(call && call.type === 'tool_call');
    assert.deepEqual(call.call, { id: 'toolu_1', name: 'Read', arguments: { file_path: 'a.txt' } });
    assert.equal(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join(''), 'Reading it.');
    assert.ok(events.some((e) => e.type === 'thinking'));
    const raw = events.find((e) => e.type === 'raw');
    assert.ok(raw && raw.type === 'raw');
    assert.deepEqual(raw.raw.blocks[0], { type: 'thinking', thinking: 'Need the file.', signature: 'sig-abc' });
    const usage = events.find((e) => e.type === 'usage');
    // inputTokens is the whole prompt; the cached part is broken out.
    assert.deepEqual(usage && usage.type === 'usage' && usage.usage, { inputTokens: 100, outputTokens: 42, cacheReadTokens: 90, cacheWriteTokens: 0 });
    assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'tool_calls' });

    const chat = s.requests.find((r) => r.path === '/v1/messages')!;
    assert.ok(chat.headers['x-api-key'] === 'test-key' || chat.headers.authorization === 'Bearer test-key', 'key sent');
    assert.equal(chat.body.stream, true);
    assert.equal(chat.body.temperature, undefined, 'sampling parameters are never sent');
    assert.deepEqual(chat.body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(chat.body.cache_control, { type: 'ephemeral' });
    // The system prompt is a cache breakpoint of its own, so tools + system are a reusable entry.
    assert.deepEqual(chat.body.system, [{ type: 'text', text: 'You are a CAD agent.', cache_control: { type: 'ephemeral' } }]);
    assert.equal(chat.body.tools[0].eager_input_streaming, true);
    assert.equal(chat.body.tools[0].input_schema.type, 'object');
  });

  test('a thinking level becomes effort', async () => {
    const s = await server((req, res) => {
      if (req.path.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(MODEL_INFO));
        return;
      }
      sse(res, [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]);
    });
    servers.push(s);
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: s.url, apiKey: 'k' });
    await collect(provider.chat({ model: 'claude-haiku-5-5', system: '', messages: [{ role: 'user', content: 'hi' }], tools: [], thinking: 'high' }));
    const chat = s.requests.find((r) => r.path === '/v1/messages')!;
    assert.deepEqual(chat.body.output_config, { effort: 'high' });
  });

  test('a truncated tool input is never run', async () => {
    const s = await server((req, res) => {
      if (req.path.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(MODEL_INFO));
        return;
      }
      sse(res, [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'Write', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"part.py","content":"import sq' } },
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]);
    });
    servers.push(s);
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: s.url, apiKey: 'k' });
    const events = await collect(provider.chat({ model: 'claude-haiku-5-5', system: '', messages: [{ role: 'user', content: 'go' }], tools: [] }));
    const call = events.find((e) => e.type === 'tool_call');
    assert.ok(call && call.type === 'tool_call' && call.call.parseError);
  });

  test('a refusal stops the turn with an error', async () => {
    const s = await server((req, res) => {
      if (req.path.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(MODEL_INFO));
        return;
      }
      sse(res, [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'message_delta', delta: { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: null } }, usage: { output_tokens: 0 } },
        { type: 'message_stop' },
      ]);
    });
    servers.push(s);
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: s.url, apiKey: 'k' });
    await assert.rejects(collect(provider.chat({ model: 'claude-haiku-5-5', system: '', messages: [{ role: 'user', content: 'x' }], tools: [] })), /declined.*cyber/);
  });

  test('API errors map to provider error kinds', async () => {
    const s = await server((req, res) => {
      if (req.path.startsWith('/v1/models/')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(MODEL_INFO));
        return;
      }
      const status = req.body.model === 'bad-key' ? 401 : req.body.model === 'busy' ? 529 : 400;
      const type = status === 401 ? 'authentication_error' : status === 529 ? 'overloaded_error' : 'invalid_request_error';
      const message = status === 400 ? 'prompt is too long: 1200000 tokens > 1000000 maximum' : 'nope';
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type, message } }));
    });
    servers.push(s);
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: s.url, apiKey: 'k' });
    const run = (model: string) => collect(provider.chat({ model, system: '', messages: [{ role: 'user', content: 'x' }], tools: [] }));
    await assert.rejects(run('bad-key'), (e: ProviderError) => e.status === 401 && /ANTHROPIC_API_KEY/.test(e.message));
    await assert.rejects(run('busy'), (e: ProviderError) => e.kind === 'http' && e.status === 529);
    await assert.rejects(run('long'), (e: ProviderError) => e.kind === 'context_overflow');
  });

  test('lists models with vision and context', async () => {
    const s = await server((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [MODEL_INFO], has_more: false, first_id: 'claude-haiku-5-5', last_id: 'claude-haiku-5-5' }));
    });
    servers.push(s);
    const provider = new AnthropicProvider({ name: 'anthropic', baseUrl: s.url, apiKey: 'k' });
    const models = await provider.listModels();
    assert.equal(models[0]!.id, 'claude-haiku-5-5');
    assert.equal(models[0]!.contextLength, 1_000_000);
    assert.equal(models[0]!.vision, true);
    assert.ok(models[0]!.capabilities?.includes('adaptive_thinking'));
  });
});

describe('toAnthropicMessages', () => {
  test('replays raw assistant blocks and groups tool results first', () => {
    const messages: Message[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'Reading.',
        toolCalls: [
          { id: 't1', name: 'Read', arguments: { file_path: 'a' } },
          { id: 't2', name: 'Read', arguments: { file_path: 'b' } },
        ],
        raw: {
          provider: 'anthropic',
          blocks: [
            { type: 'thinking', thinking: 'hm', signature: 's' },
            { type: 'text', text: 'Reading.' },
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a' } },
            { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'b' } },
          ],
        },
      },
      { role: 'tool', toolCallId: 't1', name: 'Read', content: 'A' },
      { role: 'user', content: 'reminder', isMeta: true },
      { role: 'tool', toolCallId: 't2', name: 'Read', content: 'B', images: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }], isError: true },
    ];
    const wire = toAnthropicMessages(messages);
    assert.equal(wire.length, 3);
    assert.equal((wire[1]!.content as any[])[0].signature, 's', 'thinking replayed unchanged');
    const results = wire[2]!.content as any[];
    assert.deepEqual(
      results.map((b) => b.type),
      ['tool_result', 'tool_result', 'text'],
    );
    assert.equal(results[1].is_error, true);
    assert.equal(results[1].content[1].type, 'image');
  });

  test('rebuilds assistant content from another provider', () => {
    const wire = toAnthropicMessages([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'Bash', arguments: { command: 'ls' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'Bash', content: 'ok' },
    ]);
    assert.deepEqual(wire[1]!.content, [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }]);
  });
});

describe('provider selection', () => {
  test('Claude Haiku 5.5 is the default when an Anthropic key is present', async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test';
    try {
      const resolved = await resolveProvider({});
      assert.equal(resolved.provider.type, 'anthropic');
      assert.equal(resolved.model, 'claude-haiku-5-5');
      assert.equal(hostedWithKey({})?.name, 'anthropic');
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  test('hosted presets exist for the usual providers', () => {
    for (const name of ['anthropic', 'openai', 'gemini', 'xai', 'mistral', 'deepseek', 'groq', 'openrouter']) {
      assert.ok(PRESETS[name]?.hosted, name);
      assert.ok(PRESETS[name]?.apiKeyEnv, name);
    }
  });

  test('Haiku 5.5 plans around 100k tokens, other Claude models 200k', async () => {
    const fake = { type: 'anthropic' as const, name: 'anthropic', baseUrl: '', chat: async function* () {}, listModels: async () => [], modelInfo: async () => ({ id: 'x', contextLength: 1_000_000 }) };
    assert.equal((await profileModel(fake, 'claude-haiku-5-5', {})).contextWindow, 100_000);
    assert.equal((await profileModel(fake, 'claude-sonnet-5-5', {})).contextWindow, 200_000);
    assert.equal((await profileModel(fake, 'claude-sonnet-5-5', {})).maxOutputTokens, 32_000);
  });
});
