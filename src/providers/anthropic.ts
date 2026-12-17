/**
 * Claude through the Anthropic Messages API, using the official SDK.
 *
 * Differences from the OpenAI-shaped providers that matter here:
 * - Tool results go back as `tool_result` blocks inside a user message, and all
 *   results for one assistant turn must be in that single message.
 * - Thinking blocks carry a signature and must be sent back unchanged, so the
 *   assistant's raw content blocks are kept (see the `raw` stream event) and
 *   replayed instead of being rebuilt from text and tool calls.
 * - Current models reject sampling parameters and assistant prefill, so
 *   `temperature` is never sent.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { ContentPart, ImagePart, Message, StopReason, ToolCall, Usage } from '../types.ts';
import { isRecord } from '../util/json.ts';
import { TRUNCATED_ARGS } from './textTools.ts';
import type { ChatRequest, ModelInfo, Provider, StreamEvent } from './types.ts';
import { ProviderError, classifyError, newCallId } from './types.ts';

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
/** The model used when Claude is selected and no model is named. */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';

type Block = Anthropic.ContentBlockParam;
type Params = Omit<Anthropic.MessageCreateParamsNonStreaming, 'stream'>;

/** Raw assistant content kept on an AssistantMessage so it can be replayed exactly. */
export interface RawAssistantContent {
  provider: 'anthropic';
  blocks: Block[];
}

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Where the per-session part of coco's system prompt starts (the environment section that
 * renderEnv() writes, followed by memory files). Everything before it is the same for every
 * session with the same tools and settings.
 */
export const SESSION_PART_MARKER = '\n\n# Environment\n';

/**
 * The system prompt as cacheable text blocks. Prompt caching is a prefix match over
 * tools -> system -> messages, so a breakpoint on the stable block caches tools + the
 * stable prompt (shared across sessions, subagents and summaries), and one on the
 * session block caches the whole system prompt. With the top-level automatic breakpoint
 * on the conversation tail this uses 3 of the 4 allowed breakpoints.
 */
export function systemBlocks(system: string): Anthropic.TextBlockParam[] {
  const cache: Anthropic.CacheControlEphemeral = { type: 'ephemeral' };
  const at = system.indexOf(SESSION_PART_MARKER);
  if (at <= 0) return [{ type: 'text', text: system, cache_control: cache }];
  return [
    { type: 'text', text: system.slice(0, at), cache_control: cache },
    { type: 'text', text: system.slice(at + 2), cache_control: { ...cache } },
  ];
}

function imageBlock(img: ImagePart): Anthropic.ImageBlockParam {
  return {
    type: 'image',
    source: { type: 'base64', media_type: img.mediaType as Anthropic.Base64ImageSource['media_type'], data: img.data },
  };
}

function userBlocks(content: string | ContentPart[]): Block[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return content.map((p): Block => (p.type === 'text' ? { type: 'text', text: p.text } : imageBlock(p)));
}

/** Content blocks for an assistant message: the kept raw blocks when there are any, otherwise rebuilt. */
function assistantBlocks(msg: Extract<Message, { role: 'assistant' }>): Block[] {
  const raw = (msg as { raw?: RawAssistantContent }).raw;
  if (raw?.provider === 'anthropic' && raw.blocks.length) return raw.blocks;
  const blocks: Block[] = [];
  if (msg.content) blocks.push({ type: 'text', text: msg.content });
  for (const call of msg.toolCalls ?? []) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
  return blocks;
}

/**
 * Convert coco's messages to Anthropic's. Consecutive user-side messages
 * (tool results, then any notes the harness added) are merged into one user
 * message with the tool results first, as the API requires.
 */
