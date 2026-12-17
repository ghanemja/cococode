/**
 * A scripted model server for tests. It speaks the wire protocols coco
 * supports: OpenAI-compatible chat completions (SSE), Ollama's native
 * API (NDJSON) and the Anthropic Messages API (SSE, with a simulation of
 * prompt caching), so the whole agent can run end to end without a model.
 */
import { createHash } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface MockTurn {
  text?: string;
  thinking?: string;
  toolCalls?: MockToolCall[];
  /** Overrides the finish reason (stop / tool_calls / length). */
  finish?: string;
  /** Respond with this HTTP status and error body instead of a stream. */
  error?: { status: number; message: string };
  /** `cached`: prompt tokens reported as reused (OpenAI's usage.prompt_tokens_details.cached_tokens). */
  usage?: { prompt: number; completion: number; cached?: number };
  /** Milliseconds to wait before the first chunk. */
  delayMs?: number;
}

export interface MockRequest {
  path: string;
  body: Record<string, any>;
}

export type Script = MockTurn[] | ((req: MockRequest, index: number) => MockTurn);

export interface MockServerOptions {
  models?: string[];
  /** Reject requests that carry tools, like a model without tool support. */
  rejectTools?: boolean;
  /** Ollama capabilities reported by /api/show. */
  capabilities?: string[];
  contextLength?: number;
  /** Fields the server refuses with a 400 naming the field. */
  rejectFields?: string[];
  /** Smallest prefix (simulated tokens) the Anthropic endpoint caches. Default 512, as on Claude Haiku 5.5. */
  minCacheTokens?: number;
}

export interface MockServer {
  /** Base URL for the OpenAI-compatible API (ends in /v1). */
  url: string;
  /** Base URL for the Ollama-native API. */
  root: string;
  /** Chat requests received, in order. */
  requests: MockRequest[];
  /** The simulated Anthropic prompt cache, with the usage it reported per request. */
  cache: PromptCacheSim;
  close(): Promise<void>;
}

// ------------------------------------------------------------ prompt caching simulation

/** Simulated token count: about four characters per token, as for English and code. */
export function simTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

export interface SimUsage {
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  /** All prompt tokens (the sum of the three above). */
  total: number;
}

function stripCacheControl(block: unknown): unknown {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return block;
  const { cache_control: _cc, ...rest } = block as Record<string, unknown>;
  return rest;
}

/**
 * A model of Anthropic prompt caching, faithful in the respects that decide hit rates:
 * - The prompt is rendered tools -> system -> messages, as a sequence of blocks; a cache entry
 *   is keyed by the exact bytes of the prefix up to a block boundary (and the model).
 * - Entries are only written at breakpoints: blocks with `cache_control`, and the last block
 *   when the request has top-level automatic `cache_control`. At most 4 breakpoints (else 400).
 * - Each breakpoint looks back at most 20 positions for an earlier entry (a run of consecutive
 *   tool_use blocks, or of tool_result blocks, counts as one position).
 * - `tool_choice` and the thinking/effort settings are part of the messages tier: changing them
 *   keeps the tools and system entries but not those inside the messages.
 * - Prefixes shorter than the model minimum are not cached. Writes bill only the part past the
 *   highest hit. Entries live 5 minutes from their last use.
 */
export class PromptCacheSim {
  readonly minTokens: number;
  readonly ttlMs = 5 * 60_000;
  private readonly entries = new Map<string, number>();
  /** Usage reported for each request, in order. */
  readonly log: SimUsage[] = [];

  constructor(minTokens = 512) {
    this.minTokens = minTokens;
  }

