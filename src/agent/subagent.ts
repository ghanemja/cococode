/**
 * How a subagent's requests are built.
 *
 * Prompt caching is a prefix match over tools -> system -> messages. A subagent with its own
 * system prompt and a filtered tool list shares nothing with the main conversation's cache, so
 * every subagent request pays for its whole prompt. When the subagent runs on the same model
 * (caches are per model), it is instead sent the main conversation's exact tool definitions and
 * system prompt, which are read from the cache, and everything that makes it this particular
 * subagent (its definition's prompt, the tools it may use, preloaded skills, its task) goes in
 * its first message. Its tool limits are then enforced when a call is made (AgentDeps.allowedTools).
 */
import { compactHandoffsEnabled, prefixSharingEnabled, type Settings } from '../config/settings.ts';
import type { Tool } from '../tools/types.ts';
import { buildSubagentBrief, buildSubagentPrompt, type EnvInfo } from './systemPrompt.ts';

export interface SubagentSetupInput {
  settings: Settings;
  /** The subagent runs on the session's model (and provider). */
  sameModel: boolean;
  agentPrompt: string;
  /** The definition asks for project memory to be left out. */
  omitMemory?: boolean;
  memory: string;
  env: EnvInfo;
  /** The tools the subagent may use, after its definition's limits. */
  tools: Tool[];
  /** What the main conversation is sent, evaluated per request. */
  parentTools: () => Tool[];
  parentSystem: () => string;
  /** Preloaded skills, rendered. */
  skills: string[];
  /** SubagentStart hook context. */
  context: string;
  task: string;
}

export interface SubagentSetup {
  /** Whether the main conversation's prefix is shared. */
  shared: boolean;
  tools: () => Tool[];
  system: () => string;
  /** Set when the tool definitions sent are wider than what the subagent may run. */
  allowedTools?: ReadonlySet<string>;
  firstMessage: string;
}

export function subagentSetup(input: SubagentSetupInput): SubagentSetup {
  const compactReport = compactHandoffsEnabled(input.settings);
  const parentNames = new Set(input.parentTools().map((t) => t.name));
  const shared =
    input.sameModel &&
    prefixSharingEnabled(input.settings) &&
    // The shared system prompt carries the memory files: an agent that must not see them keeps its own prompt.
    !(input.omitMemory && input.memory.trim()) &&
    // Every tool the subagent may use must be among the definitions it is sent.
    input.tools.every((t) => parentNames.has(t.name));

  if (shared) {
    const names = input.tools.map((t) => t.name);
    return {
      shared,
      tools: input.parentTools,
      system: input.parentSystem,
      allowedTools: new Set(names),
      firstMessage: buildSubagentBrief({ agentPrompt: input.agentPrompt, tools: names, skills: input.skills, context: input.context, task: input.task, compactReport }),
    };
  }
  const system = [buildSubagentPrompt(input.agentPrompt, input.env, input.omitMemory ? '' : input.memory, compactReport), ...input.skills, input.context]
    .filter(Boolean)
    .join('\n\n');
  const tools = input.tools;
  return { shared, tools: () => tools, system: () => system, firstMessage: input.task };
}