export function toAnthropicMessages(messages: Message[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  const pushUser = (blocks: Block[], isToolResult: boolean) => {
    if (blocks.length === 0) return;
    const last = out.at(-1);
    if (last && last.role === 'user' && Array.isArray(last.content)) {
      if (isToolResult) {
        // Tool results must come before any other block in the message.
        const firstOther = last.content.findIndex((b) => b.type !== 'tool_result');
        if (firstOther >= 0) last.content.splice(firstOther, 0, ...blocks);
        else last.content.push(...blocks);
      } else {
        last.content.push(...blocks);
      }
      return;
    }
    out.push({ role: 'user', content: [...blocks] });
  };
  for (const msg of messages) {
    if (msg.role === 'user') {
      pushUser(userBlocks(msg.content), false);
    } else if (msg.role === 'assistant') {
      const blocks = assistantBlocks(msg);
      // An empty assistant turn is not accepted; an aborted reply with nothing in it is simply left out.
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    } else {
      const content: Anthropic.ToolResultBlockParam['content'] = [];
      if (msg.content) content.push({ type: 'text', text: msg.content });
      for (const img of msg.images ?? []) content.push(imageBlock(img));
      const result: Anthropic.ToolResultBlockParam = { type: 'tool_result', tool_use_id: msg.toolCallId, content };
      if (msg.isError) result.is_error = true;
      pushUser([result], true);
    }
  }
  // The conversation must start with a user message.
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation continues)' }] });
  return out;
}

function mapStop(reason: string | null | undefined): StopReason {
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'length';
  if (reason === 'tool_use') return 'tool_calls';
  return 'stop';
}

/** Turn an SDK error into the ProviderError the agent loop understands. */
export function anthropicError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.APIUserAbortError) return new ProviderError('aborted', 'Request aborted');
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError('timeout', 'Timed out waiting for the Anthropic API.');
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError('connection', `Could not reach the Anthropic API (${err.message}).`);
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return new ProviderError(
      'http',
      'The Anthropic API rejected the credentials. Set ANTHROPIC_API_KEY (or run `ant auth login`), or put the key in settings under providers.anthropic.apiKey.',
      401,
    );
  }
  if (err instanceof Anthropic.NotFoundError) return new ProviderError('model_not_found', err.message, 404);
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === 'number' ? err.status : 500;
    return new ProviderError(classifyError(status, err.message), err.message, status);
  }
  if ((err as Error)?.name === 'AbortError') return new ProviderError('aborted', 'Request aborted');
  return new ProviderError('other', err instanceof Error ? err.message : String(err));
}

export interface AnthropicOptions {
  name: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

export class AnthropicProvider implements Provider {
  readonly type = 'anthropic' as const;
  readonly name: string;
  readonly baseUrl: string;
  private readonly client: Anthropic;
  private readonly infoCache = new Map<string, Promise<ModelInfo | undefined>>();
  private readonly adaptive = new Map<string, boolean>();