  /** Simulate one request. Returns usage, or an error message for an invalid request. */
  process(body: Record<string, any>, now = Date.now()): SimUsage | { error: string } {
    interface Block {
      key: string;
      tokens: number;
      breakpoint: boolean;
      group?: string;
    }
    const blocks: Block[] = [];
    for (const tool of (body.tools ?? []) as Record<string, unknown>[]) {
      blocks.push({ key: JSON.stringify(['tool', stripCacheControl(tool)]), tokens: simTokens(stripCacheControl(tool)), breakpoint: Boolean(tool.cache_control) });
    }
    const system = body.system;
    const systemBlocks: Record<string, unknown>[] = typeof system === 'string' ? (system ? [{ type: 'text', text: system }] : []) : ((system ?? []) as Record<string, unknown>[]);
    for (const b of systemBlocks) blocks.push({ key: JSON.stringify(['system', stripCacheControl(b)]), tokens: simTokens(stripCacheControl(b)), breakpoint: Boolean(b.cache_control) });
    // Settings rendered with the messages: a change keeps the tools and system entries only.
    const tier = JSON.stringify({ tool_choice: body.tool_choice ?? null, thinking: body.thinking ?? null, output_config: body.output_config ?? null });
    let first = true;
    for (const msg of (body.messages ?? []) as { role: string; content: unknown }[]) {
      const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : (msg.content as Record<string, unknown>[]);
      for (const b of content) {
        const type = String(b.type);
        blocks.push({
          key: JSON.stringify([first ? tier : '', msg.role, stripCacheControl(b)]),
          tokens: simTokens(stripCacheControl(b)),
          breakpoint: Boolean(b.cache_control),
          group: type === 'tool_use' || type === 'tool_result' ? type : undefined,
        });
        first = false;
      }
    }
    if (body.cache_control && blocks.length) blocks.at(-1)!.breakpoint = true;
    const breakpoints = blocks.map((b, i) => (b.breakpoint ? i : -1)).filter((i) => i >= 0);
    const explicit = breakpoints.length - (body.cache_control ? 1 : 0);
    if (breakpoints.length > 4 || explicit > 4) return { error: `A maximum of 4 blocks with cache_control may be provided. Found ${breakpoints.length}.` };

    // Cumulative prefix hashes, token counts and lookback positions.
    const hashes: string[] = [];
    const cumulative: number[] = [];
    const positions: number[] = [];
    let hash = createHash('sha256').update(String(body.model)).digest('hex');
    let total = 0;
    let position = -1;
    blocks.forEach((b, i) => {
      hash = createHash('sha256').update(hash).update(b.key).digest('hex');
      total += b.tokens;
      hashes.push(hash);
      cumulative.push(total);
      if (!(b.group && i > 0 && blocks[i - 1]!.group === b.group)) position++;
      positions.push(position);
    });

    const alive = (h: string) => {
      const at = this.entries.get(h);
      return at !== undefined && now - at <= this.ttlMs;
    };
    let readEnd = -1;
    for (const bp of breakpoints) {
      for (let j = bp; j >= 0 && positions[bp]! - positions[j]! < 20; j--) {
        if (alive(hashes[j]!)) {
          readEnd = Math.max(readEnd, j);
          break;
        }
      }
    }
    if (readEnd >= 0) this.entries.set(hashes[readEnd]!, now);
    const read = readEnd >= 0 ? cumulative[readEnd]! : 0;
    let writeEnd = -1;
    for (const bp of breakpoints) {
      if (bp > readEnd && cumulative[bp]! >= this.minTokens) {
        this.entries.set(hashes[bp]!, now);
        writeEnd = Math.max(writeEnd, bp);
      }
    }
    const write = writeEnd >= 0 ? cumulative[writeEnd]! - read : 0;
    const usage: SimUsage = { input_tokens: total - read - write, cache_read_input_tokens: read, cache_creation_input_tokens: write, total };
    this.log.push(usage);
    return usage;
  }

  /** Totals over every request so far. */
  totals(): SimUsage & { requests: number } {
    const t = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, total: 0, requests: this.log.length };
    for (const u of this.log) {
      t.input_tokens += u.input_tokens;
      t.cache_read_input_tokens += u.cache_read_input_tokens;
      t.cache_creation_input_tokens += u.cache_creation_input_tokens;
      t.total += u.total;
    }
    return t;
  }
}

