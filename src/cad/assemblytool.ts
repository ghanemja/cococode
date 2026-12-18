/**
 * CadAssembly: checks that need several bodies at once. Interference and clearance between every
 * pair, a collision sweep of a moving part (how far does the lid open?), a bill of materials, and
 * mass properties (mass, centre of gravity, principal moments).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Vec3 } from './kernel.ts';
import type { Mesh } from './mesh.ts';
import {
  checkInterference,
  densityOf,
  groupBodies,
  interferenceField,
  massProperties,
  prepareBody,
  principalMoments,
  sweep,
  wingPlanform,
  type AsmBody,
  type MassProperties,
  type MotionSpec,
} from './assembly.ts';
import { loadScan } from './scan.ts';
import type { CadState } from './tools.ts';
import { resolvePath, shortPath } from '../tools/fsutil.ts';
import { errorResult, type Tool, type ToolContext, type ToolResult } from '../tools/types.ts';

const fmt = (n: number, digits = 2): string => (Number.isFinite(n) ? (Math.abs(n) < 5 * 10 ** -(digits + 1) ? '0' : n.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')) : '?');
const vec = (v: Vec3 | number[], digits = 2) => `(${v.map((c) => fmt(c, digits)).join(', ')})`;

export interface CadAssemblyInput {
  what: 'interference' | 'motion' | 'bom' | 'mass';
  files?: string[];
  clearance?: number;
  tolerance?: number;
  body?: string;
  motion?: 'rotate' | 'translate';
  axis?: number[];
  point?: number[];
  range?: number[];
  steps?: number;
  against?: string[];
  material?: string;
  materials?: Record<string, string>;
  density?: number;
}

interface Loaded {
  names: string[];
  meshes: Mesh[];
  fromBuild: boolean;
  script?: string;
  outDir?: string;
}

function load(state: CadState, input: CadAssemblyInput, ctx: ToolContext): Loaded | string {
  if (input.files?.length) {
    const meshes: Mesh[] = [], names: string[] = [];
    for (const f of input.files) {
      const file = resolvePath(ctx, f);
      try {
        const l = loadScan(file);
        if (l.kind !== 'mesh') return `${shortPath(ctx, file)} is a point cloud; assembly checks need closed meshes.`;
        meshes.push(l.mesh);
        names.push(path.basename(file, path.extname(file)));
      } catch (e) {
        return `Could not read ${shortPath(ctx, file)}: ${(e as Error).message}`;
      }
    }
    return { names: uniqueNames(names), meshes, fromBuild: false };
  }
  const last = state.last;
  if (!last || !last.meshes.length) return 'Nothing built yet: run the assembly script with CadRun first (one body per part in `result`), or pass STL `files`.';
  const names = last.meshes.map((_, i) => last.report.bodies[i]?.name || `body ${i + 1}`);
  return { names: uniqueNames(names), meshes: last.meshes, fromBuild: true, script: last.script, outDir: last.outDir };
}

function uniqueNames(names: string[]): string[] {
  const count = new Map<string, number>();
  for (const n of names) count.set(n, (count.get(n) ?? 0) + 1);
  const seen = new Map<string, number>();
  return names.map((n) => {
    if (count.get(n)! < 2) return n;
    const k = (seen.get(n) ?? 0) + 1;
    seen.set(n, k);
    return `${n}#${k}`;
  });
}

/** A body by name (case-insensitive, or a prefix when unique) or 1-based number. */
function findBody(names: string[], key: string): number | undefined {
  const k = key.trim().replace(/^#/, '');
  if (/^\d+$/.test(k)) {
    const i = Number(k) - 1;
    if (i >= 0 && i < names.length && !names.some((n) => n.toLowerCase() === k.toLowerCase())) return i;
  }
  const lower = names.map((n) => n.toLowerCase());
  const exact = lower.indexOf(k.toLowerCase());
  if (exact >= 0) return exact;
  const starts = lower.flatMap((n, i) => (n.startsWith(k.toLowerCase()) ? [i] : []));
  return starts.length === 1 ? starts[0] : undefined;
}

function vec3(v: number[] | undefined, what: string): Vec3 | string | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length !== 3 || !v.every((c) => typeof c === 'number' && Number.isFinite(c))) return `${what} must be three numbers [x, y, z].`;
  return [v[0]!, v[1]!, v[2]!];
}

