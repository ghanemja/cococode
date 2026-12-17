import { APP_NAME } from '../version.ts';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import type { PermissionMode } from '../types.ts';

export interface EnvInfo {
  cwd: string;
  projectRoot: string;
  additionalDirs: string[];
  model: string;
  isGit: boolean;
  gitBranch?: string;
  gitStatus?: string;
  recentCommits?: string;
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return res.status === 0 ? res.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Snapshot of the repository taken once at session start. */
export function gatherEnv(cwd: string, projectRoot: string, additionalDirs: string[], model: string): EnvInfo {
  const info: EnvInfo = { cwd, projectRoot, additionalDirs, model, isGit: false };
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true') {
    info.isGit = true;
    info.gitBranch = git(cwd, ['branch', '--show-current']) || undefined;
    const status = git(cwd, ['status', '--short']);
    if (status) {
      const lines = status.split('\n');
      info.gitStatus = lines.length > 15 ? `${lines.slice(0, 15).join('\n')}\n… (${lines.length - 15} more)` : status;
    }
    info.recentCommits = git(cwd, ['log', '--oneline', '-n', '3']);
  }
  return info;
}

export function renderEnv(env: EnvInfo): string {
  const lines = [
    '# Environment',
    `Working directory: ${env.cwd}`,
    ...(env.additionalDirs.length ? [`Additional directories: ${env.additionalDirs.join(', ')}`] : []),
    `Platform: ${process.platform} (${os.release()})`,
    `Date: ${new Date().toISOString().slice(0, 10)}`,
    `Model: ${env.model}`,
    `Git repository: ${env.isGit ? `yes${env.gitBranch ? `, branch ${env.gitBranch}` : ''}` : 'no'}`,
  ];
  if (env.isGit) {
    lines.push(`Git status at session start: ${env.gitStatus ? `\n${env.gitStatus}` : 'clean'}`);
    if (env.recentCommits) lines.push(`Recent commits:\n${env.recentCommits}`);
  }
  return lines.join('\n');
}

const BASE_PROMPT = `You are ${APP_NAME}, a coding agent running in the user's terminal. You work directly in their project: you read and edit files, run commands and check the results using the tools provided.

# How to work
- Act instead of describing. When a task needs a file changed or a command run, call the tool. Never say you did something unless a tool call did it, and never invent file contents or command output.
- Look before you change anything. Read the relevant files first, and find things with Glob and Grep instead of guessing paths.
- Make the smallest change that fully solves the task, in the style of the surrounding code. Do not add features, files or comments that were not asked for.
- After changing code, verify it: run the tests, the build or the linter if the project has them. When something fails, read the error and fix the cause.
- When a tool call fails, read the message and change your approach. Do not repeat the same call unchanged.
- For work with several steps, keep a task list with TodoWrite and update it as you go.
- Stop when the task is done. If you are blocked, or the request is ambiguous in a way that changes what you would build, ask a short question.

# Tools
- Use Read, Edit and Write for files, Glob and Grep to search, and Bash for everything else (git, tests, builds, package managers).
- A file must be Read before you Edit or overwrite it. Edit needs old_string to match the file exactly; copy it from the Read output without the line-number prefix.
- Paths may be absolute or relative to the working directory.
- Call several tools in one reply when they do not depend on each other.
- Do not run destructive commands (deleting outside the project, force-pushing, rewriting git history) unless the user asked for exactly that. Commit only when asked.
- If the user denies a tool call, do not retry it; adjust or ask what they would prefer.

# Communication
- Be concise and direct. Output is shown in a terminal and rendered as Markdown.
- Refer to code as path:line.
- When you finish, say briefly what you changed and how you verified it. If you could not verify something, say so plainly.`;

const SUBAGENT_RULES = `# Rules
- Use the tools to do the work; never claim results you did not get from a tool.
- Paths may be absolute or relative to the working directory. A file must be Read before it is edited.
- When a tool call fails, read the message and change your approach.
- Your final message is returned to the caller as the result. Make it complete and self-contained.`;

/**
 * The compact hand-off a subagent ends with. Structured lines are cheaper for the caller to
 * read (they land in its context and are re-sent on every later turn) and easier to act on.
 */
export const SUBAGENT_REPORT_FORMAT = `Your final message is returned to the caller as the result. End with this compact report and nothing else (no preamble; keep exact paths, numbers and commands):
STATUS: done | partial | blocked
RESULT: <the answer or outcome, one line>
FINDINGS:
- <fact> (path:line)
CHANGED: <files you changed, or none>
OPEN: <what is unresolved, or none>`;