  constructor(opts: AnthropicOptions) {
    this.name = opts.name;
    this.baseUrl = (opts.baseUrl ?? ANTHROPIC_BASE_URL).replace(/\/+$/, '');
    // The agent loop does its own retries with backoff and stall detection, so the SDK's are off.
    this.client = new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      baseURL: this.baseUrl,
      maxRetries: 0,
      timeout: 60 * 60 * 1000,
      defaultHeaders: opts.headers,
    });
  }

  private buildParams(req: ChatRequest): Params {
    const params: Params = {
      model: req.model,
      max_tokens: req.maxTokens ?? 32000,
      messages: toAnthropicMessages(req.messages),
      // Caches the stable prefix (tools, system prompt, earlier turns) between requests.
      cache_control: { type: 'ephemeral' },
    };
    if (req.system) params.system = req.cacheSystem === false ? req.system : systemBlocks(req.system);
    if (req.tools.length) {
      const streaming = req.stream !== false;
      params.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: { type: 'object', ...t.parameters } as Anthropic.Tool.InputSchema,
        // Stream large inputs (file bodies, CAD scripts) as they are written; inputs are parsed strictly below.
        ...(streaming ? { eager_input_streaming: true } : {}),
      }));
      // `none` keeps the tool definitions (and so the cached prefix) but forbids calls. Forced
      // `any`/`tool` choices are rejected by current models and never sent.
      if (req.toolChoice === 'none') params.tool_choice = { type: 'none' };
    }
    // Thinking: adaptive where the model supports it, with summaries shown; a level sets effort.
    if (this.adaptive.get(req.model) !== false) {
      params.thinking = { type: 'adaptive', display: 'summarized' };
    }
    if (typeof req.thinking === 'string' && EFFORTS.has(req.thinking)) {
      params.output_config = { effort: req.thinking as NonNullable<Anthropic.OutputConfig['effort']> };
    } else if (req.thinking === false) {
      params.output_config = { effort: 'low' };
    }
    return params;
  }

  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    // Learn once whether the model takes adaptive thinking (older models need budget_tokens and are left without).
    if (!this.adaptive.has(req.model)) {
      const info = await this.modelInfo(req.model).catch(() => undefined);
      this.adaptive.set(req.model, info?.capabilities ? info.capabilities.includes('adaptive_thinking') : true);
    }
    const params = this.buildParams(req);
    const blocks: (Block & { _json?: string })[] = [];
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    let stop: string | null | undefined;
    let refusal: string | undefined;

    try {
      if (req.stream === false) {
        const message = await this.client.messages.create({ ...params, stream: false } as Anthropic.MessageCreateParamsNonStreaming, { signal: req.signal });
        for (const block of message.content) {
          if (block.type === 'text') yield { type: 'text', text: block.text };
          else if (block.type === 'thinking' && block.thinking) yield { type: 'thinking', text: block.thinking };
          blocks.push(toParam(block));
        }
        usage = usageOf(message.usage, message.usage.output_tokens);
        stop = message.stop_reason;
        if (stop === 'refusal') refusal = refusalText(message.stop_details);
      } else {
        const stream = await this.client.messages.create({ ...params, stream: true } as Anthropic.MessageCreateParamsStreaming, { signal: req.signal });
        for await (const event of stream) {
          switch (event.type) {
            case 'message_start':
              usage = usageOf(event.message.usage, 0);
              break;
            case 'content_block_start':
              blocks[event.index] = toParam(event.content_block);
              if (event.content_block.type === 'tool_use') (blocks[event.index] as { _json?: string })._json = '';
              break;
            case 'content_block_delta': {
              const block = blocks[event.index] as unknown as Record<string, unknown> | undefined;
              const delta = event.delta;
              if (delta.type === 'text_delta') {
                if (block) block.text = `${block.text ?? ''}${delta.text}`;
                yield { type: 'text', text: delta.text };
              } else if (delta.type === 'thinking_delta') {
                if (block) block.thinking = `${block.thinking ?? ''}${delta.thinking}`;
                if (delta.thinking) yield { type: 'thinking', text: delta.thinking };
              } else if (delta.type === 'signature_delta') {
                if (block) block.signature = `${block.signature ?? ''}${delta.signature}`;
              } else if (delta.type === 'input_json_delta') {
                if (block) block._json = `${block._json ?? ''}${delta.partial_json}`;
                if (delta.partial_json) yield { type: 'progress', chars: delta.partial_json.length };
              }
              break;
            }
            case 'message_delta':
              stop = event.delta.stop_reason;
              if (stop === 'refusal') refusal = refusalText((event.delta as { stop_details?: unknown }).stop_details);
              if (event.usage) {
                // The delta's counts are cumulative; input-side fields are only present when the server restates them.
                const d = event.usage;
                if (typeof d.input_tokens === 'number' || typeof d.cache_read_input_tokens === 'number' || typeof d.cache_creation_input_tokens === 'number') {
                  const read = d.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0;
                  const write = d.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? 0;
                  const uncached = d.input_tokens ?? usage.inputTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0);
                  usage = { ...usage, inputTokens: uncached + read + write, cacheReadTokens: read, cacheWriteTokens: write };
                }
                if (typeof d.output_tokens === 'number') usage = { ...usage, outputTokens: d.output_tokens };
              }
              break;
            default:
              break;
          }
        }
      }
    } catch (err) {
      throw anthropicError(err);
    }

    if (refusal !== undefined) {
      // A declined turn may hold a half-written tool call: nothing from it is run.
      throw new ProviderError('other', `Claude declined this request${refusal ? ` (${refusal})` : ''}. Rephrase it, or switch model with /model.`);
    }

    const truncated = stop === 'max_tokens';
    const kept: Block[] = [];
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'tool_use') {
        const call: ToolCall = { id: block.id || newCallId(), name: block.name, arguments: {} };
        const raw = (block._json ?? '').trim();
        if (raw) {
          // Inputs stream unvalidated, so parse strictly: a tolerant parse could run a tool on half an input.
          try {
            const parsed: unknown = JSON.parse(raw);
            if (isRecord(parsed)) call.arguments = parsed;
            else call.parseError = `arguments were not a JSON object: ${raw.slice(0, 200)}`;
          } catch {
            call.parseError = truncated ? TRUNCATED_ARGS : `arguments were not valid JSON: ${raw.slice(0, 200)}`;
          }
        } else if (isRecord(block.input)) {
          call.arguments = block.input;
        }
        if (truncated && !call.parseError) call.parseError = TRUNCATED_ARGS;
        const { _json, ...rest } = block;
        kept.push({ ...rest, input: call.arguments });
        yield { type: 'tool_call', call };
      } else {
        kept.push(block);
      }
    }
    if (kept.length) yield { type: 'raw', raw: { provider: 'anthropic', blocks: kept } satisfies RawAssistantContent };
    yield { type: 'usage', usage };
    yield { type: 'done', stopReason: mapStop(stop) };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    try {
      for await (const m of this.client.models.list({ limit: 100 }, { signal })) models.push(toModelInfo(m));
    } catch (err) {
      throw anthropicError(err);
    }
    return models;
  }

  async modelInfo(model: string): Promise<ModelInfo | undefined> {
    let cached = this.infoCache.get(model);
    if (!cached) {
      cached = this.client.models
        .retrieve(model)
        .then(toModelInfo)
        .catch(() => undefined);
      this.infoCache.set(model, cached);
    }
    return cached;
  }
}