function materialFor(input: CadAssemblyInput, name: string): { material: string; density: number; assumed: boolean } | string {
  const own = input.materials ? Object.entries(input.materials).find(([k]) => k.toLowerCase() === name.toLowerCase() || k.toLowerCase() === name.replace(/#\d+$/, '').toLowerCase())?.[1] : undefined;
  if (own) {
    const d = densityOf(own);
    if (d === undefined) return `Unknown material "${own}" for ${name}: give \`density\` in g/cm³, or one of PLA, LW-PLA, PETG, ABS, ASA, TPU, nylon, PC, POM, resin, aluminium, steel, stainless steel, brass, copper, titanium, wood, plywood, balsa, carbon fibre, EPO foam; or a stand-in block for a bought part: LiPo, Li-ion, brushless motor.`;
    return { material: own, density: d, assumed: false };
  }
  if (input.density !== undefined) return { material: input.material ?? `ρ ${input.density} g/cm³`, density: input.density, assumed: false };
  if (input.material) {
    const d = densityOf(input.material);
    if (d === undefined) return `Unknown material "${input.material}": give \`density\` in g/cm³ as well.`;
    return { material: input.material, density: d, assumed: false };
  }
  return { material: 'PLA', density: densityOf('PLA')!, assumed: true };
}

// ------------------------------------------------------------------------------ interference

function interference(state: CadState, l: Loaded, input: CadAssemblyInput): ToolResult {
  if (l.meshes.length < 2) return errorResult(`Only one body (${l.names[0]}): interference needs at least two. Return each part as its own body in the script's \`result\`.`);
  const clearance = input.clearance ?? 0.2;
  const tol = input.tolerance ?? 0.01;
  const t0 = performance.now();
  const bodies = l.meshes.map((m, i) => prepareBody(l.names[i]!, m));
  const pairs = checkInterference(bodies, { clearance, tolerance: tol });
  const ms = performance.now() - t0;
  const n = (p: { a: number; b: number }) => `${l.names[p.a]} / ${l.names[p.b]}`;
  const lines = [`${bodies.length} bodies, ${pairs.length} pairs (flag gaps < ${fmt(clearance, 3)} mm; contact tolerance ${fmt(tol, 3)} mm).`];
  const bad = pairs.filter((p) => p.kind === 'interfering');
  const touch = pairs.filter((p) => p.kind === 'touching');
  const close = pairs.filter((p) => p.kind === 'close');
  const clear = pairs.filter((p) => p.kind === 'clear');
  if (bad.length) {
    lines.push(`INTERFERING (${bad.length}):`);
    for (const p of bad.sort((x, y) => y.overlap!.volume - x.overlap!.volume)) {
      const o = p.overlap!;
      const size = [o.hi[0] - o.lo[0], o.hi[1] - o.lo[1], o.hi[2] - o.lo[2]];
      const k = size.indexOf(Math.min(...size));
      lines.push(`- ${n(p)}: ${fmt(o.volume, 3)} mm³ overlap around ${vec(o.centre)}; overlap box ${size.map((s) => fmt(s)).join(' x ')} from ${vec(o.lo)}; thinnest along ${'xyz'[k]} (~${fmt(size[k]!, 3)} mm).${o.depth ? ` The surfaces sink ${fmt(o.typicalDepth ?? o.depth, 3)} mm into each other${o.depth > (o.typicalDepth ?? 0) * 1.2 ? ` (up to ${fmt(o.depth, 3)} at corners)` : ''}: a fit too tight by that much per side. Make it ${fmt((o.typicalDepth ?? o.depth) + 0.2, 2)} mm looser per side for a printed sliding fit (0.2 mm clearance), or ${fmt((o.typicalDepth ?? o.depth) + 0.1, 2)} for a snug one.` : ''}`);
    }
  }
  if (touch.length) {
    lines.push(`TOUCHING (${touch.length}):`);
    for (const p of touch) lines.push(`- ${n(p)}: contact near ${vec(p.gap!.onA)}`);
  }
  if (close.length) {
    lines.push(`CLEARANCE < ${fmt(clearance, 3)} mm (${close.length}):`);
    for (const p of close.sort((x, y) => x.gap!.distance - y.gap!.distance)) lines.push(`- ${n(p)}: gap ${fmt(p.gap!.distance, 3)} mm between ${vec(p.gap!.onA)} and ${vec(p.gap!.onB)}`);
  }
  const near = clear.filter((p) => p.gap).sort((x, y) => x.gap!.distance - y.gap!.distance);
  lines.push(`Clear: ${clear.length} pair${clear.length === 1 ? '' : 's'}${near.length ? `; nearest gaps ${near.slice(0, 5).map((p) => `${n(p)} ${fmt(p.gap!.distance, 3)} mm`).join(', ')}` : ''}.`);
  lines.push(bad.length ? 'Fix the interferences first: a printed or machined part cannot occupy the same space as its neighbour.' : 'No interference.');
  lines.push(`(${fmt(ms, 0)} ms)`);
  if (l.fromBuild && state.last) {
    const range = Math.max(0.3, clearance * 2);
    const field = interferenceField(bodies, range);
    state.setOverlay({
      label: 'interference (+) / clearance (−)',
      unit: 'mm',
      values: field.values,
      geometry: field.geometry,
      min: -range,
      max: range,
      scale: 'diverging',
      xray: true,
      limit: clearance,
      note: `red: inside another part (depth); blue: gap to the nearest part; white: touching. Flagged gap ${fmt(clearance, 3)} mm.`,
      forBuild: state.last.meshes,
    });
    lines.push('Shown in colour on the parts in the live view (/view): red = collision, drawn through the parts in front of it.');
  }
  return { content: lines.join('\n'), summary: bad.length ? `${bad.length} interfering, ${close.length} tight` : `no interference, ${close.length} tight, ${touch.length} touching` };
}

// ------------------------------------------------------------------------------ motion

function motion(l: Loaded, input: CadAssemblyInput): ToolResult {
  if (!input.body) return errorResult('Name the moving `body` (name or number).');
  const mi = findBody(l.names, input.body);
  if (mi === undefined) return errorResult(`No body "${input.body}". Bodies: ${l.names.map((n, i) => `${i + 1} ${n}`).join(', ')}.`);
  const type = input.motion ?? 'rotate';
  const axis = vec3(input.axis, 'axis');
  if (typeof axis === 'string') return errorResult(axis);
  if (!axis || Math.hypot(...axis) === 0) return errorResult(`Give the ${type === 'rotate' ? 'rotation axis' : 'direction of travel'} as \`axis\` [x, y, z].`);
  const point = vec3(input.point, 'point');
  if (typeof point === 'string') return errorResult(point);
  const range = input.range ?? (type === 'rotate' ? [0, 180] : undefined);
  if (!range || range.length !== 2 || !range.every(Number.isFinite)) return errorResult('Give `range` [from, to]: degrees for rotate, mm for translate.');
  let others: number[] = l.names.map((_, i) => i).filter((i) => i !== mi);
  if (input.against?.length) {
    const picked: number[] = [];
    for (const a of input.against) {
      const j = findBody(l.names, a);
      if (j === undefined) return errorResult(`No body "${a}". Bodies: ${l.names.join(', ')}.`);
      if (j !== mi) picked.push(j);
    }
    others = picked;
  }
  if (!others.length) return errorResult('No other body to check against.');
  const tol = input.tolerance ?? 0.01;
  const spec: MotionSpec = { type, axis, point };
  const t0 = performance.now();
  const moving = prepareBody(l.names[mi]!, l.meshes[mi]!);
  const fixed: AsmBody[] = others.map((j) => prepareBody(l.names[j]!, l.meshes[j]!));
  const prep = performance.now() - t0;
  const res = sweep(moving, fixed, spec, [range[0]!, range[1]!], { steps: input.steps, tolerance: tol });
  const u = type === 'rotate' ? '°' : ' mm';
  const f = (t: number) => `${fmt(t, type === 'rotate' ? 2 : 3)}${u}`;
  const stepSize = (res.to - res.from) / res.steps;
  const lines = [
    `Sweep of "${moving.name}": ${type === 'rotate' ? `rotate about axis ${vec(axis, 3)} through ${vec(point ?? [0, 0, 0])} (right-hand rule)` : `translate along ${vec(axis, 3)}`}, ${f(res.from)}..${f(res.to)} in ${res.steps} steps of ${f(stepSize)}, against ${fixed.map((b) => b.name).join(', ')}; contact = more than ${fmt(tol, 3)} mm deep.`,
  ];
  if (res.start) {
    lines.push(`It already collides with "${fixed[res.start.with]!.name}" at ${f(res.startAt)} (near ${vec(res.start.at)}, ${fmt(res.start.depth, 3)} mm deep). Fix the assembled position first (CadAssembly what: "interference").`);
  } else {
    const side = (c: typeof res.forward, end: number, label: string) =>
      c
        ? `${label}: free ${f(res.startAt)}..${f(c.t)}; hits "${fixed[c.with]!.name}" at ${f(c.t)} near ${vec(c.at)}.`
        : `${label}: free all the way to ${f(end)} (end of range).`;
    if (res.to !== res.startAt) lines.push(side(res.forward, res.to, `Towards ${f(res.to)}`));
    if (res.from !== res.startAt) lines.push(side(res.backward, res.from, `Towards ${f(res.from)}`));
    const lo = res.backward ? res.backward.t : res.from, hi = res.forward ? res.forward.t : res.to;
    lines.push(`Free range: ${f(lo)}..${f(hi)}${res.forward || res.backward ? ' (contacts refined by bisection)' : ''}.`);
    lines.push('Between steps a thin part could pass through unseen: use more steps if a wall is thinner than the travel per step.');
  }
  lines.push(`(${res.tests} poses, ${res.probes} point tests, ${fmt(res.ms, 0)} ms sweep + ${fmt(prep, 0)} ms setup)`);
  const summary = res.start ? 'collides at start' : `free ${f(res.backward ? res.backward.t : res.from)}..${f(res.forward ? res.forward.t : res.to)}`;
  return { content: lines.join('\n'), summary };
}

// ------------------------------------------------------------------------------ mass

function massOf(l: Loaded, input: CadAssemblyInput): ToolResult {
  const lines: string[] = [];
  let M = 0;
  const S: Vec3 = [0, 0, 0];
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let assumed = false;
  const rows: { name: string; p: MassProperties; m: number; material: string }[] = [];
  for (let i = 0; i < l.meshes.length; i++) {
    const name = l.names[i]!;
    const mat = materialFor(input, name);
    if (typeof mat === 'string') return errorResult(mat);
    assumed ||= mat.assumed;
    const p = massProperties(l.meshes[i]!);
    if (p.volume < 0) {
      // Inward-facing triangles: flip signs so the numbers still mean something.
      p.volume = -p.volume;
      p.covariance = p.covariance.map((r) => r.map((v) => -v));
      p.inertia = p.inertia.map((r) => r.map((v) => -v));
    }
    const rho = mat.density * 1e-6; // kg/mm³
    const m = p.volume * rho;
    rows.push({ name, p, m, material: mat.material });
    M += m;
    for (let k = 0; k < 3; k++) S[k]! += m * p.centroid[k]!;
    // Second moments about the origin, to combine bodies.
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a]![b]! += rho * p.covariance[a]![b]! + m * p.centroid[a]! * p.centroid[b]!;
  }
  const axisName = (v: Vec3) => {
    for (let k = 0; k < 3; k++) if (Math.abs(v[k]!) > 0.9995) return 'xyz'[k]!;
    return vec(v, 3);
  };
  lines.push(`Mass properties (exact for the meshes; materials solid${assumed ? ', PLA assumed where none was given: pass `material` or `materials`' : ''}). Inertia in kg·mm² about each centre of gravity.`);
  for (const r of rows) {
    const pm = principalMoments(r.p.inertia.map((row) => row.map((v) => v * (r.m / r.p.volume))));
    lines.push(`- ${r.name} (${r.material}): ${fmt(r.p.volume, 1)} mm³, ${fmt(r.m * 1000, 2)} g, CoG ${vec(r.p.centroid)}, principal ${pm.moments.map((v) => fmt(v, 3)).join(' / ')} about ${pm.axes.map(axisName).join(' / ')}`);
  }
  if (rows.length > 1 && M > 0) {
    const cg: Vec3 = [S[0] / M, S[1] / M, S[2] / M];
    const cov = C.map((row, a) => row.map((v, b) => v - M * cg[a]! * cg[b]!));
    const tr = cov[0]![0]! + cov[1]![1]! + cov[2]![2]!;
    const I = cov.map((row, a) => row.map((v, b) => (a === b ? tr : 0) - v));
    const pm = principalMoments(I);
    lines.push(`Total: ${fmt(M * 1000, 2)} g, CoG ${vec(cg)}, principal ${pm.moments.map((v) => fmt(v, 3)).join(' / ')} kg·mm² about ${pm.axes.map(axisName).join(' / ')}.`);
    lines.push(`Inertia tensor about the total CoG (kg·mm²): [${I.map((r) => r.map((v) => fmt(v, 3)).join(', ')).join('; ')}]`);
    lines.push(...balanceLines(l, rows, cg, M));
  }
  return { content: lines.join('\n'), summary: `${fmt(M * 1000, 1)} g total` };
}

/**
 * Aircraft balance: where the CoG sits on the wing's mean aerodynamic chord, and what to move to
 * fix it. A conventional plane with a tail flies stably with the CoG at about 25-33% of the MAC
 * (trainers near 25-30%); further aft it is tail-heavy and pitches up uncontrollably, further
 * forward it is nose-heavy and needs lots of up-elevator.
 */
function balanceLines(l: Loaded, rows: { name: string; p: MassProperties; m: number }[], cg: Vec3, M: number): string[] {
  const wi = l.names.findIndex((n) => /wing/i.test(n) && !/nut|let\b/i.test(n));
  if (wi < 0) return [];
  const w = wingPlanform(l.meshes[wi]!);
  if (!w) return [];
  const a = w.chordAxis;
  const ax = 'xyz'[a]!;
  const pct = (w.forward * (cg[a]! - w.macLe)) / w.mac * 100;
  const out = [`Balance on ${l.names[wi]}: span ${fmt(w.span, 0)} mm, area ${fmt(w.area / 100, 0)} cm², mean aerodynamic chord ${fmt(w.mac, 1)} mm with its leading edge at ${ax} = ${fmt(w.macLe, 1)}. CoG at ${fmt(pct, 0)}% MAC (aim 25-33% for a plane with a tail; a flying wing wants about 15-20%).`];
  if (pct >= 25 && pct <= 33) return [...out, 'Balanced: inside the usual range.'];
  const target = 28;
  const shift = ((pct - target) / 100) * w.mac; // mm the CoG must move forward (negative: aft)
  const dir = shift > 0 ? 'forward' : 'back';
  const toward = (d: number) => `${fmt(Math.abs(d), 0)} mm ${d > 0 ? 'forward' : 'back'}`;
  out.push(`${pct > 33 ? 'Tail-heavy: it will pitch up and stall' : 'Nose-heavy: it will need a lot of up-elevator'}. Move the CoG ${fmt(Math.abs(shift), 0)} mm ${dir} (to 28% MAC). Any one of:`);
  const mw = rows[wi]!.m;
  const movable = rows.map((r, i) => ({ ...r, i })).filter((r) => r.i !== wi && /batt|lipo|pack|motor|servo|ballast|receiver|esc/i.test(r.name)).sort((x, y) => y.m - x.m);
  for (const r of movable.slice(0, 2)) out.push(`- move ${r.name} (${fmt(r.m * 1000, 0)} g) ${toward((shift * M) / r.m)}`);
  if (M > mw) out.push(`- move the wing ${toward(-shift / (1 - mw / M))}`);
  const nose = Math.min(...rows.map((r) => r.p.centroid[a]! * w.forward));
  const arm = cg[a]! * w.forward - nose;
  if (shift > 0 && arm > 1) out.push(`- add about ${fmt((shift * M * 1000) / (arm - shift), 0)} g of nose weight at ${ax} ≈ ${fmt(nose * w.forward, 0)}`);
  return out;
}

// ------------------------------------------------------------------------------ BOM

interface BomFileItem {
  name: string;
  qty: number;
  standard?: string;
  material?: string;
  note?: string;
  supplier?: string;
  partNumber?: string;
}

function readBomFile(script: string | undefined): { items: BomFileItem[]; file?: string; error?: string } {
  if (!script) return { items: [] };
  const dir = path.dirname(script);
  const base = path.basename(script, path.extname(script));
  for (const file of [path.join(dir, `${base}.bom.json`), `${script}.bom.json`]) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      const list = Array.isArray(raw) ? raw : (raw as { items?: unknown }).items;
      if (!Array.isArray(list)) return { items: [], file, error: 'expected an array of items, or { "items": [...] }' };
      const items: BomFileItem[] = [];
      for (const [i, it] of list.entries()) {
        const o = it as Record<string, unknown>;
        if (typeof o?.name !== 'string' || !o.name.trim()) return { items: [], file, error: `item ${i + 1} has no name` };
        const qty = o.qty === undefined ? 1 : Number(o.qty);
        if (!Number.isFinite(qty) || qty <= 0) return { items: [], file, error: `item ${i + 1} (${o.name}): qty must be a positive number` };
        const str = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : undefined);
        items.push({ name: o.name.trim(), qty, standard: str('standard'), material: str('material'), note: str('note'), supplier: str('supplier'), partNumber: str('partNumber') ?? str('part_number') ?? str('pn') });
      }
      return { items, file };
    } catch (e) {
      return { items: [], file, error: (e as Error).message };
    }
  }
  return { items: [] };
}

