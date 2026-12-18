/**
 * opencad bench: how well a model designs parts. Each task (bench/tasks.json) is a prompt and a spec.
 * The agent gets a fresh folder with the spec, designs and builds the part headless, and then the
 * bench checks the last build against the spec itself: a model's own claims are not counted.
 *
 *   opencad bench --model <model> [--kernel build123d] [--tasks plate,spacer] [--repeat 3] [--compare old.json]
 *   opencad bench --oracle [--tasks ...]     build the reference solutions instead, and the bad variants
 *
 * Every task has a category (simple, printability, fit, enclosure, strength, mass, balance, shape) and a
 * reference solution, bench/reference/<id>.py, that passes its spec; some also have a deliberately
 * wrong <id>.bad.py that must fail it. The oracle run proves both without a model or an API key.
 * Results are saved to bench/results/<time>-<model>.json for --compare.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateCost, formatUsd } from '../agent/pricing.ts';
import type { Settings } from '../config/settings.ts';
import { kernelRegistry, type BodyReport } from './kernel.ts';
import { meshFromStl } from './mesh.ts';
import { parseSpec, runChecks, type CheckResult, type PartSpec } from './spec.ts';
import type { BuildRecord } from './tools.ts';

export interface BenchTask {
  id: string;
  /** simple, printability, fit, enclosure, strength, mass, balance, shape. */
  category?: string;
  prompt: string;
  spec: PartSpec;
}

export interface TaskResult {
  id: string;
  category?: string;
  /** Which run of the task this is, from 1, with --repeat. */
  attempt?: number;
  /** Oracle runs: the reference solution, or a deliberately wrong variant that must fail. */
  variant?: 'reference' | 'bad';
  /** Every check passed. */
  passed: boolean;
  checks: CheckResult[];
  /** Why there is nothing to check (no build, the agent failed, timeout). */
  error?: string;
  kernel?: string;
  turns?: number;
  /** All prompt tokens, cached or not, across the run (subagents and summaries included). */
  inputTokens?: number;
  outputTokens?: number;
  /** Of inputTokens: read from / written to the provider's prompt cache. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** The model the agent ran on, as it reported it. */
  model?: string;
  /** Estimated USD from list prices (src/agent/pricing.ts); undefined when the model has no known price. */
  costUsd?: number;
  seconds: number;
  /** The agent's last message, shortened. */
  answer?: string;
}

export interface BenchOptions {
  /** Arguments passed to each agent run: --model, --provider, --base-url, --kernel, ... */
  agentArgs: string[];
  tasks?: string[];
  /** Runs per task, for pass@k. Default 1. */
  repeat?: number;
  timeoutMs?: number;
  /** Environment for the agent runs. */
  env?: NodeJS.ProcessEnv;
  onProgress?: (line: string) => void;
}

/** The bench folder: tasks.json, reference/, results/. Relative spec files resolve against it. */
export const BENCH_DIR = fileURLToPath(new URL('../../bench/', import.meta.url));

export function benchTasks(): BenchTask[] {
  return JSON.parse(fs.readFileSync(path.join(BENCH_DIR, 'tasks.json'), 'utf8')) as BenchTask[];
}

function pickTasks(ids: string[] | undefined): BenchTask[] {
  const all = benchTasks();
  const unknown = (ids ?? []).filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) throw new Error(`Unknown task${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Tasks: ${all.map((t) => t.id).join(', ')}.`);
  return ids?.length ? all.filter((t) => ids.includes(t.id)) : all;
}

/**
 * The spec the agent sees. The reference mesh stays with the bench: the agent works from the
 * prompt, as a user's words, and could otherwise import the answer.
 */
export function agentSpec(spec: PartSpec): PartSpec {
  const { reference: _hidden, ...rest } = spec;
  return rest;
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

/** Check a build record against a spec, from its files on disk. Relative reference files resolve against bench/. */
export function scoreBuild(record: Pick<BuildRecord, 'bodies' | 'caps' | 'kernel'>, spec: PartSpec): CheckResult[] {
  const bodies = record.bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl));
  const meshes = bodies.map((b) => meshFromStl(fs.readFileSync(b.files.stl!)));
  return runChecks(spec, { bodies, meshes, caps: record.caps, kernel: record.kernel, baseDir: BENCH_DIR });
}

