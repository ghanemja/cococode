import * as fs from 'node:fs';
import * as path from 'node:path';
import { doctorReport, kernelReport, openUrl } from './commands/builtin.ts';
import { Controller, type ControllerOptions } from './core/controller.ts';
import { parseAgentsJson, type AgentDefinition } from './config/extensions.ts';
import { displayPath } from './config/paths.ts';
import type { Settings, SettingsScope } from './config/settings.ts';
import { getByPath, loadSettings, parseSettingValue, prefixSharingEnabled, setByPath, settingsPath, updateSettingsFile } from './config/settings.ts';
import type { McpScope, McpServerConfig } from './mcp/config.ts';
import { addMcpServer, addMcpServerJson, loadMcpServers, mcpConfigPath, removeMcpServer } from './mcp/config.ts';
import { NO_SERVER_HELP, ProviderError, detectServers, rankModels } from './providers/index.ts';
import { findSession, listSessions } from './session/store.ts';
import { enableDebug } from './util/debug.ts';
import { PERMISSION_MODES, type ImagePart, type JsonSchema, type PermissionMode } from './types.ts';
import { structuredOutputPrompt } from './util/structured.ts';
import { c, formatBytes, formatCount, formatDuration, padEnd, plural, setColorEnabled } from './ui/ansi.ts';
import type { OutputFormat } from './ui/print.ts';
import { APP_NAME, IS_OPENCAD, VERSION } from './version.ts';

const HELP = `${APP_NAME} ${VERSION} - ${IS_OPENCAD ? 'the AI CAD agent: describe a part, get a checked, printable or machinable model' : 'a coding agent for local and hosted models'}

Usage:
  ${APP_NAME} [options] [prompt]        start an interactive session
  ${APP_NAME} -p [options] <prompt>     run one prompt and print the result
  cat file | ${APP_NAME} -p "explain"   piped input is added to the prompt

Options:
  -p, --print                      Run non-interactively and exit
  -c, --continue                   Continue the most recent conversation in this directory
  -r, --resume [id]                Resume a conversation by id, or pick one
  -m, --model <name>               Model to use (also: provider/model)
      --provider <name>            anthropic, openai, gemini, xai, mistral, deepseek, groq, openrouter,
                                   ollama, lmstudio, llamacpp, vllm, jan, or one from settings
      --cad                        CAD mode: design parts with a CAD kernel (build123d, OpenSCAD, ...)
      --view                       CAD mode: open the live 3D view with sliders in the browser
      --code                       Coding mode (the default for coco; opencad starts in CAD mode)
      --kernel <name>              CAD kernel: build123d, cadquery, smlibquery, openscad, or one from settings
      --base-url <url>             Any OpenAI-compatible endpoint, e.g. http://localhost:8080/v1
      --api-key <key>              API key for that endpoint, if it needs one
      --context <tokens>           Context window to use (default: detected, up to 32768)
      --max-output-tokens <n>      Output limit per response
      --tool-mode <mode>           auto, native or prompt (text tool protocol)
      --permission-mode <mode>     ${PERMISSION_MODES.join(', ')}
      --dangerously-skip-permissions   Never ask for approval (use only in a sandbox)
      --allowedTools <rules...>    Rules to allow, e.g. "Bash(npm test:*)" Edit
                                   (list flags take every following word: put the prompt first, or after --)
      --disallowedTools <rules...> Rules to deny, e.g. "Bash(rm:*)" WebFetch
      --tools <names...>           Limit the tools available to the model
      --add-dir <dirs...>          Extra directories the agent may work in
      --system-prompt <text>       Replace the built-in system prompt
      --system-prompt-file <file>  Same, read from a file
      --append-system-prompt <text>    Add to the system prompt
      --append-system-prompt-file <file>   Same, read from a file
      --fallback-model <names>     Models to try, in order, when the main model fails (comma-separated)
      --agent <name>               Run the session as this agent (its prompt, tools and model)
      --agents <json>              Define subagents for this session: {"name": {"description": "...", "prompt": "..."}}
      --effort <level>             Reasoning level for models that take one (low, medium, high) or on/off
  -n, --name <name>                Name the session so it can be resumed by name
      --session-id <uuid>          Use a specific session id
      --fork-session               With --resume/--continue: continue in a new session, leaving the original as it is
      --strict-mcp-config          Use only the MCP servers given with --mcp-config
      --bare                       Ignore memory files, hooks, MCP servers, skills, commands and custom agents
      --disable-slash-commands     Treat input starting with / as plain text
      --include-partial-messages   With stream-json: also emit text as it streams
      --debug [categories]         Log requests, responses and tool calls to stderr (api, tools)
      --debug-file <path>          Write that log to a file instead
      --output-format <fmt>        With -p: text (default), json or stream-json
      --max-turns <n>              With -p: stop after n model turns
      --json-schema <schema|file>  With -p: require the final answer to be JSON matching this schema
      --input-format <fmt>         With -p: text (default) or stream-json (one JSON user message per line on stdin)
      --image <files...>           With -p: attach images (vision models only)
      --mcp-config <files...>      Extra MCP server definitions (JSON files or strings)
      --settings <file|json>       Extra settings to load
      --setting-sources <list>     Settings files to read: user, project, local (comma-separated; default all)
      --no-session-persistence     Do not save a transcript
      --verbose                    Show full tool output
      --no-color                   Disable colours
  -v, --version                    Print the version
  -h, --help                       Show this help

Commands:
  ${APP_NAME} login [provider]          Save an API key (Anthropic, OpenAI, Gemini, ...); checked before it is saved
  ${APP_NAME} logout <provider>         Remove a saved key
  ${APP_NAME} keys                      Show which providers have a key
  ${APP_NAME} bench [--tasks a,b] [--repeat N] [--compare old.json] [--out file.json]
                                    Score a model at designing parts (uses --model, --kernel, ...);
                                    --oracle grades the reference solutions instead (no model needed)
  ${APP_NAME} models                    List models on running local servers
  ${APP_NAME} doctor [--probe]          Check the setup; --probe also tests the model with live tool calls
  ${APP_NAME} sessions                  List saved conversations for this directory
  ${APP_NAME} config [get|set|list]     Read or change settings
  ${APP_NAME} mcp [add|add-json|list|get|remove]   Manage MCP servers

Environment:
  COCO_MODEL, COCO_PROVIDER, COCO_BASE_URL, COCO_API_KEY, COCO_CONTEXT_WINDOW,
  COCO_CONFIG_DIR, OLLAMA_HOST, OPENAI_BASE_URL, OPENAI_API_KEY
`;