interface BomRow {
  item: number;
  name: string;
  qty: number;
  source: 'made' | 'bought';
  material: string;
  standard: string;
  massEach?: number;
  volumeEach?: number;
  note: string;
  supplier: string;
  partNumber: string;
}

const csvCell = (s: string | number | undefined) => {
  const v = s === undefined ? '' : String(s);
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
};
const mdCell = (s: string | number | undefined) => (s === undefined ? '' : String(s)).replace(/\|/g, '\\|');

function bom(l: Loaded, input: CadAssemblyInput, ctx: ToolContext): ToolResult {
  const groups = groupBodies(l.meshes);
  const rows: BomRow[] = [];
  let assumed = false;
  for (const g of groups) {
    const names = [...new Set(g.members.map((i) => l.names[i]!.replace(/#\d+$/, '')))];
    const mat = materialFor(input, l.names[g.members[0]!]!);
    if (typeof mat === 'string') return errorResult(mat);
    assumed ||= mat.assumed;
    rows.push({
      item: rows.length + 1,
      name: names.join(' / '),
      qty: g.members.length,
      source: 'made',
      material: mat.material,
      standard: '',
      volumeEach: g.volume,
      massEach: g.volume * mat.density * 1e-3,
      note: g.members.length > 1 && names.length > 1 ? `same shape: ${g.members.map((i) => l.names[i]).join(', ')}` : '',
      supplier: '',
      partNumber: '',
    });
  }
  const extra = readBomFile(l.script);
  if (extra.error) return errorResult(`Could not read ${extra.file ? shortPath(ctx, extra.file) : 'the BOM file'}: ${extra.error}.`);
  for (const it of extra.items) {
    rows.push({ item: rows.length + 1, name: it.name, qty: it.qty, source: 'bought', material: it.material ?? '', standard: it.standard ?? '', note: it.note ?? '', supplier: it.supplier ?? '', partNumber: it.partNumber ?? '' });
  }
  const header = ['Item', 'Part', 'Qty', 'Make/Buy', 'Material', 'Standard', 'Volume each (mm³)', 'Mass each (g)', 'Mass total (g)', 'Note', 'Supplier', 'Supplier part no.'];
  const cells = (r: BomRow) => [
    r.item,
    r.name,
    r.qty,
    r.source === 'made' ? 'make' : 'buy',
    r.material,
    r.standard,
    r.volumeEach === undefined ? '' : fmt(r.volumeEach, 1),
    r.massEach === undefined ? '' : fmt(r.massEach, 2),
    r.massEach === undefined ? '' : fmt(r.massEach * r.qty, 2),
    r.note,
    r.supplier,
    r.partNumber,
  ];
  const csv = [header.map(csvCell).join(','), ...rows.map((r) => cells(r).map(csvCell).join(','))].join('\n') + '\n';
  const made = rows.filter((r) => r.source === 'made').reduce((s, r) => s + (r.massEach ?? 0) * r.qty, 0);
  const md = [
    `# Bill of materials${l.script ? `: ${path.basename(l.script)}` : ''}`,
    '',
    `| ${header.map(mdCell).join(' | ')} |`,
    `|${header.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${cells(r).map(mdCell).join(' | ')} |`),
    '',
    `Made parts: ${fmt(made, 1)} g in all (solid material${assumed ? '; PLA assumed' : ''}). Bought parts are listed from ${extra.file ? path.basename(extra.file) : 'no BOM file'}; their mass is not included.`,
    '',
  ].join('\n');
  const lines: string[] = [];
  if (l.outDir) {
    try {
      fs.mkdirSync(l.outDir, { recursive: true });
      fs.writeFileSync(path.join(l.outDir, 'bom.csv'), csv);
      fs.writeFileSync(path.join(l.outDir, 'bom.md'), md);
      lines.push(`Wrote ${shortPath(ctx, path.join(l.outDir, 'bom.csv'))} and bom.md.`);
    } catch (e) {
      lines.push(`Could not write the BOM files: ${(e as Error).message}`);
    }
  }
  lines.push(`#  qty  part  [material | standard]  mass each`);
  for (const r of rows) lines.push(`${r.item}. ${r.qty} x ${r.name}  [${r.source === 'made' ? r.material : r.standard || r.material || 'bought'}]${r.massEach !== undefined ? `  ${fmt(r.massEach, 1)} g` : ''}${r.partNumber ? `  ${r.supplier} ${r.partNumber}`.trimEnd() : ''}${r.note ? `  (${r.note})` : ''}`);
  lines.push(`${l.meshes.length} bodies → ${groups.length} distinct made part${groups.length === 1 ? '' : 's'}; ${extra.items.length} bought line${extra.items.length === 1 ? '' : 's'}${extra.file ? ` from ${shortPath(ctx, extra.file)}` : l.script ? ` (add standard parts in ${path.basename(l.script, path.extname(l.script))}.bom.json next to the script: [{"name", "qty", "standard": "ISO 4762 M3x10", "material"?, "note"?}])` : ''}.`);
  if (assumed) lines.push('Masses assume solid PLA: pass `material` (or `materials` per body) for the real one.');
  return { content: lines.join('\n'), summary: `${rows.length} BOM lines` };
}

// ------------------------------------------------------------------------------ tool

export function cadAssemblyTool(state: CadState): Tool<CadAssemblyInput> {
  return {
    name: 'CadAssembly',
    description:
      'Check an assembly: the bodies of the last CadRun build (or STL `files`). ' +
      'what: "interference" finds overlapping parts (volume, where), touching pairs and gaps under `clearance` (default 0.2 mm), and paints them in the live view; ' +
      '"motion" moves one `body` (rotate about `axis` through `point`, or translate along `axis`) over `range` [from, to] (degrees or mm) and reports the free range and the first contact each way; ' +
      '"bom" groups identical bodies with quantities and masses, adds bought parts from <script>.bom.json, writes bom.csv and bom.md; ' +
      '"mass" gives mass, centre of gravity and principal moments of inertia per body and in total.',
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['interference', 'motion', 'bom', 'mass'] },
        files: { type: 'array', items: { type: 'string' }, description: 'STL/OBJ/PLY meshes, one per part, instead of the last build.' },
        clearance: { type: 'number', description: 'interference: flag gaps smaller than this, mm. Default 0.2.' },
        tolerance: { type: 'number', description: 'Contact tolerance, mm: closer counts as touching, shallower penetration is not a collision. Default 0.01.' },
        body: { type: 'string', description: 'motion: the moving body (name or number).' },
        motion: { type: 'string', enum: ['rotate', 'translate'], description: 'motion: default rotate.' },
        axis: { type: 'array', items: { type: 'number' }, description: 'motion: rotation axis (right-hand rule) or direction of travel, [x, y, z].' },
        point: { type: 'array', items: { type: 'number' }, description: 'motion: a point on the rotation axis, mm. Default origin.' },
        range: { type: 'array', items: { type: 'number' }, description: 'motion: [from, to] in degrees or mm, from the assembled position (0). Default [0, 180] for rotate.' },
        steps: { type: 'number', description: 'motion: poses checked across the range before refining contacts. Default 100.' },
        against: { type: 'array', items: { type: 'string' }, description: 'motion: only these bodies. Default all others.' },
        material: { type: 'string', description: 'bom, mass: material of the made parts, e.g. PLA, PETG, aluminium 6061, steel. Default PLA.' },
        materials: { type: 'object', additionalProperties: { type: 'string' }, description: 'bom, mass: material per body name. A bought part (battery, motor) can be a stand-in block of its real size with material "LiPo" or "brushless motor", so the CoG comes out right.' },
        density: { type: 'number', description: 'bom, mass: density in g/cm³, overriding `material`.' },
      },
      required: ['what'],
      additionalProperties: false,
    },
    normalize(raw) {
      const out = { ...raw };
      for (const k of ['files', 'against']) if (typeof out[k] === 'string') out[k] = [out[k]];
      if (typeof out.body === 'number') out.body = String(out.body);
      for (const k of ['axis', 'point', 'range']) {
        if (typeof out[k] === 'string') {
          const nums = (out[k] as string).split(/[\s,;[\]()]+/).filter(Boolean).map(Number);
          if (nums.every(Number.isFinite)) out[k] = nums;
        }
      }
      if (typeof out.axis === 'string' || (typeof out.axis === 'object' && !Array.isArray(out.axis))) {
        const named: Record<string, number[]> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1], '-x': [-1, 0, 0], '-y': [0, -1, 0], '-z': [0, 0, -1] };
        if (typeof raw.axis === 'string' && named[raw.axis.trim().toLowerCase()]) out.axis = named[raw.axis.trim().toLowerCase()];
      }
      return out;
    },
    isReadOnly: (input) => input.what !== 'bom',
    label: (input) => (input.what === 'motion' && input.body ? `motion ${input.body}` : input.what),
    permission: (input, ctx) => {
      if (!input.files?.length) return null;
      const files = input.files.map((f) => resolvePath(ctx, f));
      return { tool: 'CadAssembly', kind: 'read', target: files[0], description: `Read ${files.map((f) => shortPath(ctx, f)).join(', ')}` };
    },
    async execute(input, ctx): Promise<ToolResult> {
      const l = load(state, input, ctx);
      if (typeof l === 'string') return errorResult(l);
      try {
        switch (input.what) {
          case 'interference':
            return interference(state, l, input);
          case 'motion':
            return motion(l, input);
          case 'mass':
            return massOf(l, input);
          case 'bom':
            return bom(l, input, ctx);
          default:
            return errorResult('`what` must be interference, motion, bom or mass.');
        }
      } catch (e) {
        return errorResult(`Assembly check failed: ${(e as Error).message}`);
      }
    },
  };
}
