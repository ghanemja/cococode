import type { ModelClient } from '../providers/index.ts';
import { renderTranscript } from '../providers/textTools.ts';
import type { Message, ToolSpec, Usage } from '../types.ts';
import { estimateTokens, messagesTokens } from './tokens.ts';

export const CLEARED_RESULT = '[Old tool result cleared to save context. Run the tool again if you need it.]';

/**
 * Cheap first step before summarising: blank out the bodies of old tool
 * results. They are usually the bulk of the context and the least needed.
 * Returns the estimated number of tokens freed.
 */
export function microcompact(messages: Message[], keepRecent = 6): number {
  const toolIndexes = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
  const clearable = toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent));
  let freed = 0;
  for (const i of clearable) {
    const msg = messages[i] as Extract<Message, { role: 'tool' }>;
    if (msg.content === CLEARED_RESULT || msg.content.length < 400) continue;
    freed += estimateTokens(msg.content) - estimateTokens(CLEARED_RESULT);
    msg.content = CLEARED_RESULT;
    delete msg.images;
  }
  return freed;
}

const SUMMARY_SYSTEM =
  'You write handoff summaries of coding sessions. The summary replaces the conversation, so whoever continues must be able to pick up the work from it alone. ' +
  'Be specific and accurate; do not invent anything that is not in the transcript.';

/** The earlier prose format, kept for COCO_COMPACT_HANDOFFS=0. */
const PROSE_SUMMARY_INSTRUCTIONS = `Summarize the session above so the work can continue without the original conversation. Cover:

1. Goal: what the user asked for, quoting their wording where precision matters, and any constraints or preferences they stated.
2. Key facts and decisions: technical details, commands, configuration and conclusions reached.
3. Files: each file read, created or changed, what was done to it, and any code that must be remembered exactly.
4. Problems: errors encountered and how they were resolved (or that they are unresolved).
5. Current state: what was being worked on at the very end.
6. Next steps: what remains to be done, in order, if the task is unfinished.

Write only the summary.`;

/**
 * Compact sectioned hand-off. Terse lines instead of prose, but nothing exact is dropped:
 * paths, numbers, identifiers, commands and error text are copied verbatim.
 */
const COMPACT_SUMMARY_INSTRUCTIONS = `Summarize the session above so work can continue from the summary alone. Use exactly these sections, terse lines, no prose paragraphs; omit an empty section. Copy exact values verbatim (paths, line numbers, names, numbers, commands, error text); never paraphrase them or invent anything.

GOAL: <user's request, quoting their key wording>
CONSTRAINTS:
- <preference or limit the user stated>
DECISIONS:
- <decision> — <why>
FILES:
- <path>: <read | created | changed: what; code to remember exactly>
ERRORS:
- <error> -> <fix, or UNRESOLVED>
STATE: <what was in progress at the very end>
NEXT:
1. <remaining step, in order>

Write only the summary.`;

/** First line of the request appended to the conversation when a summary shares the cached prefix. */
export const SUMMARY_REQUEST_HEAD = '[Compaction] Stop the task for a moment: do not call any tools.';

function summaryInstructions(compactFormat: boolean): string {
  return compactFormat ? COMPACT_SUMMARY_INSTRUCTIONS : PROSE_SUMMARY_INSTRUCTIONS;
}

/** Whether a request is a compaction summary (either method). Tests and scripted servers use it. */
export function isSummaryRequest(req: { tools: unknown[]; messages: Message[] }): boolean {
  if (req.tools.length === 0) return true;
  const last = req.messages.at(-1);
  return last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith(SUMMARY_REQUEST_HEAD);
}

/** Fit a transcript into a token budget by dropping the middle. */
export function fitTranscript(text: string, budgetTokens: number): string {
  const budgetChars = Math.max(2000, Math.floor(budgetTokens * 3.2));
  if (text.length <= budgetChars) return text;
  const head = Math.floor(budgetChars * 0.3);
  const tail = budgetChars - head;
  return `${text.slice(0, head)}\n\n[... middle of the session omitted to fit the context window ...]\n\n${text.slice(text.length - tail)}`;
}

