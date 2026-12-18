/**
 * Part specs: what "done" means for a CAD task, the way tests are for code. A spec is a JSON file:
 *
 * {
 *   "target": ["print", "machining"],              // which check sets apply (either or both)
 *   "size": { "x": 60, "y": 40, "z": 8, "tolerance": 0.1 },   // overall bounding box, mm
 *   "volume": { "min": 15000, "max": 17000 },      // mm³
 *   "bodies": 1,                                    // number of separate bodies
 *   "holes": [{ "diameter": 6, "count": 4, "axis": "z", "tolerance": 0.1, "spacing": [50, 50, 30, 30, 58.3, 58.3] }],
 *   "print": { "bed": [220, 220, 250], "minWall": 1.2, "maxOverhang": 45, "maxOverhangArea": 50 },
 *   "machining": { "formats": ["step"] },
 *   "strength": { "material": "petg", "fixed": ["x-"], "loads": [{ "force": [0, 0, -75], "box": { "min": [100, -50, -1], "max": [130, 50, 1] } }], "minSafetyFactor": 2 },
 *   "assembly": { "noInterference": true, "minClearance": 0.3, "ignoreBelow": 1 },
 *   "mass": { "material": "pla", "max": 40, "cog": { "x": { "min": -5, "max": 5 } } },
 *   "balance": { "wing": "wing", "materials": { "wing": "lw-pla", "battery": "lipo" }, "material": "pla", "macPercent": [25, 33] },
 *   "reference": { "file": "reference/car.stl", "maxDeviation": 2, "percentile": 95 }
 * }
 *
 * Every field is optional. Print checks work on the mesh, so they run on every kernel. Machining
 * checks need exact solids, and are reported as not applicable on mesh-only kernels.
 *
 * The engineering checks are computed from the built geometry with the same code as the tools:
 * - strength: CadSimulate's voxel FEA (fea.ts) on all bodies bonded (or `body`), at its default
 *   resolution unless `resolution` says otherwise. `fixed` takes bounding-box faces ("x-") or
 *   CadSimulate regions (box, point + radius, hole wall); a load is a CadSimulate load whose type
 *   defaults to "force". Passes when the safety factor is at least `minSafetyFactor` (default 2).
 * - assembly: every pair of bodies (CadAssembly interference). `noInterference` fails on any
 *   overlap above `ignoreBelow` mm³ (default 1 mm³ or 0.1% of the smallest body, whichever is
 *   larger: tessellated faces that are glued together overlap by a sliver); `minClearance` fails on pairs closer than that, touching ones included (only
 *   the listed `pairs` of body names, when given).
 * - mass: grams, from the meshes' exact volumes and a density per body (`materials` by body name,
 *   else `material`, else `density` in g/cm³; names as CadAssembly takes them), with optional
 *   bounds on the total centre of gravity per axis (mm).
 * - balance: the centre of gravity of all bodies (densities as for mass) on the mean aerodynamic
 *   chord of the `wing` body, in % from its leading edge (CadAssembly's balance line).
 * - reference: surface deviation from a reference mesh (STL, OBJ, PLY), both ways, after rigid
 *   alignment as MeshAnalyze compare does it (unless `align` is false). Passes when the
 *   `percentile` (default 95) of both directions is at most `maxDeviation` mm. A relative `file`
 *   is resolved against the checker's base folder (bench/ for the bench), else the working folder.
 */
import * as path from 'node:path';
import { cgOnMac, checkInterference, densityOf, massProperties, prepareBody, wingPlanform } from './assembly.ts';
import { analyze, materialFor, RESOLUTION, type FaceName, type Load, type Selection } from './fea.ts';
import type { BodyReport, KernelCaps, Vec3 } from './kernel.ts';
import { bboxOf, meshProperties, mergeMeshes, overhangs, section, wallThickness, type Mesh } from './mesh.ts';
import { alignSamples, applyRigid, IDENTITY, invert, loadScan, sampleMesh, TriangleGrid, type Rigid, type Samples, type Surface } from './scan.ts';

export interface Range {
  min?: number;
  max?: number;
}