export async function runBench(opts: BenchOptions): Promise<TaskResult[]> {
  const tasks = pickTasks(opts.tasks);
  const repeat = Math.max(1, Math.floor(opts.repeat ?? 1));
  const results: TaskResult[] = [];
  for (const task of tasks) for (let attempt = 1; attempt <= repeat; attempt++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `opencad-bench-${task.id}-`));
    fs.writeFileSync(path.join(dir, 'task.spec.json'), `${JSON.stringify(agentSpec(task.spec), null, 2)}\n`);
    const tag = repeat > 1 ? `${task.id} #${attempt}` : task.id;
    opts.onProgress?.(`${tag}: designing…`);
    const started = Date.now();
    const prompt = `${task.prompt}\n\nThe requirements are in task.spec.json. Design the part, build it, and check it against task.spec.json with CadCheck until every check passes.`;
    const run = await runAgent(dir, prompt, opts);
    const seconds = (Date.now() - started) / 1000;
    let summary: {
      result?: string;
      num_turns?: number;
      model?: string;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      is_error?: boolean;
    } = {};
    try {
      summary = JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}');
    } catch {
      // not JSON: the agent did not start
    }
    const result: TaskResult = {
      id: task.id,
      category: task.category,
      ...(repeat > 1 ? { attempt } : {}),
      passed: false,
      checks: [],
      seconds,
      turns: summary.num_turns,
      inputTokens: summary.usage?.input_tokens,
      outputTokens: summary.usage?.output_tokens,
      cacheReadTokens: summary.usage?.cache_read_input_tokens,
      cacheWriteTokens: summary.usage?.cache_creation_input_tokens,
      model: summary.model,
      answer: summary.result?.slice(0, 300),
    };
    if (result.inputTokens !== undefined) {
      result.costUsd = estimateCost(result.model, {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens ?? 0,
        cacheReadTokens: result.cacheReadTokens,
        cacheWriteTokens: result.cacheWriteTokens,
      });
    }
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
    opts.onProgress?.(`${tag}: ${outcomeText(result)} · ${seconds.toFixed(0)}s`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

/** Token columns for one row: input, cache read (share of input), cache write, output, estimated cost. */
function tokenCells(t: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number }): string[] {
  if (t.inputTokens === undefined) return ['?', '?', '?', '?', '?'];
  const read = t.cacheReadTokens ?? 0;
  const share = t.inputTokens > 0 ? ` (${Math.round((read / t.inputTokens) * 100)}%)` : '';
  return [
    String(t.inputTokens),
    t.cacheReadTokens === undefined ? '-' : `${read}${share}`,
    t.cacheWriteTokens === undefined ? '-' : String(t.cacheWriteTokens),
    String(t.outputTokens ?? 0),
    t.costUsd === undefined ? '-' : `~${formatUsd(t.costUsd)}`,
  ];
}


function failedChecks(r: TaskResult): string[] {
  return r.checks.filter((c) => c.status !== 'pass').map((c) => (c.status === 'skip' ? `${c.name} (not possible with this kernel)` : c.name));
}

function outcomeText(r: TaskResult): string {
  return r.passed ? 'pass' : r.error ? `FAIL (${r.error})` : `FAIL: ${failedChecks(r).join(', ')}`;
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '-');

