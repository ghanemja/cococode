/**
 * The design board: what the agent is making and why, drawn for the user in the live view's Board
 * tab, and kept in the project as .coco/cad/board.json with a readable decisions.md beside it.
 *
 * Principles (from the Agent Whiteboard): plan in pictures before building; every decision names
 * the check that proves it, and the proof comes from real tool output, never from the agent's word;
 * a claim the measurements contradict gets the red pen; the user steers from the board; the board is
 * the project's living record.
 *
 * The agent draws with the CadBoard tool (ops). Evidence arrives on its own: every CAD tool result is
 * recorded with a verdict (pass, warn, fail or info) read from the tool's own summary.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type Verdict = 'pass' | 'warn' | 'fail' | 'info';
export type Phase = 'spec' | 'model' | 'check' | 'make';
export const PHASES: Phase[] = ['spec', 'model', 'check', 'make'];

export interface Evidence {
  /** e1, e2, ... in order. */
  id: string;
  tool: string;
  summary: string;
  verdict: Verdict;
  /** Body names this result is about, when the tool said (CadRun: the bodies it built). */
  bodies?: string[];
  /** Numbers the result reported, for thresholds: mass (g), sf, deflection (mm), mac (%), interfering (count). */
  values?: Record<string, number>;
  at: string;
}

export interface Requirement {
  id: string;
  text: string;
  /** The check that shows it is met: a tool name (CadSimulate, CadCheck, ...) or an evidence id. */
  verify?: string;
  status: 'open' | 'met' | 'failed';
  /** Evidence id that settled it. */
  proof?: string;
  /** What the proof measured against the threshold, e.g. "mass 1087 g, needs ≤ 1200 g". */
  measured?: string;
  redPen?: string;
}

export interface Part {
  id: string;
  name: string;
  /** made (printed, machined, cut) or bought (a standard part). */
  source?: 'made' | 'bought';
  material?: string;
  process?: string;
  /** Name of the body in the build that is this part, for its picture and status. */
  body?: string;
  note?: string;
  status: 'planned' | 'modelled' | 'checked' | 'failed';
}

export interface Link {
  id: string;
  from: string;
  to: string;
  /** fit (clearance, press), fastener, joint (hinge, slide), contact, load (a force path). */
  kind: string;
  label?: string;
}

export interface Decision {
  id: string;
  title: string;
  chose: string;
  over: string[];
  why: string;
  affects: string[];
  verify?: string;
  state: 'proposed' | 'accepted' | 'changed' | 'rejected';
  proof?: 'pass' | 'fail';
  proofBy?: string;
  measured?: string;
  redPen?: string;
}

export interface Question {
  id: string;
  text: string;
  options: string[];
  answer?: string;
}

export const STICKERS = ['why', 'use', 'not-needed', 'keep', 'lighter', 'stronger', 'cheaper', 'approve', 'answer', 'note'] as const;
export type StickerKind = (typeof STICKERS)[number];

export interface Sticker {
  id: string;
  target: string;
  kind: StickerKind;
  text?: string;
  reply?: string;
  at: string;
}

export interface BoardData {
  version: 1;
  title?: string;
  goal?: string;
  phase: Phase;
  /** The plan is drawn and the agent is waiting for the user's approval. */
  waiting: boolean;
  requirements: Requirement[];
  parts: Part[];
  links: Link[];
  decisions: Decision[];
  questions: Question[];
  stickers: Sticker[];
  evidence: Evidence[];
  notes: string[];
}

export interface BoardOp {
  op: 'project' | 'phase' | 'requirement' | 'part' | 'link' | 'decision' | 'prove' | 'question' | 'note' | 'remove' | 'answer' | 'plan-ready';
  id?: string;
  title?: string;
  goal?: string;
  phase?: Phase;
  text?: string;
  name?: string;
  source?: 'made' | 'bought';
  material?: string;
  process?: string;
  body?: string;
  note?: string;
  status?: string;
  from?: string;
  to?: string;
  kind?: string;
  label?: string;
  chose?: string;
  over?: string[];
  why?: string;
  affects?: string[];
  verify?: string;
  state?: Decision['state'];
  by?: string;
  claim?: 'pass' | 'fail';
  options?: string[];
  sticker?: string;
}