function chunks(text: string, size = 7): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

export async function startMockServer(script: Script, opts: MockServerOptions = {}): Promise<MockServer> {
  const models = opts.models ?? ['mock-model'];
  const requests: MockRequest[] = [];
  const cache = new PromptCacheSim(opts.minCacheTokens);
  let index = 0;

  const nextTurn = (req: MockRequest): MockTurn => {
    const i = index++;
    if (typeof script === 'function') return script(req, i);
    return script[i] ?? { text: '(mock server: script exhausted)' };
  };

  const readBody = (req: http.IncomingMessage): Promise<Record<string, any>> =>
    new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch {
          resolve({});
        }
      });
    });

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? '';
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const anthropic = Boolean(req.headers['anthropic-version']);
    const anthropicModel = (id: string) => ({
      type: 'model',
      id,
      display_name: id,
      created_at: '2026-10-01T00:00:00Z',
      max_input_tokens: opts.contextLength ?? 1_000_000,
      max_tokens: 128_000,
      capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true } } } },
    });
    if (anthropic && req.method === 'GET' && url.startsWith('/v1/models/')) {
      const id = decodeURIComponent(url.slice('/v1/models/'.length).split('?')[0]!);
      return models.includes(id) ? json(200, anthropicModel(id)) : json(404, { type: 'error', error: { type: 'not_found_error', message: `model: ${id}` } });
    }
    if (anthropic && req.method === 'GET' && url.split('?')[0] === '/v1/models') {
      return json(200, { data: models.map(anthropicModel), has_more: false, first_id: models[0] ?? null, last_id: models.at(-1) ?? null });
    }
    if (req.method === 'GET' && url === '/v1/models') return json(200, { object: 'list', data: models.map((id) => ({ id, object: 'model' })) });
    if (req.method === 'GET' && url === '/api/version') return json(200, { version: '0.0.0-mock' });
    if (req.method === 'GET' && url === '/api/tags') {
      return json(200, { models: models.map((name, i) => ({ name, model: name, modified_at: `2026-01-0${i + 1}T00:00:00Z`, size: 1000, details: { parameter_size: '7B', quantization_level: 'Q4_K_M' } })) });
    }
    if (req.method === 'GET' && url === '/api/ps') return json(200, { models: [] });
    if (req.method === 'POST' && url === '/api/show') {
      await readBody(req);
      return json(200, {
        capabilities: opts.capabilities ?? ['completion', 'tools'],
        model_info: { 'mock.context_length': opts.contextLength ?? 131072 },
        details: { parameter_size: '7B', quantization_level: 'Q4_K_M' },
      });
    }

    if (req.method === 'POST' && url.split('?')[0] === '/v1/messages') {
      const body = await readBody(req);
      const record: MockRequest = { path: '/v1/messages', body };
      requests.push(record);
      const usage = cache.process(body);
      if ('error' in usage) return json(400, { type: 'error', error: { type: 'invalid_request_error', message: usage.error } });
      const turn = nextTurn(record);
      if (turn.error) return json(turn.error.status, { type: 'error', error: { type: 'api_error', message: turn.error.message } });
      if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));
      const content: Record<string, unknown>[] = [];
      if (turn.text) content.push({ type: 'text', text: turn.text });
      (turn.toolCalls ?? []).forEach((call, i) => content.push({ type: 'tool_use', id: `toolu_mock_${index}_${i}`, name: call.name, input: call.arguments }));
      const output = turn.usage?.completion ?? simTokens(content);
      const stop = turn.finish ?? (turn.toolCalls?.length ? 'tool_use' : 'end_turn');
      const { total: _total, ...wireUsage } = usage;
      const message = { id: `msg_mock_${index}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stop, stop_sequence: null, usage: { ...wireUsage, output_tokens: output } };
      if (body.stream === false) return json(200, message);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (obj: Record<string, unknown>) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
      event({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...wireUsage, output_tokens: 0 } } });
      content.forEach((block, i) => {
        if (block.type === 'text') {
          event({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
          for (const part of chunks(String(block.text))) event({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: part } });
        } else {
          event({ type: 'content_block_start', index: i, content_block: { ...block, input: {} } });
          for (const part of chunks(JSON.stringify(block.input), 11)) event({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: part } });
        }
        event({ type: 'content_block_stop', index: i });
      });
      event({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: output } });
      event({ type: 'message_stop' });
      res.end();
      return;
    }

    if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/api/chat')) {
      const body = await readBody(req);
      const record: MockRequest = { path: url, body };
      requests.push(record);

      for (const field of opts.rejectFields ?? []) {
        if (field in body) return json(400, { error: { message: `Unsupported parameter: ${field}` } });
      }
      if (opts.rejectTools && Array.isArray(body.tools) && body.tools.length) {
        return json(400, { error: url === '/api/chat' ? `${body.model} does not support tools` : { message: `${body.model} does not support tools` } });
      }
      const turn = nextTurn(record);
      if (turn.error) {
        return json(turn.error.status, url === '/api/chat' ? { error: turn.error.message } : { error: { message: turn.error.message } });
      }
      if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));
      const usage = turn.usage ?? { prompt: 100 + JSON.stringify(body.messages ?? []).length / 4, completion: 10 + (turn.text?.length ?? 0) / 4 };

      if (url === '/api/chat') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        const line = (obj: unknown) => res.write(`${JSON.stringify(obj)}\n`);
        const base = { model: body.model, created_at: new Date().toISOString() };
        for (const part of chunks(turn.thinking ?? '')) line({ ...base, message: { role: 'assistant', content: '', thinking: part }, done: false });
        for (const part of chunks(turn.text ?? '')) line({ ...base, message: { role: 'assistant', content: part }, done: false });
        if (turn.toolCalls?.length) {
          line({
            ...base,
            message: { role: 'assistant', content: '', tool_calls: turn.toolCalls.map((c, i) => ({ type: 'function', function: { index: i, name: c.name, arguments: c.arguments } })) },
            done: false,
          });
        }
        line({
          ...base,
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: turn.finish ?? 'stop',
          prompt_eval_count: Math.round(usage.prompt),
          eval_count: Math.round(usage.completion),
          eval_duration: 500_000_000,
        });
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const base = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model };
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
      for (const part of chunks(turn.thinking ?? '')) send({ ...base, choices: [{ index: 0, delta: { reasoning_content: part }, finish_reason: null }] });
      for (const part of chunks(turn.text ?? '')) send({ ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
      (turn.toolCalls ?? []).forEach((call, i) => {
        // Arguments arrive in pieces, as real servers send them.
        const args = JSON.stringify(call.arguments);
        send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_mock_${index}_${i}`, type: 'function', function: { name: call.name, arguments: '' } }] }, finish_reason: null }] });
        for (const part of chunks(args, 11)) {
          send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: part } }] }, finish_reason: null }] });
        }
      });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: turn.finish ?? (turn.toolCalls?.length ? 'tool_calls' : 'stop') }] });
      if (body.stream_options?.include_usage) {
        const details = turn.usage?.cached !== undefined ? { prompt_tokens_details: { cached_tokens: turn.usage.cached } } : {};
        send({ ...base, choices: [], usage: { prompt_tokens: Math.round(usage.prompt), completion_tokens: Math.round(usage.completion), ...details } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    json(404, { error: 'not found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const root = `http://127.0.0.1:${port}`;
  return {
    url: `${root}/v1`,
    root,
    requests,
    cache,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Text of the last message with the given role in a recorded request. */
export function lastMessage(req: MockRequest, role: string): any {
  const messages = (req.body.messages ?? []) as any[];
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === role) return messages[i];
  return undefined;
}