export interface HoleSpec {
  diameter: number;
  count?: number;
  axis?: 'x' | 'y' | 'z';
  tolerance?: number;
  /** Offset of the cutting plane along the axis. Default: the middle of the part. */
  at?: number;
  /**
   * Distances between the centres of the matching holes, any order (a 31 mm square: [31, 31, 31,
   * 31, 43.84, 43.84]), within `spacingTolerance` (default 0.2 mm). Checks a bolt pattern without
   * fixing where the part sits.
   */
  spacing?: number[];
  spacingTolerance?: number;
}

export interface PartSpec {
  target?: ('print' | 'machining') | ('print' | 'machining')[];
  size?: { x?: number; y?: number; z?: number; tolerance?: number };
  volume?: Range;
  bodies?: number;
  holes?: HoleSpec[];
  print?: {
    /** Printer build volume, mm. */
    bed?: Vec3 | [number, number, number];
    /** Thinnest wall allowed, mm. */
    minWall?: number;
    /** Steepest overhang allowed without support, degrees from vertical. Default 45. */
    maxOverhang?: number;
    /** Overhanging area allowed, mm². Default 0 (any overhang is reported). */
    maxOverhangArea?: number;
  };
  machining?: {
    /** Formats that must be produced. Default ["step"]. */
    formats?: string[];
  };
  strength?: StrengthSpec;
  assembly?: AssemblySpec;
  mass?: MassSpec;
  balance?: BalanceSpec;
  reference?: ReferenceSpec;
}

/** Densities for the mass and balance checks. */
export interface MaterialsSpec {
  /** Material of every body without its own entry: PLA, PETG, aluminium, steel, balsa, LiPo, ... */
  material?: string;
  /** Material by body name. */
  materials?: Record<string, string>;
  /** g/cm³, for bodies with no material. */
  density?: number;
}

export interface StrengthSpec {
  /** CadSimulate material: pla, petg, abs, asa, pa12, pa6-cf, al6061-t6, al7075-t6, s235, ss304. */
  material: string;
  /** Supports: a bounding-box face ("x-") or a CadSimulate region. */
  fixed: (FaceName | Selection)[];
  /** CadSimulate loads; type defaults to "force". */
  loads: (Omit<Load, 'type'> & { type?: Load['type'] })[];
  /** Default 2. */
  minSafetyFactor?: number;
  /** Body name; default every body, bonded where they touch. */
  body?: string;
  /** Default "normal", CadSimulate's default, so the agent's own check and the grade agree. */
  resolution?: 'draft' | 'normal' | 'fine';
  /** Build direction of a printed part. Default z for printed materials. */
  layerAxis?: 'x' | 'y' | 'z';
}

export interface AssemblySpec {
  noInterference?: boolean;
  /** Smallest gap allowed between bodies, mm. Touching counts as 0. */
  minClearance?: number;
  /** Overlaps below this volume (mm³) are tessellation noise. Default 1 mm³ or 0.1% of the smallest body, whichever is larger. */
  ignoreBelow?: number;
  /** Body-name pairs minClearance applies to. Default every pair. */
  pairs?: [string, string][];
}

export interface MassSpec extends MaterialsSpec {
  /** Grams. */
  min?: number;
  max?: number;
  /** Bounds on the centre of gravity, mm. */
  cog?: { x?: Range; y?: Range; z?: Range };
}

export interface BalanceSpec extends MaterialsSpec {
  /** Name of the wing body. */
  wing: string;
  /** Allowed centre of gravity, % of the mean aerodynamic chord from its leading edge. */
  macPercent: [number, number];
}

export interface ReferenceSpec {
  file: string;
  /** mm */
  maxDeviation: number;
  /** Default 95. */
  percentile?: number;
  /** Rigidly align the build to the reference first. Default true. */
  align?: boolean;
}

export type CheckStatus = 'pass' | 'fail' | 'skip';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface BuiltPart {
  bodies: BodyReport[];
  meshes: Mesh[];
  caps: KernelCaps;
  kernel: string;
  /** Folder a relative reference file is resolved against. Default: the working folder. */
  baseDir?: string;
}

const fmt = (n: number, digits = 2) => (Number.isInteger(n) ? String(n) : n.toFixed(digits).replace(/\.?0+$/, ''));