/** The conversation's own request shape, so a summary can reuse its cached prefix. */
export interface SharedPrefix {
  system: string;
  tools: ToolSpec[];
  /** Estimated (calibrated) prompt tokens of the conversation as it would be sent now. */
  contextTokens: number;
}

export interface SummarizeOptions {
  /** Extra focus from the user: /compact <instructions>. */
  instructions?: string;
  signal?: AbortSignal;
  /**
   * When given, the summary is requested as one more turn of the conversation itself (same
   * system prompt, tools and messages, then a final user message with the instructions), so it
   * reads the conversation's prompt cache instead of re-sending a re-rendered transcript.
   */
  shared?: SharedPrefix;
  /** Use the compact sectioned format (default true). */
  compactFormat?: boolean;
  /** Send tool_choice none on the first shared attempt. Off by default: on Anthropic a tool_choice change invalidates the messages cache. */
  forceToolChoiceNone?: boolean;
}

export interface SummaryResult {
  summary: string;
  /** Usage of every request made, for the session totals. */
  usage: Usage[];
  /** How the summary was produced. */
  method: 'shared' | 'transcript';
}

/** Room kept free when a shared-prefix summary request is sized against the window. */
export const SHARED_SUMMARY_MARGIN = 0.05;

async function collect(
  client: ModelClient,
  req: Parameters<ModelClient['chat']>[0],
): Promise<{ text: string; calls: number; usage?: Usage }> {
  let text = '';
  let calls = 0;
  let usage: Usage | undefined;
  for await (const event of client.chat(req)) {
    if (event.type === 'text') text += event.text;
    else if (event.type === 'tool_call') calls++;
    else if (event.type === 'usage') usage = event.usage;
  }
  return { text: text.trim(), calls, usage };
}

function outputBudget(client: ModelClient): number {
  const window = client.profile.contextWindow;
  return Math.min(client.profile.maxOutputTokens, Math.max(1024, Math.floor(window / 5)));
}

/**
 * Whether the conversation plus the summary request plus room for the summary fits the window
 * with a margin. Compaction triggers before the window is full, so this usually holds; it does
 * not after a context-overflow error, and then the transcript method (which trims the middle) is used.
 */
export function sharedSummaryFits(client: ModelClient, shared: SharedPrefix, request: string): boolean {
  const window = client.profile.contextWindow;
  const needed = shared.contextTokens + estimateTokens(request) + 16 + outputBudget(client);
  return needed <= Math.floor(window * (1 - SHARED_SUMMARY_MARGIN));
}

export async function summarize(client: ModelClient, messages: Message[], opts: SummarizeOptions = {}): Promise<SummaryResult> {
  const usage: Usage[] = [];
  const compactFormat = opts.compactFormat ?? true;
  const instructions = summaryInstructions(compactFormat);
  const focus = opts.instructions?.trim() ? `\n\nThe user asked that the summary focus on: ${opts.instructions.trim()}` : '';
  const maxTokens = outputBudget(client);

  if (opts.shared && messages.length > 0) {
    const request = `${SUMMARY_REQUEST_HEAD} Your next reply replaces the conversation above.\n\n${instructions}${focus}`;
    if (sharedSummaryFits(client, opts.shared, request)) {
      const base = { system: opts.shared.system, tools: opts.shared.tools, messages: [...messages, { role: 'user' as const, content: request }], signal: opts.signal, maxTokens };
      try {
        let res = await collect(client, opts.forceToolChoiceNone ? { ...base, toolChoice: 'none' } : base);
        if (res.usage) usage.push(res.usage);
        // A model that reached for a tool instead of writing gets one more try with tools forbidden
        // (that request forgoes the messages cache on Anthropic, which is why it is not the first try).
        if (!res.text && res.calls > 0 && !opts.signal?.aborted && !opts.forceToolChoiceNone) {
          res = await collect(client, { ...base, toolChoice: 'none' });
          if (res.usage) usage.push(res.usage);
        }
        if (res.text) return { summary: res.text, usage, method: 'shared' };
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        // Fall through to the transcript method: it trims the middle and asks for no tools.
      }
    }
  }

  const window = client.profile.contextWindow;
  const promptBudget = window - maxTokens - estimateTokens(SUMMARY_SYSTEM) - estimateTokens(instructions) - 500;
  const transcript = fitTranscript(renderTranscript(messages, 1200), Math.max(1000, promptBudget));
  const prompt = `<session>\n${transcript}\n</session>\n\n${instructions}${focus}`;
  const res = await collect(client, { system: SUMMARY_SYSTEM, messages: [{ role: 'user', content: prompt }], tools: [], signal: opts.signal, maxTokens });
  if (res.usage) usage.push(res.usage);
  return { summary: res.text, usage, method: 'transcript' };
}