interface ParsedArgs {
  flags: Record<string, string | boolean | string[]>;
  positional: string[];
}

/** Flags that take one value, several values, or none. */
const VALUE_FLAGS = new Set([
  'model', 'provider', 'base-url', 'api-key', 'context', 'max-output-tokens', 'tool-mode', 'permission-mode',
  'system-prompt', 'system-prompt-file', 'append-system-prompt', 'output-format', 'max-turns', 'settings',
  'scope', 'transport', 'input-format', 'append-system-prompt-file', 'session-id', 'name', 'effort', 'fallback-model', 'agent', 'agents', 'setting-sources', 'json-schema',
  'debug-file', 'kernel', 'tasks', 'out', 'timeout', 'repeat', 'compare', 'python',
]);
const LIST_FLAGS = new Set(['allowedTools', 'allowed-tools', 'disallowedTools', 'disallowed-tools', 'tools', 'add-dir', 'mcp-config', 'env', 'header', 'image']);
const OPTIONAL_VALUE_FLAGS = new Set(['resume']);
const SHORT: Record<string, string> = { p: 'print', c: 'continue', r: 'resume', m: 'model', v: 'version', h: 'help', s: 'scope', e: 'env', t: 'transport', H: 'header', n: 'name' };

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: ParsedArgs['flags'] = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positional.push(arg);
      continue;
    }
    let name: string;
    let inline: string | undefined;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    } else {
      name = SHORT[arg.slice(1)] ?? arg.slice(1);
    }
    if (LIST_FLAGS.has(name)) {
      const values: string[] = inline !== undefined ? [inline] : [];
      // Path lists stop at the first argument that is not a path, so a prompt after them is not swallowed.
      const wantsPath = name === 'add-dir' || name === 'image';
      while (inline === undefined && i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
        if (wantsPath && values.length > 0 && !fs.existsSync(argv[i + 1]!)) break;
        values.push(argv[++i]!);
      }
      // "a,b c" and separate arguments are both accepted.
      const split = name === 'env' || name === 'header' || name === 'mcp-config' || name === 'image' || name === 'add-dir' ? values : values.flatMap(splitRules);
      flags[name] = [...((flags[name] as string[] | undefined) ?? []), ...split];
    } else if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new Error(`--${name} needs a value.`);
      flags[name] = value;
    } else if (OPTIONAL_VALUE_FLAGS.has(name)) {
      if (inline !== undefined) flags[name] = inline;
      // Only something shaped like a session id is taken as one; anything else is the prompt.
      // (A session name is given with an equals sign: --resume=my-feature.)
      else if (i + 1 < argv.length && /^[0-9a-f]{8}(-[0-9a-f-]*)?$/i.test(argv[i + 1]!)) flags[name] = argv[++i]!;
      else flags[name] = true;
    } else {
      flags[name] = inline ?? true;
    }
  }
  return { flags, positional };
}