function subagentRules(compactReport: boolean): string {
  if (!compactReport) return SUBAGENT_RULES;
  return SUBAGENT_RULES.replace(/- Your final message is returned[^\n]*$/, `- ${SUBAGENT_REPORT_FORMAT}`);
}

export interface PromptParts {
  env: EnvInfo;
  /** Rendered memory files (COCO.md and friends). */
  memory?: string;
  mode: PermissionMode;
  outputStyle?: string;
  skills?: { name: string; description: string }[];
  agents?: { name: string; description: string }[];
  mcpInstructions?: { server: string; text: string }[];
  /** Names of tools that exist but are not loaded, with how to load them. */
  deferredTools?: string;
  /** The built-in prompt for the session's mode (CAD mode has its own). Defaults to the coding prompt. */
  base?: string;
  /** Replaces the built-in prompt (--system-prompt). */
  override?: string;
  /** Appended after everything else (--append-system-prompt). */
  append?: string;
}

export const PLAN_MODE_PROMPT = `# Plan mode is active
The user wants a plan before any changes are made. You may only read and research: do not edit files or run commands that change state. Investigate until you understand what needs to happen, then call ExitPlanMode with a concise plan (what will change, in which files, and how it will be verified) and wait for approval.`;

export function buildSystemPrompt(parts: PromptParts): string {
  const sections: string[] = [parts.override?.trim() || parts.base?.trim() || BASE_PROMPT];
  if (parts.outputStyle?.trim()) sections.push(parts.outputStyle.trim());
  if (parts.mode === 'plan') sections.push(PLAN_MODE_PROMPT);
  if (parts.agents?.length) {
    sections.push(['# Subagents', 'Available subagent_type values for the Agent tool:', ...parts.agents.map((a) => `- ${a.name}: ${a.description}`)].join('\n'));
  }
  if (parts.skills?.length) {
    sections.push(
      ['# Skills', 'Load one with the Skill tool when it matches the task:', ...parts.skills.map((s) => `- ${s.name}: ${s.description}`)].join('\n'),
    );
  }
  for (const mcp of parts.mcpInstructions ?? []) {
    if (mcp.text.trim()) sections.push(`# Instructions from MCP server "${mcp.server}"\n${mcp.text.trim().slice(0, 2000)}`);
  }
  if (parts.deferredTools?.trim()) sections.push(parts.deferredTools.trim());
  sections.push(renderEnv(parts.env));
  if (parts.memory?.trim()) sections.push(parts.memory.trim());
  if (parts.append?.trim()) sections.push(parts.append.trim());
  return sections.join('\n\n');
}

export function buildSubagentPrompt(agentPrompt: string, env: EnvInfo, memory?: string, compactReport = true): string {
  return [agentPrompt.trim(), subagentRules(compactReport), renderEnv(env), memory?.trim()].filter(Boolean).join('\n\n');
}

export interface SubagentBriefParts {
  /** The agent definition's prompt. */
  agentPrompt: string;
  /** Tools the subagent may use (enforced when a call is made). */
  tools: string[];
  /** Skills preloaded by the agent definition, already rendered. */
  skills?: string[];
  /** Context from SubagentStart hooks. */
  context?: string;
  /** The task the caller wrote. */
  task: string;
  compactReport?: boolean;
}

/**
 * The first message of a subagent that shares its parent's cached prompt prefix: it is sent the
 * parent's exact tool definitions and system prompt (so those are read from the cache), and
 * everything that makes it a subagent comes here instead. The fixed part goes first so that
 * subagents of the same type also share it.
 */
export function buildSubagentBrief(parts: SubagentBriefParts): string {
  const sections = [
    '<subagent-instructions>',
    'You are now running as a subagent on one delegated task, not as the main agent. Where these instructions differ from the system prompt, these win. ' +
      'You cannot see the conversation that started you, and you cannot ask the user anything: the task below is all you know.',
    parts.agentPrompt.trim(),
    subagentRules(parts.compactReport ?? true),
    `# Tools\nYou may use only these tools: ${parts.tools.join(', ') || '(none)'}. Other tools in your tool list are not available to you and calls to them fail.`,
    ...(parts.skills ?? []),
    parts.context?.trim() ?? '',
    '</subagent-instructions>',
    `# Task\n${parts.task.trim()}`,
  ];
  return sections.filter(Boolean).join('\n\n');
}