/**
 * Messages to keep verbatim after a summary: the most recent exchange, as long
 * as it starts at a real user message (so tool calls stay paired with their
 * results) and is small enough to be worth keeping.
 */
export function recentTail(messages: Message[], maxTokens: number): Message[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && !m.isMeta) {
      const tail = messages.slice(i);
      return messagesTokens(tail) <= maxTokens ? tail : [];
    }
  }
  return [];
}

export interface CarriedState {
  /** The task list, already rendered. */
  todos?: string;
  /** Files the model had read or edited whose contents are not re-attached, most recent last. */
  files?: string[];
  /** Recently used files small enough to give back in full. */
  attached?: { path: string; content: string }[];
  /** Instructions of skills invoked earlier in the session. */
  skills?: { name: string; content: string }[];
  /** The plan the user approved, if the session went through plan mode. */
  plan?: string;
  /** Context supplied by SessionStart hooks for the "compact" source. */
  hookContext?: string;
}

/** Token budgets for what is re-attached after compaction, scaled to the window. */
export function carryBudget(contextWindow: number): { perFile: number; files: number; perSkill: number; skills: number } {
  return {
    perFile: Math.min(5000, Math.floor(contextWindow * 0.06)),
    files: Math.min(25_000, Math.floor(contextWindow * 0.15)),
    perSkill: Math.min(5000, Math.floor(contextWindow * 0.06)),
    skills: Math.min(25_000, Math.floor(contextWindow * 0.12)),
  };
}

/** Skills that fit the budget: each cut to the per-skill limit, oldest dropped first. */
export function fitSkills(skills: { name: string; content: string }[], perSkill: number, total: number): { name: string; content: string }[] {
  const out: { name: string; content: string }[] = [];
  let used = 0;
  for (let i = skills.length - 1; i >= 0; i--) {
    const skill = skills[i]!;
    const maxChars = Math.floor(perSkill * 3.5);
    const content = skill.content.length > maxChars ? `${skill.content.slice(0, maxChars)}\n… [truncated]` : skill.content;
    const cost = estimateTokens(content);
    if (used + cost > total) break;
    used += cost;
    out.unshift({ name: skill.name, content });
  }
  return out;
}

export function summaryMessage(summary: string, hasTail: boolean, state: CarriedState = {}): Message {
  // The plan and the working set are restated exactly, not left to the summary to remember.
  const extras: string[] = [];
  if (state.plan) extras.push(`The plan the user approved:\n${state.plan.trim()}`);
  if (state.todos) extras.push(`Your task list at this point:\n${state.todos}`);
  for (const skill of state.skills ?? []) extras.push(`Skill "${skill.name}" (loaded earlier, still in effect):\n${skill.content.trim()}`);
  for (const file of state.attached ?? []) extras.push(`<file path="${file.path}" note="current content, re-attached after compaction">\n${file.content}\n</file>`);
  if (state.files?.length) extras.push(`Other files you had open (their contents are no longer in context; Read them again before relying on them): ${state.files.join(', ')}`);
  if (state.hookContext) extras.push(state.hookContext.trim());
  return {
    role: 'user',
    isMeta: true,
    content:
      'This session is continuing from an earlier conversation that was compacted to save context. Summary of what happened so far:\n\n' +
      summary.trim() +
      (extras.length ? `\n\n${extras.join('\n\n')}` : '') +
      (hasTail
        ? '\n\nThe most recent messages follow unchanged.'
        : '\n\nContinue the work from where it left off. Do not ask the user to repeat anything; files may need to be Read again before editing.'),
  };
}
