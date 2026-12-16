/**
 * Part specs: what "done" means for a CAD task, the way tests are for code. A spec is a JSON file:
 *
 * {
 *   "target": ["print", "machining"],              // which check sets apply (either or both)
 *   "size": { "x": 60, "y": 40, "z": 8, "tolerance": 0.1 },   // overall bounding box, mm
 *   "volume": { "min": 15000, "max": 17000 },      // mm³
 *   "bodies": 1,                                    // number of separate bodies
 *   "holes": [{ "diameter": 6, "count": 4, "axis": "z", "tolerance": 0.1 }],
 *   "print": { "bed": [220, 220, 250], "minWall": 1.2, "maxOverhang": 45, "maxOverhangArea": 50 },
 *   "machining": { "formats": ["step"] }
 * }
 *
 * Every field is optional. Print checks work on the mesh, so they run on every kernel. Machining
 * checks need exact solids, and are reported as not applicable on mesh-only kernels.
 */
import type { BodyReport, KernelCaps, Vec3 } from './kernel.ts';
import { bboxOf, meshProperties, mergeMeshes, overhangs, section, wallThickness, type Mesh } from './mesh.ts';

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

  // Every part should be a closed solid, whatever it is for.
  const invalid = part.bodies.filter((b) => b.valid === false).map((b) => b.name);
  results.push({
    name: 'closed solid',
    status: props.watertight && invalid.length === 0 ? 'pass' : 'fail',
    detail: props.watertight
      ? invalid.length
        ? `the kernel reports ${invalid.join(', ')} as invalid`
        : 'watertight mesh'
      : `${props.openEdges} open and ${props.nonManifoldEdges} non-manifold edges`,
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
  return results;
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
  const found = cut.loops.filter((l) => l.area < 0 && l.circleDiameter !== undefined).map((l) => l.circleDiameter!);
  const matching = found.filter((d) => Math.abs(d - hole.diameter) <= tol);
  const ok = hole.count === undefined ? matching.length > 0 : matching.length === hole.count;
  const others = found.filter((d) => Math.abs(d - hole.diameter) > tol);
  return {
    name: `holes ⌀${fmt(hole.diameter)} along ${axis}`,
    status: ok ? 'pass' : 'fail',
    detail:
      `${matching.length} found${hole.count !== undefined ? ` (want ${hole.count})` : ''} in the section at ${axis} = ${fmt(at, 2)}` +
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