/** Split "Bash(git log:*), Edit" on commas and spaces that are outside parentheses. */
export function splitRules(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === ' ') && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function list(flags: ParsedArgs['flags'], ...names: string[]): string[] | undefined {
  const values = names.flatMap((n) => (flags[n] as string[] | undefined) ?? []);
  return values.length ? values : undefined;
}

function str(flags: ParsedArgs['flags'], name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function settingsFromFlags(flags: ParsedArgs['flags']): Settings {
  const s: Settings = {};
  if (str(flags, 'model')) s.model = str(flags, 'model');
  if (flags.cad || flags.view || str(flags, 'kernel')) s.mode = 'cad';
  else if (flags.code) s.mode = 'code';
  else if (IS_OPENCAD) s.mode = 'cad';
  if (str(flags, 'kernel')) s.cad = { kernel: str(flags, 'kernel') };
  if (str(flags, 'provider')) s.provider = str(flags, 'provider');
  if (str(flags, 'base-url')) s.baseUrl = str(flags, 'base-url');
  if (str(flags, 'api-key')) s.apiKey = str(flags, 'api-key');
  const context = Number(str(flags, 'context'));
  if (str(flags, 'context')) {
    if (!(context >= 1024)) fail('--context must be a number of tokens (at least 1024).');
    s.contextWindow = context;
  }
  const maxOut = Number(str(flags, 'max-output-tokens'));
  if (str(flags, 'max-output-tokens')) {
    if (!(maxOut > 0)) fail('--max-output-tokens must be a positive number.');
    s.maxOutputTokens = maxOut;
  }
  const toolMode = str(flags, 'tool-mode');
  if (toolMode) {
    if (toolMode !== 'auto' && toolMode !== 'native' && toolMode !== 'prompt') fail('--tool-mode must be auto, native or prompt.');
    s.toolMode = toolMode;
  }
  let mode = str(flags, 'permission-mode') as PermissionMode | undefined;
  if ((mode as string) === 'manual') mode = 'default'; // Claude Code's name for the default mode
  if (mode && !PERMISSION_MODES.includes(mode)) fail(`--permission-mode must be one of: ${PERMISSION_MODES.join(', ')}.`);
  const effort = str(flags, 'effort');
  if (effort) s.thinking = effort === 'on' ? true : effort === 'off' || effort === 'none' ? false : effort;
  const fallback = str(flags, 'fallback-model');
  if (fallback) s.fallbackModel = fallback.split(',').map((m) => m.trim()).filter(Boolean);
  if (flags['dangerously-skip-permissions']) mode = 'bypassPermissions';
  if (mode) s.permissions = { defaultMode: mode };
  if (flags.verbose) s.verbose = true;
  return s;
}

// ---------------------------------------------------------------- subcommands

/** Read a secret: hidden typing on a terminal, else the first line of stdin (`echo $KEY | coco login openai`). */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let text = '';
    for await (const chunk of stdin) text += chunk.toString();
    return text.split('\n')[0]?.trim() ?? '';
  }
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    const done = (result: string) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      resolve(result);
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003') return done('');
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else if (ch >= ' ') {
          value += ch;
          if (value.length <= 40) process.stdout.write('•');
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function cmdLogin(providerArg?: string): Promise<number> {
  const { saveCheckedKey, findHosted, keyLines } = await import('./commands/login.ts');
  const { merged } = loadSettings({ projectRoot: process.cwd() });
  let name = providerArg;
  if (!name) {
    process.stdout.write(`${c.bold('Providers')}\n${keyLines(merged).join('\n')}\n\n`);
    if (!process.stdin.isTTY) return fail(`Name the provider: ${APP_NAME} login anthropic`);
    process.stdout.write('Provider (e.g. anthropic, openai, gemini): ');
    name = await new Promise<string>((resolve) => process.stdin.once('data', (d) => resolve(d.toString().trim())));
    process.stdin.pause();
  }
  const h = findHosted(merged, name);
  if (!h) return fail(`Unknown provider "${name}". Run "${APP_NAME} keys" for the list.`);
  const key = await readSecret(`${h.label} API key: `);
  const saved = await saveCheckedKey(merged, h.name, key, (line) => process.stdout.write(`${line}\n`));
  return saved ? 0 : 1;
}

async function cmdLogout(providerArg?: string): Promise<number> {
  if (!providerArg) return fail(`Name the provider: ${APP_NAME} logout openai`);
  const { forgetKey } = await import('./commands/login.ts');
  forgetKey(loadSettings({ projectRoot: process.cwd() }).merged, providerArg, (line) => process.stdout.write(`${line}\n`));
  return 0;
}

async function cmdBench(flags: ParsedArgs['flags']): Promise<number> {
  const bench = await import('./cad/bench.ts');
  const tasks = str(flags, 'tasks')?.split(',').map((t) => t.trim()).filter(Boolean);
  const timeout = Number(str(flags, 'timeout') ?? 600);
  const repeat = Math.max(1, Math.floor(Number(str(flags, 'repeat') ?? 1)) || 1);
  const progress = (line: string) => process.stderr.write(`${c.dim(line)}\n`);
  let previous;
  const compare = str(flags, 'compare');
  try {
    if (compare) previous = bench.loadRun(compare);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (flags.oracle) {
    const { merged } = loadSettings({ projectRoot: process.cwd() });
    const python = str(flags, 'python');
    const settings = python ? { ...merged, cad: { ...merged.cad, python } } : merged;
    let results;
    try {
      results = await bench.runOracle({ tasks, settings, timeoutMs: timeout * 1000, onProgress: progress });
    } catch (err) {
      return fail((err as Error).message);
    }
    process.stdout.write(`${bench.formatOracle(results)}\n`);
    if (previous) process.stdout.write(`\n${bench.compareRuns(previous, results, 'the oracle run')}\n`);
    const out = str(flags, 'out');
    if (out) bench.saveRun(out, { label: 'oracle', version: VERSION, at: new Date().toISOString(), oracle: true, results });
    return results.every(bench.oracleOk) ? 0 : 1;
  }
  const pass: string[] = [];
  for (const name of ['model', 'provider', 'base-url', 'api-key', 'kernel', 'context', 'effort']) {
    const v = str(flags, name);
    if (v) pass.push(`--${name}`, v);
  }
  let results;
  try {
    results = await bench.runBench({ agentArgs: pass, tasks, repeat, timeoutMs: timeout * 1000, onProgress: progress });
  } catch (err) {
    return fail((err as Error).message);
  }
  // COCO_PREFIX_SHARING=0 runs the agents without the shared cached prefix, for an A/B comparison.
  const label = [str(flags, 'model') ?? 'default model', str(flags, 'kernel'), `prefix sharing ${prefixSharingEnabled() ? 'on' : 'off'}`].filter(Boolean).join(' · ');
  process.stdout.write(`${bench.formatBench(results, label)}\n`);
  if (previous) process.stdout.write(`\n${bench.compareRuns(previous, results)}\n`);
  // Saved for --compare: where --out says, else bench/results/<time>-<model>.json.
  const model = str(flags, 'model') ?? results.find((r) => r.model)?.model ?? 'default';
  const out = str(flags, 'out') ?? bench.resultsFile(model);
  try {
    bench.saveRun(out, { label, model, version: VERSION, at: new Date().toISOString(), repeat, results });
    if (!str(flags, 'out')) process.stderr.write(`${c.dim(`Saved to ${out}`)}\n`);
  } catch (err) {
    process.stderr.write(`Could not save the results to ${out}: ${(err as Error).message}\n`);
  }
  return results.every((r) => r.passed) ? 0 : 1;
}

async function cmdKeys(): Promise<number> {
  const { keyLines } = await import('./commands/login.ts');
  process.stdout.write(`${c.bold('API keys')}\n${keyLines(loadSettings({ projectRoot: process.cwd() }).merged).join('\n')}\n`);
  return 0;
}

async function cmdModels(): Promise<number> {
  const { merged } = loadSettings({ projectRoot: process.cwd() });
  const servers = await detectServers(merged, 1500);
  if (servers.length === 0) {
    process.stdout.write(`${NO_SERVER_HELP}\n`);
    return 1;
  }
  for (const server of servers) {
    process.stdout.write(`${c.bold(server.name)} ${c.dim(server.config.baseUrl)}\n`);
    const models = rankModels(server.models);
    if (models.length === 0) process.stdout.write(c.dim('  (no chat models)\n'));
    for (const m of models) {
      const details = [m.parameterSize, m.quantization, m.sizeBytes ? formatBytes(m.sizeBytes) : '', m.contextLength ? `${formatCount(m.contextLength)} ctx` : '', m.loaded ? c.green('loaded') : '']
        .filter(Boolean)
        .join(' · ');
      process.stdout.write(`  ${padEnd(m.id, 42)} ${c.dim(details)}\n`);
    }
  }
  process.stdout.write(c.dim(`\nUse one with: ${APP_NAME} --model <name>\n`));
  return 0;
}

function cmdSessions(): number {
  const sessions = listSessions(process.cwd(), 30);
  if (sessions.length === 0) {
    process.stdout.write('No saved conversations for this directory.\n');
    return 0;
  }
  for (const s of sessions) {
    const label = s.title ? `${c.bold(s.title)} ${c.dim('·')} ${s.firstPrompt.slice(0, 50)}` : s.firstPrompt.slice(0, 70);
    process.stdout.write(`${c.cyan(s.id)}  ${c.dim(padEnd(`${formatDuration(Date.now() - s.modifiedAt.getTime())} ago`, 12))} ${label}\n`);
  }
  process.stdout.write(c.dim(`\nResume one with: ${APP_NAME} --resume <id>\n`));
  return 0;
}

function parseScope(value: string | undefined, fallback: SettingsScope): SettingsScope {
  if (!value) return fallback;
  if (value === 'user' || value === 'project' || value === 'local') return value;
  return fail('--scope must be user, project or local.');
}

function cmdConfig(args: ParsedArgs): number {
  const [verb, key, ...rest] = args.positional;
  const cwd = process.cwd();
  if (verb === 'set') {
    if (!key || rest.length === 0) fail(`Usage: ${APP_NAME} config set <key> <value> [--scope user|project|local]`);
    const scope = parseScope(str(args.flags, 'scope'), 'user');
    const value = parseSettingValue(rest.join(' '));
    let file: string;
    try {
      file = updateSettingsFile(scope, cwd, (s) => setByPath(s as Record<string, unknown>, key!, value));
    } catch (err) {
      return fail(`Could not set ${key}: ${(err as Error).message}`);
    }
    process.stdout.write(`Set ${key} = ${JSON.stringify(value)} in ${file}\n`);
    return 0;
  }
  if (verb === 'unset') {
    if (!key) fail(`Usage: ${APP_NAME} config unset <key> [--scope user|project|local]`);
    const scope = parseScope(str(args.flags, 'scope'), 'user');
    let file: string;
    try {
      file = updateSettingsFile(scope, cwd, (s) => setByPath(s as Record<string, unknown>, key!, undefined));
    } catch (err) {
      return fail(`Could not unset ${key}: ${(err as Error).message}`);
    }
    process.stdout.write(`Removed ${key} from ${file}\n`);
    return 0;
  }
  const loaded = loadSettings({ projectRoot: cwd });
  if (verb === 'get') {
    if (!key) fail(`Usage: ${APP_NAME} config get <key>`);
    const value = getByPath(loaded.merged, key!);
    process.stdout.write(`${value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
    return value === undefined ? 1 : 0;
  }
  process.stdout.write(`${JSON.stringify(loaded.merged, null, 2)}\n\n`);
  for (const scope of ['user', 'project', 'local'] as const) {
    const file = settingsPath(scope, cwd);
    process.stdout.write(c.dim(`${padEnd(scope, 8)} ${file}${fs.existsSync(file) ? '' : ' (not created)'}\n`));
  }
  for (const e of loaded.errors) process.stderr.write(`${c.red(e)}\n`);
  return 0;
}

async function cmdMcp(args: ParsedArgs): Promise<number> {
  const [verb, name, ...rest] = args.positional;
  const cwd = process.cwd();
  if (verb === 'add') {
    if (!name) fail(`Usage: ${APP_NAME} mcp add <name> [--scope user|project|local] [-e KEY=value] -- <command> [args...]\n       ${APP_NAME} mcp add --transport http <name> <url> [-H "Header: value"]`);
    const scope = parseScope(str(args.flags, 'scope'), 'local') as McpScope;
    const transport = str(args.flags, 'transport') ?? (/^https?:\/\//.test(rest[0] ?? '') ? 'http' : 'stdio');
    let config: McpServerConfig;
    if (transport === 'http' || transport === 'sse') {
      if (!rest[0]) fail('A URL is required for http and sse servers.');
      const headers: Record<string, string> = {};
      for (const h of list(args.flags, 'header') ?? []) {
        const idx = h.indexOf(':');
        if (idx > 0) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
      }
      config = { type: transport, url: rest[0]!, ...(Object.keys(headers).length ? { headers } : {}) };
    } else {
      if (!rest[0]) fail('A command is required. Put it after "--", for example: coco mcp add files -- npx -y @modelcontextprotocol/server-filesystem .');
      const env: Record<string, string> = {};
      for (const e of list(args.flags, 'env') ?? []) {
        const idx = e.indexOf('=');
        if (idx > 0) env[e.slice(0, idx)] = e.slice(idx + 1);
      }
      config = { command: rest[0]!, args: rest.slice(1), ...(Object.keys(env).length ? { env } : {}) };
    }
    const file = addMcpServer(scope, cwd, name!, config);
    process.stdout.write(`Added MCP server "${name}" (${scope}) to ${file}\n`);
    return 0;
  }
  if (verb === 'add-json') {
    if (!name || !rest[0]) fail(`Usage: ${APP_NAME} mcp add-json <name> '<json>' [--scope user|project|local]`);
    const scope = parseScope(str(args.flags, 'scope'), 'local') as McpScope;
    const added = addMcpServerJson(scope, cwd, name!, rest.join(' '));
    if (added.error) fail(added.error);
    process.stdout.write(`Added MCP server "${name}" (${scope}) to ${added.file}\n`);
    return 0;
  }
  if (verb === 'remove' || verb === 'rm') {
    if (!name) fail(`Usage: ${APP_NAME} mcp remove <name> [--scope user|project|local]`);
    const scope = str(args.flags, 'scope') ? (parseScope(str(args.flags, 'scope'), 'local') as McpScope) : undefined;
    const removed = removeMcpServer(cwd, name!, scope);
    process.stdout.write(removed ? `Removed MCP server "${name}" (${removed}).\n` : `No MCP server named "${name}".\n`);
    return removed ? 0 : 1;
  }
  const { merged } = loadSettings({ projectRoot: cwd });
  const { servers, errors } = loadMcpServers(cwd, { inline: merged.mcpServers });
  const off = new Set(merged.disabledMcpServers ?? []);
  for (const e of errors) process.stderr.write(`${c.yellow(e)}\n`);
  if (verb === 'get') {
    const server = servers.find((s) => s.name === name);
    if (!server) fail(`No MCP server named "${name}".`);
    process.stdout.write(`${JSON.stringify({ name: server!.name, scope: server!.scope, ...server!.config }, null, 2)}\n`);
    return 0;
  }
  if (servers.length === 0) {
    process.stdout.write(`No MCP servers configured.\nAdd one with: ${APP_NAME} mcp add <name> -- <command> [args...]\n`);
    for (const scope of ['user', 'project', 'local'] as const) process.stdout.write(c.dim(`${padEnd(scope, 8)} ${mcpConfigPath(scope, cwd)}\n`));
    return 0;
  }
  for (const s of servers) {
    const target = 'url' in s.config ? `${s.config.type} ${s.config.url}` : `${s.config.command} ${(s.config.args ?? []).join(' ')}`;
    process.stdout.write(`${padEnd(s.name, 20)} ${c.dim(padEnd(s.scope, 9))} ${target}${off.has(s.name) ? c.dim('  (disabled)') : ''}\n`);
  }
  return 0;
}

function loadImages(files: string[]): ImagePart[] {
  const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
  return files.map((f) => {
    const type = types[path.extname(f).toLowerCase()];
    if (!type) fail(`Unsupported image type: ${f}`);
    return { type: 'image' as const, mediaType: type!, data: fs.readFileSync(f).toString('base64') };
  });
}

// ------------------------------------------------------------------------ main

export async function main(argv: string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    return fail((err as Error).message);
  }
  const { flags, positional } = args;
  if (flags['no-color']) setColorEnabled(false);
  if (flags.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const sub = positional[0];
  if (sub === 'login') return cmdLogin(positional[1]);
  if (sub === 'logout') return cmdLogout(positional[1]);
  if (sub === 'keys') return cmdKeys();
  if (sub === 'bench') return cmdBench(flags);
  if (sub === 'models') return cmdModels();
  if (sub === 'sessions') return cmdSessions();
  if (sub === 'config') return cmdConfig({ flags, positional: positional.slice(1) });
  if (sub === 'mcp') return cmdMcp({ flags, positional: positional.slice(1) });

  const headless = Boolean(flags.print) || sub === 'doctor';
  const piped = !process.stdin.isTTY;
  const interactive = !headless && process.stdin.isTTY && process.stdout.isTTY;

  let systemPrompt = str(flags, 'system-prompt');
  const promptFile = str(flags, 'system-prompt-file');
  if (promptFile) {
    try {
      systemPrompt = fs.readFileSync(promptFile, 'utf8');
    } catch (err) {
      return fail(`Could not read --system-prompt-file: ${(err as Error).message}`);
    }
  }
  const maxTurns = str(flags, 'max-turns') ? Number(str(flags, 'max-turns')) : undefined;
  if (maxTurns !== undefined && !(maxTurns > 0)) return fail('--max-turns must be a positive number.');

  let appendSystemPrompt = str(flags, 'append-system-prompt');
  const appendFile = str(flags, 'append-system-prompt-file');
  if (appendFile) {
    try {
      appendSystemPrompt = [appendSystemPrompt, fs.readFileSync(appendFile, 'utf8')].filter(Boolean).join('\n\n');
    } catch (err) {
      return fail(`Could not read --append-system-prompt-file: ${(err as Error).message}`);
    }
  }
  let settingSources: ('user' | 'project' | 'local')[] | undefined;
  const sourcesFlag = str(flags, 'setting-sources');
  if (sourcesFlag !== undefined) {
    const names = sourcesFlag.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = names.filter((n) => !['user', 'project', 'local'].includes(n));
    if (bad.length) return fail(`--setting-sources takes user, project and local (got "${bad.join(', ')}").`);
    settingSources = names as ('user' | 'project' | 'local')[];
  }
  let jsonSchema: JsonSchema | undefined;
  const schemaFlag = str(flags, 'json-schema');
  if (schemaFlag) {
    try {
      const text = schemaFlag.trim().startsWith('{') ? schemaFlag : fs.readFileSync(path.resolve(schemaFlag), 'utf8');
      jsonSchema = JSON.parse(text) as JsonSchema;
      if (typeof jsonSchema !== 'object' || jsonSchema === null || Array.isArray(jsonSchema)) throw new Error('it must be a JSON object');
    } catch (err) {
      return fail(`--json-schema: ${(err as Error).message}`);
    }
    appendSystemPrompt = [appendSystemPrompt, structuredOutputPrompt(jsonSchema)].filter(Boolean).join('\n\n');
  }
  const inputFormat = str(flags, 'input-format') ?? 'text';
  if (!['text', 'stream-json'].includes(inputFormat)) return fail('--input-format must be text or stream-json.');
  let extraAgents: AgentDefinition[] | undefined;
  const agentsJson = str(flags, 'agents');
  if (agentsJson) {
    const parsed = parseAgentsJson(agentsJson);
    if (parsed.error) return fail(`--agents: ${parsed.error}`);
    extraAgents = parsed.agents;
  }
  const sessionId = str(flags, 'session-id');
  if (sessionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return fail('--session-id must be a UUID, for example 123e4567-e89b-12d3-a456-426614174000.');
  }
  if (flags.debug || str(flags, 'debug-file')) {
    const file = enableDebug(str(flags, 'debug-file'), typeof flags.debug === 'string' ? flags.debug : undefined);
    if (file) process.stderr.write(c.dim(`Debug log: ${file}\n`));
  }

  const options: ControllerOptions = {
    cwd: process.cwd(),
    overrides: settingsFromFlags(flags),
    extraSettings: str(flags, 'settings'),
    allowedTools: list(flags, 'allowedTools', 'allowed-tools'),
    disallowedTools: list(flags, 'disallowedTools', 'disallowed-tools'),
    toolFilter: list(flags, 'tools'),
    addDirs: list(flags, 'add-dir'),
    mcpConfigFiles: list(flags, 'mcp-config'),
    systemPrompt,
    appendSystemPrompt,
    maxTurns,
    persist: !flags['no-session-persistence'],
    interactive,
    sessionId,
    sessionName: str(flags, 'name'),
    bare: Boolean(flags.bare || flags['safe-mode']),
    strictMcp: Boolean(flags['strict-mcp-config']),
    extraAgents,
    agent: str(flags, 'agent'),
    settingSources,
  };

  let ctl: Controller;
  try {
    ctl = new Controller(options);
  } catch (err) {
    return fail((err as Error).message);
  }

  // Work out which earlier session, if any, to load.
  let resumed = false;
  const fork = Boolean(flags['fork-session']);
  const resumeFlag = flags.resume;
  if (typeof resumeFlag === 'string') {
    const found = findSession(ctl.session.projectRoot, resumeFlag);
    if (!found) return fail(`No session matching "${resumeFlag}" in this directory. Run "${APP_NAME} sessions" to list them.`);
    ctl.resume(found, { fork });
    resumed = true;
  } else if (flags.continue || (resumeFlag === true && !interactive)) {
    const latest = listSessions(ctl.session.projectRoot, 1)[0];
    if (latest) {
      ctl.resume(latest, { fork });
      resumed = true;
    } else if (flags.continue) {
      process.stderr.write(c.dim('No earlier conversation here; starting a new one.\n'));
    }
  }

  if (sub === 'doctor') {
    try {
      await ctl.connect();
      await ctl.connectMcp();
    } catch (err) {
      process.stdout.write(`${c.bold(`${APP_NAME} doctor`)}\n  ${c.red('✗')} ${(err as Error).message.split('\n').join('\n    ')}\n`);
      // The kernels do not depend on the model: check them anyway.
      if (ctl.settings.mode === 'cad') process.stdout.write(`\n${(await kernelReport(ctl.settings)).join('\n')}\n`);
      return 1;
    }
    process.stdout.write(`${(await doctorReport(ctl)).join('\n')}\n`);
    let healthy = true;
    if (flags.probe) {
      process.stdout.write(`\n${c.bold('Model check')} ${c.dim('(three small requests)')}\n`);
      const { probeModel } = await import('./commands/probe.ts');
      const result = await probeModel(ctl);
      process.stdout.write(`${result.lines.join('\n')}\n`);
      healthy = result.ok;
    }
    await ctl.shutdown();
    return healthy ? 0 : 1;
  }

  const promptArg = positional.join(' ').trim();

  if (!interactive) {
    const streamInput = inputFormat === 'stream-json';
    const stdinText = piped && !streamInput ? (await readStdin()).trim() : '';
    let prompt = promptArg;
    if (stdinText) prompt = prompt ? `${prompt}\n\n<stdin>\n${stdinText}\n</stdin>` : stdinText;
    if (!prompt && !streamInput) return fail(`No prompt given. Usage: ${APP_NAME} -p "your prompt"   (or run ${APP_NAME} in a terminal for an interactive session)`);
    const format = (str(flags, 'output-format') ?? 'text') as OutputFormat;
    if (!['text', 'json', 'stream-json'].includes(format)) return fail('--output-format must be text, json or stream-json.');
    if (streamInput && format !== 'stream-json') return fail('--input-format stream-json needs --output-format stream-json.');
    if (format !== 'text') setColorEnabled(false);
    try {
      await ctl.connect();
    } catch (err) {
      return fail(err instanceof ProviderError ? err.message : `Could not start: ${(err as Error).message}`);
    }
    for (const e of ctl.loaded.errors) process.stderr.write(`${c.red(`Settings error: ${e}`)}\n`);
    for (const note of ctl.client.profile.notes) process.stderr.write(`${c.yellow(`! ${note}`)}\n`);
    await ctl.connectMcp();
    for (const s of (ctl.mcp?.status() ?? []).filter((x) => x.status === 'failed')) process.stderr.write(`${c.yellow(`MCP server "${s.name}" failed: ${s.error ?? ''}`)}\n`);
    await ctl.runSessionHook('SessionStart', { source: resumed ? 'resume' : 'startup' }, resumed ? 'resume' : 'startup');
    if (flags.view) {
      const url = await ctl.startViewer();
      process.stderr.write(`${c.dim('Live view:')} ${c.cyan(url)}\n`);
      openUrl(url);
    }
    const { runPrint, streamJsonPrompts } = await import('./ui/print.ts');
    const images = list(flags, 'image') ?? [];
    const code = await runPrint(ctl, {
      prompt,
      input: streamInput ? streamJsonPrompts(process.stdin) : undefined,
      jsonSchema,
      format,
      verbose: Boolean(flags.verbose),
      images: images.length ? loadImages(images) : undefined,
      includePartial: Boolean(flags['include-partial-messages']),
      disableSlashCommands: Boolean(flags['disable-slash-commands']),
    });
    if (flags.view && ctl.viewer?.running && process.stdin.isTTY) {
      // Keep the view open to play with the sliders until the user is done.
      process.stderr.write(`${c.dim('The live view stays open: press ctrl+c to stop.')}\n`);
      await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
    }
    await ctl.shutdown();
    return code;
  }

  if (flags.view) {
    try {
      openUrl(await ctl.startViewer());
    } catch (err) {
      process.stderr.write(`${c.yellow((err as Error).message)}\n`);
    }
  }
  const { App } = await import('./ui/app.ts');
  const app = new App(ctl);
  app.disableSlashCommands = Boolean(flags['disable-slash-commands']);
  let showHistory = resumed;
  if (resumeFlag === true && !resumed) {
    // `--resume` with no id: the picker opens once the UI is up.
    return app.run({ initialPrompt: '/resume', showHistory: false });
  }
  if (resumed && promptArg === '') showHistory = true;
  return app.run({ initialPrompt: promptArg || undefined, showHistory });
}

export { displayPath, plural };