export function emptyBoard(): BoardData {
  return { version: 1, phase: 'spec', waiting: false, requirements: [], parts: [], links: [], decisions: [], questions: [], stickers: [], evidence: [], notes: [] };
}

const MAX_EVIDENCE = 200;
const clip = (s: string | undefined, n: number): string | undefined => (s === undefined ? undefined : s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The verdict of a CAD tool result, from the tool's own words. The patterns follow the summaries
 * the tools write (tools.ts, simtool.ts, assemblytool.ts, stackuptool.ts, scantool.ts).
 */
export function verdictOf(tool: string, summary: string, content: string, isError: boolean): Verdict {
  if (isError) return 'fail';
  const s = summary;
  switch (tool) {
    case 'CadRun':
      return 'pass';
    case 'CadCheck':
      return /failed/.test(s) ? 'fail' : /passed/.test(s) ? 'pass' : 'info';
    case 'CadSimulate':
      return /^PASS/.test(s) ? 'pass' : /^MARGINAL/.test(s) ? 'warn' : /^FAIL/.test(s) ? 'fail' : 'info';
    case 'CadAssembly':
      if (/interfering/.test(s)) return 'fail';
      if (/no interference/.test(s)) return 'pass';
      if (/Tail-heavy|Nose-heavy/.test(content)) return 'fail';
      if (/^Balanced/m.test(content)) return 'pass';
      if (/hits "/.test(content)) return 'warn';
      return 'info';
    case 'CadStackup':
      return /^pass \(worst/.test(s) ? 'pass' : /^pass \(RSS/.test(s) ? 'warn' : /^fail/.test(s) ? 'fail' : 'info';
    case 'CadInspect':
      return /no overhangs/.test(s) ? 'pass' : 'info';
    default:
      return 'info';
  }
}

/** The numbers a CAD tool result reports, by the tools' own wording. */
export function measure(tool: string, summary: string, content: string): Record<string, number> {
  const v: Record<string, number> = {};
  const num = (re: RegExp, text: string) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const set = (k: string, x: number | undefined) => {
    if (x !== undefined && Number.isFinite(x)) v[k] = x;
  };
  if (tool === 'CadSimulate') {
    set('sf', num(/safety factor ([\d.]+)/, summary));
    set('deflection', num(/max deflection ([\d.eE+-]+) mm/, summary));
    set('mass', num(/^Mass:? ([\d.]+) g/m, content));
  }
  if (tool === 'CadAssembly') {
    set('mass', num(/^Total: ([\d.]+) g/m, content));
    set('mac', num(/CoG at (-?[\d.]+)% MAC/, content));
    const inter = /(\d+) interfering/.exec(summary);
    if (inter) set('interfering', Number(inter[1]));
    else if (/no interference/.test(summary)) set('interfering', 0);
  }
  return v;
}

export interface Threshold {
  metric: 'mass' | 'sf' | 'deflection' | 'mac';
  min?: number;
  max?: number;
  /** As written, for the board. */
  text: string;
}

const METRICS: { metric: Threshold['metric']; re: RegExp; unit: string }[] = [
  { metric: 'sf', re: /\b(?:sf|safety factor|fos|factor of safety)\b/i, unit: '' },
  { metric: 'mac', re: /% ?mac\b|\bmac\b|mean aerodynamic chord/i, unit: '% MAC' },
  { metric: 'deflection', re: /\b(?:deflect\w*|sag\w*|displacement)\b/i, unit: ' mm' },
  { metric: 'mass', re: /\b(?:mass|weigh\w*|all-up|auw)\b/i, unit: ' g' },
];

/**
 * A number to check in a requirement or a verify: "SF ≥ 2", "under 1.2 kg", "deflection < 0.5 mm",
 * "25-33% MAC". Returns undefined when there is no number to hold the result to.
 */
export function parseThreshold(text: string | undefined): Threshold | undefined {
  if (!text) return undefined;
  // The metric by name, else by unit: "under 1.2 kg" is a mass.
  const m = METRICS.find((x) => x.re.test(text)) ?? (/\d\s*(kg|g)\b/i.test(text) ? METRICS.find((x) => x.metric === 'mass') : undefined);
  if (!m) return undefined;
  const range = /(-?[\d.]+)\s*(?:-|–|to)\s*(-?[\d.]+)\s*%/.exec(text);
  if (m.metric === 'mac' && range) return { metric: 'mac', min: Number(range[1]), max: Number(range[2]), text: `${range[1]}-${range[2]}% MAC` };
  const op = /(<=|>=|≤|≥|<|>|=<|=>|\bunder\b|\bbelow\b|\bless than\b|\bat most\b|\bmax(?:imum)?\b|\bno more than\b|\bover\b|\babove\b|\bmore than\b|\bat least\b|\bmin(?:imum)?\b)\s*(-?[\d.]+)\s*(kg|g|mm|cm|%)?/i.exec(text);
  if (!op) return undefined;
  let value = Number(op[2]);
  if (!Number.isFinite(value)) return undefined;
  const unit = (op[3] ?? '').toLowerCase();
  if (m.metric === 'mass' && unit === 'kg') value *= 1000;
  if (m.metric === 'deflection' && unit === 'cm') value *= 10;
  const word = op[1]!.toLowerCase();
  const upper = /<|≤|under|below|less|at most|max|no more/.test(word);
  const shown = `${m.metric === 'sf' ? 'SF' : m.metric} ${upper ? '≤' : '≥'} ${+value.toFixed(3)}${m.unit}`;
  return upper ? { metric: m.metric, max: value, text: shown } : { metric: m.metric, min: value, text: shown };
}

/** One line for a tool result on the board: the summary, plus the verdict line when the summary hides it. */
function evidenceText(tool: string, summary: string, content: string): string {
  if (tool === 'CadAssembly') {
    const bal = /^(Balanced[^\n]*|Tail-heavy[^.\n]*|Nose-heavy[^.\n]*)/m.exec(content);
    const pct = /CoG at (\d+)% MAC/.exec(content);
    if (bal) return `${pct ? `CG at ${pct[1]}% MAC: ` : ''}${bal[1]!.replace(/\.$/, '')}`;
  }
  return summary || content.split('\n')[0] || tool;
}

type Listener = (board: BoardData) => void;

export class Board {
  data: BoardData;
  private readonly listeners = new Set<Listener>();
  private file?: string;
  private seq = { e: 0, s: 0 };

  constructor(data: BoardData = emptyBoard()) {
    this.data = data;
    this.seq.e = data.evidence.reduce((m, e) => Math.max(m, Number(e.id.slice(1)) || 0), 0);
    this.seq.s = data.stickers.reduce((m, s) => Math.max(m, Number(s.id.slice(1)) || 0), 0);
  }

  /** Keep the board in <dir>/board.json (and decisions.md) from now on, starting from what is there. */
  static open(dir: string): Board {
    const file = path.join(dir, 'board.json');
    let board = new Board();
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as BoardData;
      if (raw && raw.version === 1) board = new Board({ ...emptyBoard(), ...raw });
    } catch {
      // no board yet, or unreadable: start a new one
    }
    board.file = file;
    return board;
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    if (this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`);
        fs.writeFileSync(path.join(path.dirname(this.file), 'decisions.md'), this.markdown());
      } catch {
        // the board still works in memory
      }
    }
    for (const fn of this.listeners) fn(this.data);
  }

  get empty(): boolean {
    const d = this.data;
    return !d.title && !d.requirements.length && !d.parts.length && !d.decisions.length;
  }

  /** Record a CAD tool result as evidence. Returns the evidence, or undefined for tools that prove nothing. */
  record(tool: string, input: unknown, result: { content: string; summary?: string; isError?: boolean }): Evidence | undefined {
    if (tool === 'CadBoard' || tool === 'PartLookup' || tool === 'CadRender' || tool === 'CadExport') return undefined;
    const summary = result.summary ?? '';
    const verdict = verdictOf(tool, summary, result.content, Boolean(result.isError));
    const ev: Evidence = {
      id: `e${++this.seq.e}`,
      tool,
      summary: clip(result.isError ? `error: ${result.content.split('\n')[0]}` : evidenceText(tool, summary, result.content), 160)!,
      verdict,
      at: new Date().toISOString(),
    };
    if (!result.isError) {
      const values = measure(tool, summary, result.content);
      if (Object.keys(values).length) ev.values = values;
    }
    if (tool === 'CadRun' && !result.isError) {
      const names = [...result.content.matchAll(/^- ([^:\n]+): size /gm)].map((m) => m[1]!.trim());
      if (names.length) ev.bodies = names;
      for (const p of this.data.parts) if (p.status === 'planned' && p.body && names.includes(p.body)) p.status = 'modelled';
      if (this.data.phase === 'spec') this.data.phase = 'model';
      this.data.waiting = false;
    }
    if (tool !== 'CadRun' && this.data.phase === 'model' && verdict !== 'info') this.data.phase = 'check';
    this.data.evidence.push(ev);
    if (this.data.evidence.length > MAX_EVIDENCE) this.data.evidence.splice(0, this.data.evidence.length - MAX_EVIDENCE);
    this.changed();
    return ev;
  }

  /** The newest evidence a `verify` or `by` names: an evidence id (e7) or a tool name (CadSimulate). */
  private find(ref: string | undefined, metric?: string): Evidence | undefined {
    if (!ref) return undefined;
    const ev = this.data.evidence;
    if (/^e\d+$/.test(ref)) return ev.find((e) => e.id === ref);
    const tool = /Cad\w+|MeshAnalyze/.exec(ref)?.[0];
    if (!tool) return undefined;
    // "CadAssembly mass" means the newest CadAssembly result that reported a mass, not its interference check.
    const want = metric ?? (/\binterferen/i.test(ref) ? 'interfering' : /\b(mass|balance|cog|cg)\b/i.test(ref) ? 'mass' : undefined);
    for (let i = ev.length - 1; i >= 0; i--) {
      const e = ev[i]!;
      if (e.tool === tool && (!want || e.values?.[want] !== undefined)) return e;
    }
    for (let i = ev.length - 1; i >= 0; i--) if (ev[i]!.tool === tool) return ev[i];
    return undefined;
  }

  /** Apply the agent's ops. Returns notes for the agent: corrections and red pens. */
  apply(ops: BoardOp[]): string[] {
    const notes: string[] = [];
    const d = this.data;
    const byId = <T extends { id: string }>(list: T[], id: string | undefined) => (id ? list.find((x) => x.id === id) : undefined);
    for (const o of ops) {
      switch (o.op) {
        case 'project':
          if (o.title) d.title = clip(o.title, 60);
          if (o.goal) d.goal = clip(o.goal, 200);
          break;
        case 'phase':
          if (o.phase && PHASES.includes(o.phase)) d.phase = o.phase;
          else notes.push(`phase: one of ${PHASES.join(', ')}`);
          break;
        case 'plan-ready':
          d.waiting = true;
          d.phase = 'spec';
          break;
        case 'requirement': {
          if (!o.id) { notes.push('requirement: needs an id (r1, r2, ...)'); break; }
          const r = byId(d.requirements, o.id) ?? (d.requirements.push({ id: o.id, text: '', status: 'open' }), d.requirements.at(-1)!);
          if (o.text) r.text = clip(o.text, 120)!;
          if (o.verify) r.verify = o.verify;
          if (!r.text) notes.push(`requirement ${o.id}: needs text`);
          break;
        }
        case 'part': {
          if (!o.id) { notes.push('part: needs an id'); break; }
          const p = byId(d.parts, o.id) ?? (d.parts.push({ id: o.id, name: o.id, status: 'planned' }), d.parts.at(-1)!);
          if (o.name) p.name = clip(o.name, 32)!;
          if (o.source) p.source = o.source;
          if (o.material) p.material = clip(o.material, 32);
          if (o.process) p.process = clip(o.process, 32);
          if (o.body) p.body = o.body;
          if (o.note) p.note = clip(o.note, 120);
          if (o.status && ['planned', 'modelled', 'checked', 'failed'].includes(o.status)) p.status = o.status as Part['status'];
          break;
        }
        case 'link': {
          if (!o.from || !o.to) { notes.push('link: needs from and to (part ids)'); break; }
          for (const end of [o.from, o.to]) if (!byId(d.parts, end)) notes.push(`link: no part "${end}" yet; draw the part first`);
          const id = o.id ?? `${o.from}-${o.to}`;
          const l = byId(d.links, id) ?? (d.links.push({ id, from: o.from, to: o.to, kind: o.kind ?? 'contact' }), d.links.at(-1)!);
          if (o.kind) l.kind = o.kind;
          if (o.label) l.label = clip(o.label, 40);
          break;
        }
        case 'decision': {
          if (!o.id) { notes.push('decision: needs an id (d1, d2, ...)'); break; }
          const x = byId(d.decisions, o.id) ?? (d.decisions.push({ id: o.id, title: '', chose: '', over: [], why: '', affects: [], state: 'proposed' }), d.decisions.at(-1)!);
          if (o.title) x.title = clip(o.title, 60)!;
          if (o.chose) x.chose = clip(o.chose, 60)!;
          if (o.over) x.over = o.over.map((s) => clip(s, 40)!);
          if (o.why) x.why = clip(o.why, 300)!;
          if (o.affects) x.affects = o.affects;
          if (o.verify) x.verify = o.verify;
          if (o.state) x.state = o.state;
          if (!x.verify) notes.push(`decision ${o.id}: name the check that will prove it in verify (e.g. "CadSimulate SF ≥ 2")`);
          break;
        }
        case 'prove': {
          const target = byId(d.decisions, o.id) ?? byId(d.requirements, o.id);
          if (!target) { notes.push(`prove: no decision or requirement "${o.id}"`); break; }
          // A number in the verify (or the requirement's own words) is what the result is held to.
          const limit = parseThreshold(target.verify) ?? ('text' in target ? parseThreshold(target.text) : parseThreshold(target.title));
          const ev = this.find(o.by ?? target.verify, limit?.metric);
          if (!ev) { notes.push(`prove ${o.id}: no tool result for "${o.by ?? target.verify ?? '(nothing named)'}" yet. Run the check first; the proof comes from its result.`); break; }
          let result: 'pass' | 'fail' | undefined;
          let measured: string | undefined;
          const got = limit ? ev.values?.[limit.metric] : undefined;
          if (limit && got !== undefined) {
            result = (limit.min === undefined || got >= limit.min) && (limit.max === undefined || got <= limit.max) ? 'pass' : 'fail';
            measured = `${limit.metric === 'sf' ? 'SF' : limit.metric} ${+got.toFixed(3)}${METRICS.find((m) => m.metric === limit.metric)!.unit}, needs ${limit.text}`;
          } else {
            if (limit) notes.push(`prove ${o.id}: ${ev.id} (${ev.tool}) did not report ${limit.metric}, so "${limit.text}" was not checked; judged on its verdict only. Run the check that reports it.`);
            result = ev.verdict === 'pass' ? 'pass' : ev.verdict === 'fail' || ev.verdict === 'warn' ? 'fail' : undefined;
          }
          if (!result) { notes.push(`prove ${o.id}: ${ev.id} (${ev.tool}) has no pass/fail verdict; name a check that has one.`); break; }
          if (measured) notes.push(`${o.id}: ${result} (${measured}, from ${ev.id}).`);
          const red = o.claim && o.claim !== result ? `Claimed ${o.claim}, but ${ev.tool} (${ev.id}) says: ${measured ?? ev.summary}` : undefined;
          if ('chose' in target) {
            target.proof = result;
            target.proofBy = ev.id;
            target.measured = measured;
            target.redPen = red;
          } else {
            target.status = result === 'pass' ? 'met' : 'failed';
            target.proof = ev.id;
            target.measured = measured;
            target.redPen = red;
          }
          for (const pid of 'affects' in target ? target.affects : []) {
            const part = byId(d.parts, pid);
            if (part) part.status = result === 'pass' ? (part.status === 'failed' ? 'checked' : part.status === 'planned' ? part.status : 'checked') : 'failed';
          }
          if (red) notes.push(`Red pen on ${o.id}: ${red}`);
          break;
        }
        case 'question': {
          if (!o.id || !o.text) { notes.push('question: needs id and text'); break; }
          const q = byId(d.questions, o.id) ?? (d.questions.push({ id: o.id, text: '', options: [] }), d.questions.at(-1)!);
          q.text = clip(o.text, 120)!;
          q.options = (o.options ?? []).slice(0, 4).map((s) => clip(s, 40)!);
          break;
        }
        case 'note':
          if (o.text) d.notes.push(clip(o.text, 200)!);
          break;
        case 'answer': {
          const st = d.stickers.find((s) => s.id === o.sticker);
          if (!st) { notes.push(`answer: no sticker "${o.sticker}"`); break; }
          st.reply = clip(o.text, 300);
          break;
        }
        case 'remove': {
          const before = d.parts.length + d.requirements.length + d.decisions.length + d.links.length + d.questions.length;
          d.parts = d.parts.filter((x) => x.id !== o.id);
          d.requirements = d.requirements.filter((x) => x.id !== o.id);
          d.decisions = d.decisions.filter((x) => x.id !== o.id);
          d.questions = d.questions.filter((x) => x.id !== o.id);
          d.links = d.links.filter((x) => x.id !== o.id && x.from !== o.id && x.to !== o.id);
          if (before === d.parts.length + d.requirements.length + d.decisions.length + d.links.length + d.questions.length) notes.push(`remove: nothing called "${o.id}"`);
          break;
        }
        default:
          notes.push(`Unknown op "${(o as { op: string }).op}".`);
      }
    }
    this.changed();
    return notes;
  }

  /**
   * The user acted on the board: put a sticker on something, picked an option, answered a question
   * or approved the plan. Records it and returns the message for the agent.
   */
  steer(input: { target?: string; kind: string; text?: string }): { message: string } | { error: string } {
    const d = this.data;
    if (!(STICKERS as readonly string[]).includes(input.kind)) return { error: `Unknown action "${input.kind}".` };
    const kind = input.kind as StickerKind;
    const text = clip(input.text?.trim(), 500);
    if (kind === 'approve') {
      d.waiting = false;
      d.phase = 'model';
      for (const x of d.decisions) if (x.state === 'proposed') x.state = 'accepted';
      this.changed();
      return { message: `[board] The user approved the plan${text ? `: ${text}` : ''}. Build it.` };
    }
    const target = input.target ?? '';
    const what = describeTarget(d, target);
    if (!what) return { error: `Nothing on the board is called "${target}".` };
    const sticker: Sticker = { id: `s${++this.seq.s}`, target, kind, text, at: new Date().toISOString() };
    if (kind === 'answer') {
      const q = d.questions.find((x) => x.id === target);
      if (!q || !text) return { error: 'An answer needs a question and text.' };
      q.answer = text;
    }
    if (kind === 'use') {
      const x = d.decisions.find((y) => y.id === target);
      if (!x || !text) return { error: '"Use this" needs a decision and the option.' };
      x.state = 'changed';
    }
    d.stickers.push(sticker);
    this.changed();
    const ask: Record<StickerKind, string> = {
      why: `asks why (${sticker.id}). Answer on the board with an answer op for sticker ${sticker.id}, in one or two sentences with the numbers behind it.`,
      use: `wants "${text}" instead. Re-plan around it: update the decision, rebuild and re-check what it affects.`,
      'not-needed': 'says it is not needed. Remove it and anything that only served it, then rebuild.',
      keep: 'wants this kept as it is: do not change it.',
      lighter: 'wants this lighter. Remove material where the stress is low and re-run the simulation to keep the safety factor.',
      stronger: 'wants this stronger. Add material where the stress is highest and re-run the simulation.',
      cheaper: 'wants this cheaper to make: fewer parts, less material or print time, standard parts.',
      approve: '',
      answer: `answered: "${text}".`,
      note: `notes: "${text}".`,
    };
    return { message: `[board] On ${what}, the user ${ask[kind]}${text && kind !== 'answer' && kind !== 'note' && kind !== 'use' ? ` They add: "${text}".` : ''}` };
  }

  /** The decision log in Markdown, kept beside board.json. */
  markdown(): string {
    const d = this.data;
    const out = [`# ${d.title ?? 'Design board'}`, ''];
    if (d.goal) out.push(d.goal, '');
    out.push(`Phase: ${d.phase}${d.waiting ? ' (plan waiting for approval)' : ''}`, '');
    if (d.requirements.length) {
      out.push('## Requirements', '');
      for (const r of d.requirements) out.push(`- [${r.status === 'met' ? 'x' : ' '}] ${r.id}: ${r.text}${r.status === 'failed' ? ' (FAILED)' : ''}${r.proof ? ` (proof ${r.proof})` : ''}${r.redPen ? ` RED PEN: ${r.redPen}` : ''}`);
      out.push('');
    }
    if (d.parts.length) {
      out.push('## Parts', '');
      for (const p of d.parts) out.push(`- ${p.name} (${p.id}): ${[p.source, p.material, p.process, p.status].filter(Boolean).join(', ')}${p.note ? `. ${p.note}` : ''}`);
      for (const l of d.links) out.push(`- ${l.from} → ${l.to}: ${l.kind}${l.label ? `, ${l.label}` : ''}`);
      out.push('');
    }
    if (d.decisions.length) {
      out.push('## Decisions', '');
      for (const x of d.decisions) {
        out.push(`### ${x.id}: ${x.title} (${x.state})`, '', `Chose ${x.chose}${x.over.length ? ` over ${x.over.join(', ')}` : ''}. ${x.why}`);
        if (x.verify) out.push('', `Check: ${x.verify}${x.proof ? `: ${x.proof.toUpperCase()} (${x.proofBy})` : ': not run yet'}`);
        if (x.redPen) out.push('', `RED PEN: ${x.redPen}`);
        out.push('');
      }
    }
    if (d.questions.length) {
      out.push('## Questions', '');
      for (const q of d.questions) out.push(`- ${q.id}: ${q.text}${q.answer ? ` → ${q.answer}` : ''}`);
      out.push('');
    }
    if (d.evidence.length) {
      out.push('## Evidence', '');
      for (const e of d.evidence.slice(-40)) out.push(`- ${e.id} ${e.tool}: ${e.verdict.toUpperCase()}, ${e.summary}`);
      out.push('');
    }
    return out.join('\n');
  }

  /** The board as compact text for the agent (CadBoard read). */
  text(): string {
    return this.empty && !this.data.evidence.length ? 'The board is empty.' : this.markdown();
  }
}

function describeTarget(d: BoardData, id: string): string | undefined {
  const p = d.parts.find((x) => x.id === id);
  if (p) return `part ${p.id} "${p.name}"`;
  const x = d.decisions.find((y) => y.id === id);
  if (x) return `decision ${x.id} "${x.title}" (chose ${x.chose})`;
  const r = d.requirements.find((y) => y.id === id);
  if (r) return `requirement ${r.id} "${r.text}"`;
  const q = d.questions.find((y) => y.id === id);
  if (q) return `question ${q.id} "${q.text}"`;
  const l = d.links.find((y) => y.id === id);
  if (l) return `link ${l.from} → ${l.to} (${l.kind})`;
  return undefined;
}
