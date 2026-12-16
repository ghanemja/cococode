/**
 * opencad bench: how well a model designs parts. Each task (bench/tasks.json) is a prompt and a spec.
 * The agent gets a fresh folder with the spec, designs and builds the part headless, and then the
 * bench checks the last build against the spec itself: a model's own claims are not counted.
 *
 *   opencad bench --model claude-haiku-5-5 [--kernel build123d] [--tasks plate,spacer] [--out results.json]
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { meshFromStl } from './mesh.ts';
import { parseSpec, runChecks, type CheckResult, type PartSpec } from './spec.ts';
import type { BuildRecord } from './tools.ts';

export interface BenchTask {
  id: string;
  prompt: string;
  spec: PartSpec;
}

export interface TaskResult {
  id: string;
  passed: boolean;
  checks: CheckResult[];
  /** Why there is nothing to check (no build, the agent failed, timeout). */
  error?: string;
  kernel?: string;
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
  seconds: number;
  /** The agent's last message, shortened. */
  answer?: string;
}

export interface BenchOptions {
  /** Arguments passed to each agent run: --model, --provider, --base-url, --kernel, ... */
  agentArgs: string[];
  tasks?: string[];
  timeoutMs?: number;
  /** Environment for the agent runs. */
  env?: NodeJS.ProcessEnv;
  onProgress?: (line: string) => void;
}

export function benchTasks(): BenchTask[] {
  const file = fileURLToPath(new URL('../../bench/tasks.json', import.meta.url));
  return JSON.parse(fs.readFileSync(file, 'utf8')) as BenchTask[];
}

const CLI = fileURLToPath(new URL('../../bin/coco.js', import.meta.url));

function runAgent(dir: string, prompt: string, opts: BenchOptions): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const args = [
    CLI,
    '--cad',
    '-p',
    prompt,
    '--output-format',
    'json',
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    'CadRun',
    '--no-session-persistence',
    ...opts.agentArgs,
  ];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, COCO_NO_BROWSER: '1', ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? 600_000);
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** The newest build record under <dir>/.coco/cad. */
export function lastBuild(dir: string): BuildRecord | undefined {
  const root = path.join(dir, '.coco', 'cad');
  if (!fs.existsSync(root)) return undefined;
  let best: { record: BuildRecord; mtime: number } | undefined;
  for (const sub of fs.readdirSync(root)) {
    const file = path.join(root, sub, 'build.json');
    if (!fs.existsSync(file)) continue;
    const mtime = fs.statSync(file).mtimeMs;
    if (!best || mtime > best.mtime) best = { record: JSON.parse(fs.readFileSync(file, 'utf8')) as BuildRecord, mtime };
  }
  return best?.record;
}

/** Check a build record against a spec, from its files on disk. */
export function scoreBuild(record: BuildRecord, spec: PartSpec): CheckResult[] {
  const bodies = record.bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl));
  const meshes = bodies.map((b) => meshFromStl(fs.readFileSync(b.files.stl!)));
  return runChecks(spec, { bodies: record.bodies, meshes, caps: record.caps, kernel: record.kernel });
}

export async function runBench(opts: BenchOptions): Promise<TaskResult[]> {
  const all = benchTasks();
  const tasks = opts.tasks?.length ? all.filter((t) => opts.tasks!.includes(t.id)) : all;
  const unknown = (opts.tasks ?? []).filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) throw new Error(`Unknown task${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Tasks: ${all.map((t) => t.id).join(', ')}.`);
  const results: TaskResult[] = [];
  for (const task of tasks) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `opencad-bench-${task.id}-`));
    fs.writeFileSync(path.join(dir, 'task.spec.json'), `${JSON.stringify(task.spec, null, 2)}\n`);
    opts.onProgress?.(`${task.id}: designing…`);
    const started = Date.now();
    const prompt = `${task.prompt}\n\nThe requirements are in task.spec.json. Design the part, build it, and check it against task.spec.json with CadCheck until every check passes.`;
    const run = await runAgent(dir, prompt, opts);
    const seconds = (Date.now() - started) / 1000;
    let summary: { result?: string; num_turns?: number; usage?: { input_tokens?: number; output_tokens?: number }; is_error?: boolean } = {};
    try {
      summary = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
    } catch {
      // not JSON: the agent did not start
    }
    const result: TaskResult = {
      id: task.id,
      passed: false,
      checks: [],
      seconds,
      turns: summary.num_turns,
      inputTokens: summary.usage?.input_tokens,
      outputTokens: summary.usage?.output_tokens,
      answer: summary.result?.slice(0, 300),
    };
    const record = lastBuild(dir);
    if (!record) {
      result.error = run.timedOut ? 'timed out before building anything' : run.code !== 0 && !summary.result ? `the agent failed: ${run.stderr.trim().split('\n').slice(-2).join(' ') || `exit code ${run.code}`}` : 'no part was built';
    } else {
      result.kernel = record.kernel;
      try {
        result.checks = scoreBuild(record, parseSpec(JSON.stringify(task.spec)));
        // A requirement the kernel cannot meet (STEP from a mesh kernel) is skipped by CadCheck, but not met.
        result.passed = result.checks.every((c) => c.status === 'pass');
      } catch (err) {
        result.error = `could not check the part: ${(err as Error).message}`;
      }
    }
    results.push(result);
    opts.onProgress?.(`${task.id}: ${result.passed ? 'pass' : `FAIL${result.error ? ` (${result.error})` : `: ${result.checks.filter((c) => c.status !== 'pass').map((c) => c.name).join(', ')}`}`} · ${seconds.toFixed(0)}s`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

/** A Markdown table of the results, for a terminal or a README. */
export function formatBench(results: TaskResult[], label: string): string {
  const passed = results.filter((r) => r.passed).length;
  const lines = [`opencad bench · ${label}: ${passed}/${results.length} parts pass`, '', '| Part | Result | Turns | Tokens (in/out) | Time |', '| --- | --- | --- | --- | --- |'];
  for (const r of results) {
    const failed = r.checks.filter((c) => c.status !== 'pass').map((c) => (c.status === 'skip' ? `${c.name} (not possible with this kernel)` : c.name));
    const outcome = r.passed ? 'pass' : r.error ? `fail: ${r.error}` : `fail: ${failed.join(', ')}`;
    const tokens = r.inputTokens !== undefined ? `${r.inputTokens}/${r.outputTokens ?? 0}` : '?';
    lines.push(`| ${r.id} | ${outcome} | ${r.turns ?? '?'} | ${tokens} | ${r.seconds.toFixed(0)}s |`);
  }
  return lines.join('\n');
}