/**
 * Anthropic reports `input_tokens` as only the uncached remainder; coco's `inputTokens` is the
 * whole prompt (context-size estimates depend on it), with the cached parts broken out.
 */
export function usageOf(u: Anthropic.Usage | Anthropic.MessageDeltaUsage | undefined, output: number): Usage {
  const r = (u ?? {}) as { input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
  const read = r.cache_read_input_tokens ?? 0;
  const write = r.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: (r.input_tokens ?? 0) + read + write,
    outputTokens: output,
    cacheReadTokens: read,
    cacheWriteTokens: write,
  };
}

function refusalText(details: unknown): string {
  if (!isRecord(details)) return '';
  const parts = [details.category, details.explanation].filter((p): p is string => typeof p === 'string' && p !== '');
  return parts.join(': ');
}

/** A response block as a request block: only the fields the API takes back. */
function toParam(block: Anthropic.ContentBlock): Block {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'thinking':
      return { type: 'thinking', thinking: block.thinking, signature: block.signature };
    case 'redacted_thinking':
      return { type: 'redacted_thinking', data: block.data };
    case 'tool_use':
      return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
    default:
      // Server-tool and other blocks are passed back as they came.
      return block as unknown as Block;
  }
}

function toModelInfo(m: Anthropic.ModelInfo): ModelInfo {
  const caps: string[] = ['tools'];
  const c = m.capabilities as unknown as Record<string, unknown> | null;
  const supported = (v: unknown): boolean => isRecord(v) && v.supported === true;
  if (c && supported(c.image_input)) caps.push('vision');
  if (c && supported(c.thinking)) {
    caps.push('thinking');
    const types = isRecord(c.thinking) && isRecord(c.thinking.types) ? c.thinking.types : {};
    if (supported(types.adaptive)) caps.push('adaptive_thinking');
  }
  return {
    id: m.id,
    contextLength: m.max_input_tokens ?? undefined,
    capabilities: c ? caps : undefined,
    vision: c ? supported(c.image_input) : undefined,
    modifiedAt: m.created_at,
  };
}