/** Results grouped by task (and oracle variant), in first-seen order. */
function byTask(results: TaskResult[]): TaskResult[][] {
  const groups = new Map<string, TaskResult[]>();
  for (const r of results) {
    const key = `${r.id}${r.variant === 'bad' ? '.bad' : ''}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.values()];
}

/** Pass rate per category: runs passed / runs, and tasks passed at least once. */
function categoryLines(results: TaskResult[]): string[] {
  const cats = new Map<string, TaskResult[][]>();
  for (const g of byTask(results)) {
    const c = g[0]!.category ?? 'other';
    cats.set(c, [...(cats.get(c) ?? []), g]);
  }
  if (cats.size < 2) return [];
  const lines = ['', '| Category | Tasks | Runs passed | Pass rate | Tasks passed at least once |', '| --- | --- | --- | --- | --- |'];
  for (const [c, groups] of cats) {
    const runs = groups.flat();
    const passed = runs.filter((r) => r.passed).length;
    const any = groups.filter((g) => g.some((r) => r.passed)).length;
    lines.push(`| ${c} | ${groups.length} | ${passed}/${runs.length} | ${pct(passed, runs.length)} | ${any}/${groups.length} |`);
  }
  return lines;
}

/**
 * A Markdown table of the results, for a terminal or a README. Costs are estimates from list prices.
 * With repeated runs a row is a task: how many of its runs passed, and pass@k (any of k passed).
 */
export function formatBench(results: TaskResult[], label: string): string {
  const groups = byTask(results);
  const repeated = groups.some((g) => g.length > 1);
  const runsPassed = results.filter((r) => r.passed).length;
  const tasksPassed = groups.filter((g) => g.some((r) => r.passed)).length;
  const k = Math.max(...groups.map((g) => g.length), 1);
  const lines = [
    repeated
      ? `opencad bench · ${label}: ${runsPassed}/${results.length} runs pass (${pct(runsPassed, results.length)}); pass@${k} ${tasksPassed}/${groups.length} parts`
      : `opencad bench · ${label}: ${runsPassed}/${results.length} parts pass`,
    '',
    `| Part | Category | Result | Turns | Input tok | Cache read | Cache write | Output tok | Est. cost | Time |`,
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  let counted = 0;
  let priced = 0;
  let seconds = 0;
  for (const r of results) {
    seconds += r.seconds;
    if (r.inputTokens !== undefined) {
      counted++;
      total.inputTokens += r.inputTokens;
      total.outputTokens += r.outputTokens ?? 0;
      total.cacheReadTokens += r.cacheReadTokens ?? 0;
      total.cacheWriteTokens += r.cacheWriteTokens ?? 0;
    }
    if (r.costUsd !== undefined) {
      priced++;
      total.costUsd += r.costUsd;
    }
  }
  for (const g of groups) {
    const r = g[0]!;
    const sum = (f: (t: TaskResult) => number | undefined) => (g.every((t) => f(t) === undefined) ? undefined : g.reduce((s, t) => s + (f(t) ?? 0), 0));
    const tokens = {
      inputTokens: sum((t) => t.inputTokens),
      outputTokens: sum((t) => t.outputTokens),
      cacheReadTokens: sum((t) => t.cacheReadTokens),
      cacheWriteTokens: sum((t) => t.cacheWriteTokens),
      costUsd: sum((t) => t.costUsd),
    };
    let outcome: string;
    if (g.length === 1) outcome = r.passed ? 'pass' : r.error ? `fail: ${r.error}` : `fail: ${failedChecks(r).join(', ')}`;
    else {
      const ok = g.filter((t) => t.passed).length;
      const why = [...new Set(g.filter((t) => !t.passed).flatMap((t) => (t.error ? [t.error] : failedChecks(t))))];
      outcome = `${ok}/${g.length} pass${why.length ? `; failed: ${why.join(', ')}` : ''}`;
    }
    const turns = g.every((t) => t.turns === undefined) ? '?' : g.length === 1 ? String(r.turns) : (g.reduce((s, t) => s + (t.turns ?? 0), 0) / g.length).toFixed(1);
    lines.push(`| ${r.id} | ${r.category ?? ''} | ${outcome} | ${turns} | ${tokenCells(tokens).join(' | ')} | ${g.reduce((s, t) => s + t.seconds, 0).toFixed(0)}s |`);
  }
  if (results.length > 1 || counted > 0) {
    const cells = counted ? tokenCells({ ...total, costUsd: priced ? total.costUsd : undefined }) : tokenCells({});
    lines.push(`| **total** | | ${runsPassed}/${results.length} | | ${cells.join(' | ')} | ${seconds.toFixed(0)}s |`);
  }
  lines.push(...categoryLines(results));
  if (repeated) {
    // Unbiased pass@1 is the mean per-task pass rate.
    const p1 = groups.reduce((s, g) => s + g.filter((t) => t.passed).length / g.length, 0) / groups.length;
    lines.push('', `pass@1 ${(p1 * 100).toFixed(0)}% (mean per-part pass rate) · pass@${k} ${pct(tasksPassed, groups.length)} (parts passed at least once in ${k} runs)`);
  }
  if (priced) lines.push('', 'Est. cost is an estimate from list prices (src/agent/pricing.ts): cache writes 1.25x input, cache reads at the cached rate.');
  return lines.join('\n');
}

// ------------------------------------------------------------------------------ oracle

export interface OracleOptions {
  tasks?: string[];
  /** Settings for the kernel: cad.python names the Python that has build123d. */
  settings: Settings;
  /** Also build the deliberately wrong variants (<id>.bad.py). Default true. */
  bad?: boolean;
  timeoutMs?: number;
  onProgress?: (line: string) => void;
}

/** The reference solution and, when there is one, the bad variant of a task. */
export function oracleScripts(id: string): { variant: 'reference' | 'bad'; file: string }[] {
  const out: { variant: 'reference' | 'bad'; file: string }[] = [{ variant: 'reference', file: path.join(BENCH_DIR, 'reference', `${id}.py`) }];
  const bad = path.join(BENCH_DIR, 'reference', `${id}.bad.py`);
  if (fs.existsSync(bad)) out.push({ variant: 'bad', file: bad });
  return out;
}

/**
 * Build each task's reference solution with the build123d kernel, instead of an agent, and grade
 * it; then the bad variants, which must fail. Proves every task can be solved and every grader
 * tells a right part from a wrong one, with no model.
 */
export async function runOracle(opts: OracleOptions): Promise<TaskResult[]> {
  const tasks = pickTasks(opts.tasks);
  const kernel = kernelRegistry(opts.settings).get('build123d')!;
  const detected = await kernel.detect();
  if (!detected.available) throw new Error(`The oracle builds the references with build123d, which is not available: ${detected.detail ?? 'not installed'}. Set cad.python (or pass --python) to a Python that has it.`);
  const results: TaskResult[] = [];
  try {
    for (const task of tasks) {
      for (const { variant, file } of oracleScripts(task.id)) {
        if (variant === 'bad' && opts.bad === false) continue;
        const tag = `${task.id}${variant === 'bad' ? ' (bad)' : ''}`;
        const result: TaskResult = { id: task.id, category: task.category, variant, passed: false, checks: [], seconds: 0, kernel: kernel.name };
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `opencad-oracle-${task.id}-`));
        const started = Date.now();
        try {
          if (!fs.existsSync(file)) throw new Error(`no reference solution ${path.relative(BENCH_DIR, file)}`);
          const script = path.join(dir, path.basename(file));
          fs.copyFileSync(file, script);
          const machined = Boolean(task.spec.machining) || [task.spec.target].flat().includes('machining');
          const formats = [...new Set(['stl', ...(machined ? (task.spec.machining?.formats ?? ['step']) : [])])];
          const report = await kernel.build({ script, outDir: path.join(dir, 'out'), formats, timeoutMs: opts.timeoutMs ?? 300_000 });
          if (!report.ok) throw new Error(`the build failed: ${report.error ? `${report.error.type}: ${report.error.message}` : 'no report'}`);
          const bodies: BodyReport[] = report.bodies;
          result.checks = scoreBuild({ bodies, caps: kernel.caps, kernel: kernel.name }, parseSpec(JSON.stringify(task.spec)));
          result.passed = result.checks.length > 0 && result.checks.every((c) => c.status === 'pass');
        } catch (err) {
          result.error = (err as Error).message;
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
        result.seconds = (Date.now() - started) / 1000;
        results.push(result);
        const ok = oracleOk(result);
        opts.onProgress?.(`${tag}: ${variant === 'bad' ? (ok ? `rejected as it should be (${failedChecks(result).join(', ') || result.error})` : 'ACCEPTED: the grader missed it') : outcomeText(result)} · ${result.seconds.toFixed(1)}s`);
      }
    }
  } finally {
    kernel.dispose?.();
  }
  return results;
}

/** A reference must pass; a bad variant must fail its checks (a build error does not count as caught). */
export function oracleOk(r: TaskResult): boolean {
  return r.variant === 'bad' ? !r.passed && !r.error && r.checks.some((c) => c.status === 'fail') : r.passed;
}

export function formatOracle(results: TaskResult[]): string {
  const refs = results.filter((r) => r.variant !== 'bad');
  const bads = results.filter((r) => r.variant === 'bad');
  const refsOk = refs.filter(oracleOk).length;
  const badsOk = bads.filter(oracleOk).length;
  const seconds = results.reduce((s, r) => s + r.seconds, 0);
  const lines = [
    `opencad bench --oracle: ${refsOk}/${refs.length} reference solutions pass; ${badsOk}/${bads.length} bad variants are rejected (${seconds.toFixed(0)}s)`,
    '',
    '| Part | Category | Solution | Expected | Result | Checks | Time |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of results) {
    const bad = r.variant === 'bad';
    const got = r.error ? `error: ${r.error}` : r.passed ? 'pass' : `fail: ${failedChecks(r).join(', ')}`;
    lines.push(`| ${r.id} | ${r.category ?? ''} | ${bad ? 'bad variant' : 'reference'} | ${bad ? 'fail' : 'pass'} | ${oracleOk(r) ? 'ok' : '**WRONG**'}: ${got} | ${r.checks.length} | ${r.seconds.toFixed(1)}s |`);
  }
  lines.push(...categoryLines(refs));
  return lines.join('\n');
}

// ------------------------------------------------------------------------------ saved runs

export interface SavedRun {
  label: string;
  model?: string;
  version?: string;
  at: string;
  repeat?: number;
  oracle?: boolean;
  results: TaskResult[];
}

/** Where a run is saved by default: bench/results/<time>-<model>.json (gitignored). */
export function resultsFile(model: string, at = new Date(), dir = path.join(BENCH_DIR, 'results')): string {
  const stamp = at.toISOString().replace(/[:]/g, '-').replace(/\.\d+Z$/, 'Z');
  return path.join(dir, `${stamp}-${model.replace(/[^\w.-]+/g, '_') || 'model'}.json`);
}

export function saveRun(file: string, run: SavedRun): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
}

export function loadRun(file: string): SavedRun {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SavedRun>;
  if (!Array.isArray(raw.results)) throw new Error(`${file} is not a bench result file (no "results").`);
  return { label: raw.label ?? path.basename(file), at: raw.at ?? '', ...raw, results: raw.results } as SavedRun;
}

/**
 * What changed since an earlier run: parts whose pass rate went down (regressions) or up
 * (improvements), and for single runs the checks that started or stopped failing.
 */
export function compareRuns(before: SavedRun, after: TaskResult[], label = 'this run'): string {
  const key = (r: TaskResult) => `${r.id}${r.variant === 'bad' ? ' (bad)' : ''}`;
  // In an oracle run a bad variant does well when it fails.
  const good = (r: TaskResult) => (r.variant ? oracleOk(r) : r.passed);
  const rate = (rs: TaskResult[]) => {
    const m = new Map<string, { ok: number; n: number; failing: Set<string> }>();
    for (const r of rs) {
      const e = m.get(key(r)) ?? { ok: 0, n: 0, failing: new Set<string>() };
      e.n++;
      if (good(r)) e.ok++;
      for (const c of r.error ? [r.error] : failedChecks(r)) e.failing.add(c);
      m.set(key(r), e);
    }
    return m;
  };
  const a = rate(before.results), b = rate(after);
  const worse: string[] = [], better: string[] = [], same: string[] = [];
  for (const [id, now] of b) {
    const was = a.get(id);
    if (!was) continue;
    const ra = was.ok / was.n, rb = now.ok / now.n;
    const text = (e: { ok: number; n: number }) => (e.n === 1 ? (e.ok ? 'pass' : 'fail') : `${e.ok}/${e.n}`);
    const newly = [...now.failing].filter((c) => !was.failing.has(c));
    const fixed = [...was.failing].filter((c) => !now.failing.has(c));
    const why = [newly.length ? `now failing ${newly.join(', ')}` : '', fixed.length ? `fixed ${fixed.join(', ')}` : ''].filter(Boolean).join('; ');
    const line = `- ${id}: ${text(was)} → ${text(now)}${why ? ` (${why})` : ''}`;
    if (rb < ra) worse.push(line);
    else if (rb > ra) better.push(line);
    else same.push(id);
  }
  const only = (x: Map<string, unknown>, y: Map<string, unknown>) => [...x.keys()].filter((id) => !y.has(id));
  const runsA = before.results.length, okA = before.results.filter(good).length;
  const runsB = after.length, okB = after.filter(good).length;
  const lines = [`Compared with ${before.label}${before.at ? ` (${before.at})` : ''}: ${okA}/${runsA} → ${okB}/${runsB} runs ${before.oracle ? 'as expected' : 'pass'} (${pct(okA, runsA)} → ${pct(okB, runsB)}) in ${label}.`];
  lines.push(worse.length ? `Regressions (${worse.length}):` : 'Regressions: none.', ...worse);
  lines.push(better.length ? `Improvements (${better.length}):` : 'Improvements: none.', ...better);
  if (same.length) lines.push(`Unchanged: ${same.length} part${same.length === 1 ? '' : 's'}.`);
  const added = only(b, a), dropped = only(a, b);
  if (added.length) lines.push(`New in this run: ${added.join(', ')}.`);
  if (dropped.length) lines.push(`Not run this time: ${dropped.length > 12 ? `${dropped.slice(0, 12).join(', ')} and ${dropped.length - 12} more` : dropped.join(', ')}.`);
  return lines.join('\n');
}