export function parseSpec(text: string): PartSpec {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`The spec is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('The spec must be a JSON object.');
  return raw as PartSpec;
}

function targets(spec: PartSpec): Set<string> {
  const t = spec.target;
  return new Set(Array.isArray(t) ? t : t ? [t] : []);
}

export function runChecks(spec: PartSpec, part: BuiltPart): CheckResult[] {
  const results: CheckResult[] = [];
  const all = mergeMeshes(part.meshes);
  const props = meshProperties(all);
  const want = targets(spec);
  if (spec.print) want.add('print');
  if (spec.machining) want.add('machining');

  if (spec.size) {
    const tol = spec.size.tolerance ?? 0.1;
    // Prefer the kernel's exact bounding box when every body has one.
    const exact = part.bodies.every((b) => b.bbox);
    const [lo, hi] = exact ? unionBox(part.bodies.map((b) => b.bbox!)) : bboxOf(all);
    (['x', 'y', 'z'] as const).forEach((axis, k) => {
      const expected = spec.size![axis];
      if (expected === undefined) return;
      const got = hi[k]! - lo[k]!;
      const ok = Math.abs(got - expected) <= tol;
      results.push({ name: `size ${axis}`, status: ok ? 'pass' : 'fail', detail: `${fmt(got, 3)} mm (want ${fmt(expected)} ± ${fmt(tol)})` });
    });
  }

  if (spec.volume) {
    const exactVolumes = part.bodies.map((b) => b.volume);
    const volume = exactVolumes.every((v) => typeof v === 'number') ? exactVolumes.reduce((s, v) => s + v!, 0) : props.volume;
    const ok = (spec.volume.min === undefined || volume >= spec.volume.min) && (spec.volume.max === undefined || volume <= spec.volume.max);
    results.push({ name: 'volume', status: ok ? 'pass' : 'fail', detail: `${fmt(volume, 1)} mm³ (want ${rangeText(spec.volume)})` });
  }

  if (spec.bodies !== undefined) {
    const n = part.bodies.length === 1 ? props.shells : part.bodies.length;
    results.push({ name: 'bodies', status: n === spec.bodies ? 'pass' : 'fail', detail: `${n} (want ${spec.bodies})` });
  }

  for (const hole of spec.holes ?? []) results.push(checkHole(all, hole));

  // Every part should be a closed solid, whatever it is for. Each body on its own: two bodies that
  // touch (a lid on its box) share edges in the merged mesh without either being open.
  const invalid = part.bodies.filter((b) => b.valid === false).map((b) => b.name);
  const perBody = part.meshes.length > 1 ? part.meshes.map((m) => meshProperties(m)) : [props];
  const open = perBody.reduce((s, p) => s + p.openEdges, 0);
  const nonManifold = perBody.reduce((s, p) => s + p.nonManifoldEdges, 0);
  const watertight = perBody.every((p) => p.watertight);
  results.push({
    name: 'closed solid',
    status: watertight && invalid.length === 0 ? 'pass' : 'fail',
    detail: watertight
      ? invalid.length
        ? `the kernel reports ${invalid.join(', ')} as invalid`
        : `watertight mesh${perBody.length > 1 ? `es (${perBody.length} bodies)` : ''}`
      : `${open} open and ${nonManifold} non-manifold edges`,
  });

  if (want.has('print')) {
    const p = spec.print ?? {};
    if (p.bed) {
      const fits = props.size.every((s, k) => s <= Number(p.bed![k]));
      results.push({ name: 'fits the bed', status: fits ? 'pass' : 'fail', detail: `${props.size.map((s) => fmt(s, 1)).join(' x ')} mm on ${p.bed.join(' x ')} mm` });
    }
    if (p.minWall !== undefined) {
      const t = wallThickness(all, { threshold: p.minWall });
      results.push({
        name: 'minimum wall',
        status: t.min >= p.minWall - 1e-6 ? 'pass' : 'fail',
        detail: `thinnest ${fmt(t.min, 2)} mm at (${t.at.map((c) => fmt(c, 1)).join(', ')}) (want ≥ ${fmt(p.minWall)})`,
      });
    }
    const angle = p.maxOverhang ?? 45;
    const o = overhangs(all, angle);
    const limit = p.maxOverhangArea ?? 0;
    results.push({
      name: `overhangs over ${angle}°`,
      status: o.area <= limit ? 'pass' : 'fail',
      detail:
        o.area > 0
          ? `${fmt(o.area, 1)} mm² needs support (allowed ${fmt(limit)}), mostly at z ${o.regions.map((r) => fmt(r.z, 1)).join(', ')}`
          : 'none',
    });
  }

  if (want.has('machining')) {
    const formats = spec.machining?.formats ?? ['step'];
    if (!part.caps.brep) {
      results.push({ name: 'exact solid', status: 'skip', detail: `${part.kernel} builds meshes only; machining output needs a B-rep kernel (build123d, CadQuery, smlibpy, FreeCAD)` });
    }
    for (const f of formats) {
      const can = part.caps.formats.includes(f);
      const written = part.bodies.every((b) => b.files[f]);
      results.push({
        name: `${f} output`,
        status: !can ? 'skip' : written ? 'pass' : 'fail',
        detail: !can ? `${part.kernel} cannot write ${f}` : written ? 'written' : `not written yet: export it with CadExport format "${f}"`,
      });
    }
  }

  if (spec.strength) results.push(guard('strength', () => checkStrength(spec.strength!, part)));
  if (spec.assembly) results.push(...guardMany('assembly', () => checkAssembly(spec.assembly!, part)));
  if (spec.mass) results.push(...guardMany('mass', () => checkMass(spec.mass!, part)));
  if (spec.balance) results.push(guard('balance', () => checkBalance(spec.balance!, part)));
  if (spec.reference) results.push(guard('reference shape', () => checkReference(spec.reference!, part)));
  return results;
}

/** A check that cannot run (bad spec, no such body) fails with the reason instead of throwing. */
function guard(name: string, fn: () => CheckResult): CheckResult {
  try {
    return fn();
  } catch (err) {
    return { name, status: 'fail', detail: (err as Error).message };
  }
}

function guardMany(name: string, fn: () => CheckResult[]): CheckResult[] {
  try {
    return fn();
  } catch (err) {
    return [{ name, status: 'fail', detail: (err as Error).message }];
  }
}

function bodyNames(part: BuiltPart): string[] {
  return part.meshes.map((_, i) => part.bodies[i]?.name ?? `body ${i + 1}`);
}

function findBody(names: string[], key: string): number {
  const k = key.toLowerCase();
  let i = names.findIndex((n) => n.toLowerCase() === k);
  if (i < 0) i = names.findIndex((n) => n.toLowerCase().replace(/#\d+$/, '') === k);
  if (i < 0) throw new Error(`no body "${key}" (bodies: ${names.join(', ')})`);
  return i;
}

// ------------------------------------------------------------------------------ strength

export function checkStrength(s: StrengthSpec, part: BuiltPart): CheckResult {
  const mat = materialFor(s.material, undefined);
  if (typeof mat === 'string') throw new Error(mat);
  const names = bodyNames(part);
  const mesh = s.body ? part.meshes[findBody(names, s.body)]! : part.meshes.length === 1 ? part.meshes[0]! : mergeMeshes(part.meshes);
  const fixed: Selection[] = (s.fixed ?? []).map((f) => (typeof f === 'string' ? { face: f } : f));
  const loads: Load[] = (s.loads ?? []).map((l) => ({ ...l, type: l.type ?? 'force' }));
  const [target, max] = RESOLUTION[s.resolution ?? 'normal'] ?? RESOLUTION.normal;
  const min = s.minSafetyFactor ?? 2;
  const r = analyze(mesh, { material: mat, fixed, loads, targetElements: target, maxElements: max, layerAxis: s.layerAxis ?? (mat.printed ? 'z' : undefined) });
  const sf = r.safetyFactor;
  return {
    name: 'strength',
    status: sf >= min ? 'pass' : 'fail',
    detail:
      `safety factor ${fmt(sf, 2)} in ${mat.name.replace(/ \(.*/, '')} (want ≥ ${fmt(min)})` +
      `${r.governing === 'layer adhesion' ? ', governed by layer adhesion' : ''}; design stress ${fmt(r.design.value, 1)} MPa at (${r.design.at.map((c) => fmt(c, 1)).join(', ')}), ` +
      `max deflection ${fmt(r.maxDisplacement.value, 3)} mm; ${r.elements} voxels of ${fmt(r.voxelSize, 2)} mm`,
  };
}

// ------------------------------------------------------------------------------ assembly

export function checkAssembly(s: AssemblySpec, part: BuiltPart): CheckResult[] {
  const names = bodyNames(part);
  if (part.meshes.length < 2) return [{ name: 'assembly', status: 'fail', detail: `${part.meshes.length} body: an assembly check needs the parts as separate bodies` }];
  // Glued curved faces, tessellated twice, overlap by a sliver whose volume grows with the area.
  const ignore = s.ignoreBelow ?? Math.max(1, 1e-3 * Math.min(...part.meshes.map((m) => Math.abs(massProperties(m).volume))));
  const clearance = s.minClearance ?? 0;
  const bodies = part.meshes.map((m, i) => prepareBody(names[i]!, m));
  const pairs = checkInterference(bodies, { clearance: Math.max(clearance, 0.01), tolerance: 0.01, searchLimit: Math.max(2, clearance * 2) });
  const label = (p: { a: number; b: number }) => `${names[p.a]} / ${names[p.b]}`;
  const out: CheckResult[] = [];
  if (s.noInterference) {
    const bad = pairs.filter((p) => p.kind === 'interfering' && (p.overlap?.volume ?? 0) > ignore);
    const noise = pairs.filter((p) => p.kind === 'interfering' && (p.overlap?.volume ?? 0) <= ignore).length;
    out.push({
      name: 'no interference',
      status: bad.length ? 'fail' : 'pass',
      detail: bad.length
        ? bad.map((p) => `${label(p)} overlap ${fmt(p.overlap!.volume, 2)} mm³ around (${p.overlap!.centre.map((c) => fmt(c, 1)).join(', ')})`).join('; ')
        : `${pairs.length} pairs clear${noise ? ` (${noise} with overlaps under ${fmt(ignore)} mm³ ignored as tessellation noise)` : ''}`,
    });
  }
  if (s.minClearance !== undefined) {
    const wanted = s.pairs?.map(([a, b]) => [findBody(names, a), findBody(names, b)].sort((x, y) => x - y).join(','));
    const gaps: string[] = [];
    let tightest = Infinity;
    for (const p of pairs) {
      if (wanted && !wanted.includes(`${p.a},${p.b}`)) continue;
      const g = p.kind === 'interfering' ? -(p.overlap?.typicalDepth ?? p.overlap?.depth ?? 0) : p.gap ? p.gap.distance : Infinity;
      tightest = Math.min(tightest, g);
      if (g < clearance) gaps.push(`${label(p)} ${p.kind === 'interfering' ? 'interfere' : `${fmt(g, 3)} mm`}`);
    }
    out.push({
      name: `clearance ≥ ${fmt(clearance)} mm`,
      status: gaps.length ? 'fail' : 'pass',
      detail: gaps.length ? `too close: ${gaps.join('; ')}` : Number.isFinite(tightest) ? `tightest gap ${fmt(tightest, 3)} mm` : 'every pair is far apart',
    });
  }
  return out;
}

// ------------------------------------------------------------------------------ mass and balance

function densities(s: MaterialsSpec, names: string[]): number[] {
  return names.map((name) => {
    const own = s.materials ? Object.entries(s.materials).find(([k]) => k.toLowerCase() === name.toLowerCase() || k.toLowerCase() === name.replace(/#\d+$/, '').toLowerCase())?.[1] : undefined;
    const material = own ?? s.material;
    if (material !== undefined) {
      const d = densityOf(material);
      if (d === undefined) throw new Error(`unknown material "${material}" for ${name}`);
      return d;
    }
    if (s.density !== undefined) return s.density;
    throw new Error(`no material for ${name}: give material, materials or density`);
  });
}

/** Total mass (g) and centre of gravity of all bodies. */
function massOf(s: MaterialsSpec, part: BuiltPart): { grams: number; cg: Vec3 } {
  const rho = densities(s, bodyNames(part));
  let m = 0;
  const S: Vec3 = [0, 0, 0];
  part.meshes.forEach((mesh, i) => {
    const p = massProperties(mesh);
    const mi = Math.abs(p.volume) * rho[i]! * 1e-3; // mm³ × g/cm³ → g
    m += mi;
    for (let k = 0; k < 3; k++) S[k]! += mi * p.centroid[k]!;
  });
  return { grams: m, cg: m > 0 ? [S[0] / m, S[1] / m, S[2] / m] : [0, 0, 0] };
}

export function checkMass(s: MassSpec, part: BuiltPart): CheckResult[] {
  const { grams, cg } = massOf(s, part);
  const out: CheckResult[] = [];
  if (s.min !== undefined || s.max !== undefined) {
    const ok = (s.min === undefined || grams >= s.min) && (s.max === undefined || grams <= s.max);
    out.push({ name: 'mass', status: ok ? 'pass' : 'fail', detail: `${fmt(grams, grams < 100 ? 2 : 1)} g (want ${rangeText(s)})` });
  }
  if (s.cog) {
    const bad: string[] = [];
    (['x', 'y', 'z'] as const).forEach((axis, k) => {
      const r = s.cog![axis];
      if (r && ((r.min !== undefined && cg[k]! < r.min) || (r.max !== undefined && cg[k]! > r.max))) bad.push(`${axis} ${fmt(cg[k]!, 1)} (want ${rangeText(r)})`);
    });
    out.push({ name: 'centre of gravity', status: bad.length ? 'fail' : 'pass', detail: bad.length ? bad.join(', ') : `at (${cg.map((c) => fmt(c, 1)).join(', ')}) mm` });
  }
  if (!out.length) out.push({ name: 'mass', status: 'pass', detail: `${fmt(grams, grams < 100 ? 2 : 1)} g` });
  return out;
}

export function checkBalance(s: BalanceSpec, part: BuiltPart): CheckResult {
  const names = bodyNames(part);
  const wi = findBody(names, s.wing);
  const w = wingPlanform(part.meshes[wi]!);
  if (!w) throw new Error(`${names[wi]} does not look like a wing (span over 3 chords, chord over 2 thicknesses)`);
  const { cg } = massOf(s, part);
  const pct = cgOnMac(w, cg);
  const [lo, hi] = s.macPercent;
  return {
    name: 'balance',
    status: pct >= lo && pct <= hi ? 'pass' : 'fail',
    detail: `centre of gravity at ${fmt(pct, 1)}% of the ${fmt(w.mac, 1)} mm mean aerodynamic chord (want ${fmt(lo)}–${fmt(hi)}%)`,
  };
}

// ------------------------------------------------------------------------------ reference shape

const REFERENCE_SAMPLES = 6000;

export function checkReference(s: ReferenceSpec, part: BuiltPart): CheckResult {
  const file = path.isAbsolute(s.file) ? s.file : path.resolve(part.baseDir ?? process.cwd(), s.file);
  const ref = loadScan(file);
  if (ref.kind !== 'mesh') throw new Error(`${path.basename(file)} is a point cloud: the reference must be a mesh with faces`);
  const refSamples = sampleMesh(ref.mesh, REFERENCE_SAMPLES, 5);
  const refSurface = new TriangleGrid(ref.mesh);
  const build = mergeMeshes(part.meshes);
  const buildSamples = sampleMesh(build, REFERENCE_SAMPLES, 7);
  const buildSurface = new TriangleGrid(build);
  const q = s.percentile ?? 95;
  // Move the build onto the reference: the reference's frame is the one the task was set in.
  let motion: Rigid = IDENTITY;
  if (s.align ?? true) motion = alignSamples(buildSamples, refSurface, refSamples, s.maxDeviation).motion;
  const inv = invert(motion);
  const toRef = percentileDistance(buildSamples, refSurface, motion, q);
  const fromRef = percentileDistance(refSamples, buildSurface, inv, q);
  const worst = Math.max(toRef, fromRef);
  return {
    name: 'reference shape',
    status: worst <= s.maxDeviation ? 'pass' : 'fail',
    detail: `${fmt(q)}th percentile deviation from ${path.basename(file)}: ${fmt(toRef, 2)} mm build → reference, ${fmt(fromRef, 2)} mm reference → build (want ≤ ${fmt(s.maxDeviation)})`,
  };
}

function percentileDistance(a: Samples, b: Surface, move: Rigid, q: number): number {
  const d = new Float64Array(a.count);
  for (let i = 0; i < a.count; i++) d[i] = b.nearest(applyRigid(move, [a.points[i * 3]!, a.points[i * 3 + 1]!, a.points[i * 3 + 2]!])).distance;
  d.sort();
  return d[Math.min(a.count - 1, Math.max(0, Math.ceil((q / 100) * a.count) - 1))]!;
}

function unionBox(boxes: [Vec3, Vec3][]): [Vec3, Vec3] {
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const [a, b] of boxes) {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, a[k]!);
      hi[k] = Math.max(hi[k]!, b[k]!);
    }
  }
  return [lo, hi];
}

function rangeText(r: Range): string {
  if (r.min !== undefined && r.max !== undefined) return `${fmt(r.min)}–${fmt(r.max)}`;
  if (r.min !== undefined) return `≥ ${fmt(r.min)}`;
  if (r.max !== undefined) return `≤ ${fmt(r.max)}`;
  return 'any';
}

/** Holes are found in a cross-section: circular loops that bound empty space. */
function checkHole(mesh: Mesh, hole: HoleSpec): CheckResult {
  const axis = hole.axis ?? 'z';
  const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  const [lo, hi] = bboxOf(mesh);
  const at = hole.at ?? (lo[k]! + hi[k]!) / 2;
  const tol = hole.tolerance ?? 0.1;
  const cut = section(mesh, axis, at);
  const round = cut.loops.filter((l) => l.area < 0 && l.circleDiameter !== undefined);
  const found = round.map((l) => l.circleDiameter!);
  const matchingLoops = round.filter((l) => Math.abs(l.circleDiameter! - hole.diameter) <= tol);
  const matching = matchingLoops.map((l) => l.circleDiameter!);
  let ok = hole.count === undefined ? matching.length > 0 : matching.length === hole.count;
  const others = found.filter((d) => Math.abs(d - hole.diameter) > tol);
  let pattern = '';
  if (hole.spacing?.length) {
    const st = hole.spacingTolerance ?? 0.2;
    const got: number[] = [];
    for (let i = 0; i < matchingLoops.length; i++)
      for (let j = i + 1; j < matchingLoops.length; j++) got.push(Math.hypot(matchingLoops[i]!.centre[0] - matchingLoops[j]!.centre[0], matchingLoops[i]!.centre[1] - matchingLoops[j]!.centre[1]));
    got.sort((a, b) => a - b);
    const want = [...hole.spacing].sort((a, b) => a - b);
    const fits = got.length === want.length && want.every((d, k) => Math.abs(d - got[k]!) <= st);
    ok &&= fits;
    pattern = `; centre spacing ${got.length ? got.map((d) => fmt(d, 2)).join(', ') : 'none'}${fits ? '' : ` (want ${want.map((d) => fmt(d, 2)).join(', ')} ± ${fmt(st)})`}`;
  }
  return {
    name: `holes ⌀${fmt(hole.diameter)} along ${axis}`,
    status: ok ? 'pass' : 'fail',
    detail:
      `${matching.length} found${hole.count !== undefined ? ` (want ${hole.count})` : ''} in the section at ${axis} = ${fmt(at, 2)}` +
      pattern +
      (others.length ? `; other round holes there: ${others.map((d) => `⌀${fmt(d, 2)}`).join(', ')}` : ''),
  };
}

export function formatChecks(results: CheckResult[]): string {
  const mark = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP' } as const;
  const failed = results.filter((r) => r.status === 'fail').length;
  const lines = results.map((r) => `${mark[r.status]}  ${r.name}: ${r.detail}`);
  lines.push('', failed ? `${failed} of ${results.length} checks failed.` : `All ${results.filter((r) => r.status === 'pass').length} checks passed.`);
  return lines.join('\n');
}
