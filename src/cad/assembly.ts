/**
 * Assembly checks on the bodies of one build: interference and clearance between every pair,
 * collision sweeps of a moving body (a lid on a hinge, a slider), mass properties (exact for the
 * closed triangle mesh) and the grouping a bill of materials needs.
 *
 * Inside tests cast a ray along +z through a 2D grid of the triangles' xy footprints and count the
 * crossings (parity): it does not care which way the triangles face, and the same column of
 * crossings gives exact overlap lengths along z for the interference volume.
 */
import { paintField } from './overlay.ts';
import type { Vec3 } from './kernel.ts';
import type { Mesh } from './mesh.ts';
import { sampleMesh, symmetricEigen, TriangleGrid, type Rigid } from './scan.ts';

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);

// ------------------------------------------------------------------------------ inside tests

/** A closed mesh that answers "is this point inside?" and "where is the surface along this vertical line?". */
export class Solid {
  readonly mesh: Mesh;
  readonly lo: Vec3;
  readonly hi: Vec3;
  private readonly nx: number;
  private readonly ny: number;
  private readonly cx: number;
  private readonly cy: number;
  private readonly start: Int32Array;
  private readonly items: Int32Array;
  /** A tiny fixed offset of every ray, so rays do not run exactly along shared edges. */
  private readonly ex: number;
  private readonly ey: number;
  private grid?: TriangleGrid;
  private readonly buf: number[] = [];

  constructor(mesh: Mesh) {
    this.mesh = mesh;
    const t = mesh.tris;
    const lo: Vec3 = [Infinity, Infinity, Infinity];
    const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < t.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (t[i + k]! < lo[k]!) lo[k] = t[i + k]!;
        if (t[i + k]! > hi[k]!) hi[k] = t[i + k]!;
      }
    }
    if (!mesh.count) {
      lo.fill(0);
      hi.fill(0);
    }
    this.lo = lo;
    this.hi = hi;
    const dx = Math.max(hi[0] - lo[0], 1e-9), dy = Math.max(hi[1] - lo[1], 1e-9);
    const diag = Math.hypot(dx, dy, hi[2] - lo[2]);
    this.ex = diag * 3.1734e-7;
    this.ey = diag * 1.9319e-7;
    // About two triangles per cell.
    const cells = Math.max(1, Math.min(mesh.count / 2, 512 * 512));
    const aspect = dx / dy;
    this.nx = Math.max(1, Math.min(512, Math.round(Math.sqrt(cells * aspect))));
    this.ny = Math.max(1, Math.min(512, Math.round(cells / this.nx)));
    this.cx = dx / this.nx;
    this.cy = dy / this.ny;
    const counts = new Int32Array(this.nx * this.ny + 1);
    const ranges = new Int32Array(mesh.count * 4).fill(-1);
    for (let i = 0; i < mesh.count; i++) {
      const o = i * 9;
      const x0 = t[o]!, y0 = t[o + 1]!, x1 = t[o + 3]!, y1 = t[o + 4]!, x2 = t[o + 6]!, y2 = t[o + 7]!;
      const area2 = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      // Faces seen edge-on from above are never crossed by a vertical ray.
      if (Math.abs(area2) <= 1e-12 * diag * diag) continue;
      const ax = this.cellX(Math.min(x0, x1, x2)), bx = this.cellX(Math.max(x0, x1, x2));
      const ay = this.cellY(Math.min(y0, y1, y2)), by = this.cellY(Math.max(y0, y1, y2));
      ranges.set([ax, bx, ay, by], i * 4);
      for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) counts[y * this.nx + x + 1]!++;
    }
    for (let c = 1; c < counts.length; c++) counts[c]! += counts[c - 1]!;
    this.start = counts;
    this.items = new Int32Array(counts[counts.length - 1]!);
    const fill = counts.slice(0, -1);
    for (let i = 0; i < mesh.count; i++) {
      if (ranges[i * 4]! < 0) continue;
      const [ax, bx, ay, by] = [ranges[i * 4]!, ranges[i * 4 + 1]!, ranges[i * 4 + 2]!, ranges[i * 4 + 3]!];
      for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) this.items[fill[y * this.nx + x]!++] = i;
    }
  }

  private cellX(x: number): number {
    return Math.min(this.nx - 1, Math.max(0, Math.floor((x - this.lo[0]) / this.cx)));
  }

  private cellY(y: number): number {
    return Math.min(this.ny - 1, Math.max(0, Math.floor((y - this.lo[1]) / this.cy)));
  }

  /** z of every crossing of the vertical line through (x, y), unsorted, into `out`. */
  private cross(x: number, y: number, out: number[]): void {
    out.length = 0;
    x += this.ex;
    y += this.ey;
    if (x < this.lo[0] || x > this.hi[0] || y < this.lo[1] || y > this.hi[1]) return;
    const c = this.cellY(y) * this.nx + this.cellX(x);
    const t = this.mesh.tris;
    for (let k = this.start[c]!; k < this.start[c + 1]!; k++) {
      const o = this.items[k]! * 9;
      const x0 = t[o]!, y0 = t[o + 1]!;
      const ux = t[o + 3]! - x0, uy = t[o + 4]! - y0, vx = t[o + 6]! - x0, vy = t[o + 7]! - y0;
      const d = ux * vy - vx * uy;
      const px = x - x0, py = y - y0;
      const w1 = (px * vy - vx * py) / d;
      if (w1 < 0 || w1 > 1) continue;
      const w2 = (ux * py - px * uy) / d;
      if (w2 < 0 || w1 + w2 > 1) continue;
      out.push(t[o + 2]! + w1 * (t[o + 5]! - t[o + 2]!) + w2 * (t[o + 8]! - t[o + 2]!));
    }
  }

  /** The point is inside the closed surface (ray parity). */
  inside(x: number, y: number, z: number): boolean {
    if (z > this.hi[2] || z < this.lo[2]) return false;
    this.cross(x, y, this.buf);
    let n = 0;
    for (const zc of this.buf) if (zc > z) n++;
    return (n & 1) === 1;
  }

  /** The stretches of the vertical line through (x, y) that are inside: [z0, z1, z2, z3, ...]. */
  intervals(x: number, y: number): number[] {
    const out: number[] = [];
    this.cross(x, y, out);
    out.sort((a, b) => a - b);
    if (out.length & 1) out.pop();
    return out;
  }

  /** Closest-point queries on the surface, built on first use. */
  surface(): TriangleGrid {
    this.grid ??= new TriangleGrid(this.mesh);
    return this.grid;
  }
}

// ------------------------------------------------------------------------------ bodies

export interface AsmBody {
  name: string;
  mesh: Mesh;
  solid: Solid;
  lo: Vec3;
  hi: Vec3;
  /** Points that stand for the surface in collision tests: vertices, points along edges, area samples. */
  probes: Float64Array;
  probeCount: number;
}

const prepared = new WeakMap<Mesh, AsmBody>();

/** Unique vertices of a mesh, and for each triangle corner the index of its vertex. */
export function uniqueVertices(mesh: Mesh): { verts: Float64Array; count: number; corner: Int32Array } {
  const map = new Map<string, number>();
  const corner = new Int32Array(mesh.count * 3);
  const out: number[] = [];
  const t = mesh.tris;
  for (let c = 0; c < mesh.count * 3; c++) {
    const key = `${t[c * 3]},${t[c * 3 + 1]},${t[c * 3 + 2]}`;
    let i = map.get(key);
    if (i === undefined) {
      i = out.length / 3;
      map.set(key, i);
      out.push(t[c * 3]!, t[c * 3 + 1]!, t[c * 3 + 2]!);
    }
    corner[c] = i;
  }
  return { verts: Float64Array.from(out), count: out.length / 3, corner };
}

/**
 * A body ready for assembly checks. Cached per mesh, so the grids are built once per build and reused
 * by every later check and every step of a motion sweep.
 */
export function prepareBody(name: string, mesh: Mesh, maxProbes = 30000): AsmBody {
  const hit = prepared.get(mesh);
  if (hit) return hit.name === name ? hit : { ...hit, name };
  const solid = new Solid(mesh);
  const { verts, count } = uniqueVertices(mesh);
  const diag = norm(sub(solid.hi, solid.lo)) || 1;
  const pts: number[] = Array.from(verts);
  // Points along edges catch edge-against-edge contacts that vertices alone miss.
  const t = mesh.tris;
  const seen = new Set<string>();
  const edges: [number, number][] = [];
  let total = 0;
  for (let i = 0; i < mesh.count; i++) {
    for (let e = 0; e < 3; e++) {
      const a = i * 3 + e, b = i * 3 + ((e + 1) % 3);
      const ka = `${t[a * 3]},${t[a * 3 + 1]},${t[a * 3 + 2]}`, kb = `${t[b * 3]},${t[b * 3 + 1]},${t[b * 3 + 2]}`;
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push([a, b]);
      total += Math.hypot(t[b * 3]! - t[a * 3]!, t[b * 3 + 1]! - t[a * 3 + 1]!, t[b * 3 + 2]! - t[a * 3 + 2]!);
    }
  }
  const samples = Math.min(4000, Math.max(500, Math.floor(maxProbes / 6)));
  const budget = Math.max(0, maxProbes - count - samples);
  const h = Math.max(diag / 200, total / Math.max(budget, 1));
  for (const [a, b] of edges) {
    const len = Math.hypot(t[b * 3]! - t[a * 3]!, t[b * 3 + 1]! - t[a * 3 + 1]!, t[b * 3 + 2]! - t[a * 3 + 2]!);
    const n = Math.floor(len / h);
    for (let s = 1; s <= n; s++) {
      const f = s / (n + 1);
      for (let k = 0; k < 3; k++) pts.push(t[a * 3 + k]! + f * (t[b * 3 + k]! - t[a * 3 + k]!));
    }
  }
  if (mesh.count) {
    const sm = sampleMesh(mesh, samples, 7);
    for (let i = 0; i < sm.count * 3; i++) pts.push(sm.points[i]!);
  }
  const body: AsmBody = { name, mesh, solid, lo: solid.lo, hi: solid.hi, probes: Float64Array.from(pts), probeCount: pts.length / 3 };
  prepared.set(mesh, body);
  return body;
}

function boxesOverlap(alo: Vec3, ahi: Vec3, blo: Vec3, bhi: Vec3, pad = 0): boolean {
  for (let k = 0; k < 3; k++) if (alo[k]! > bhi[k]! + pad || blo[k]! > ahi[k]! + pad) return false;
  return true;
}

/** Distance between two boxes (0 when they overlap). */
export function boxGap(alo: Vec3, ahi: Vec3, blo: Vec3, bhi: Vec3): number {
  let s = 0;
  for (let k = 0; k < 3; k++) {
    const g = Math.max(alo[k]! - bhi[k]!, blo[k]! - ahi[k]!, 0);
    s += g * g;
  }
  return Math.sqrt(s);
}

// ------------------------------------------------------------------------------ interference

export interface Overlap {
  /** mm³ */
  volume: number;
  /** Centre of the overlapping material. */
  centre: Vec3;
  /** Box around the overlapping material. */
  lo: Vec3;
  hi: Vec3;
  /** Deepest a surface point of one body sits inside the other, when found by probing. */
  depth?: number;
  /** Median depth of the sunk probe points: the per-side interference along faces. */
  typicalDepth?: number;
}

/**
 * Probe points of each body that lie inside the other deeper than tol: how deep, and where.
 */
export function penetration(a: AsmBody, b: AsmBody, tol: number): { depth: number; typical: number; at: Vec3; lo: Vec3; hi: Vec3 } | undefined {
  let depth = 0;
  const all: number[] = [];
  let at: Vec3 = [0, 0, 0];
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const [from, to] of [[a, b], [b, a]] as const) {
    const p = from.probes;
    for (let i = 0; i < from.probeCount; i++) {
      const x = p[i * 3]!, y = p[i * 3 + 1]!, z = p[i * 3 + 2]!;
      if (x < to.lo[0] || x > to.hi[0] || y < to.lo[1] || y > to.hi[1] || z < to.lo[2] || z > to.hi[2]) continue;
      if (!to.solid.inside(x, y, z)) continue;
      const d = to.solid.surface().nearest([x, y, z]).distance;
      if (d <= tol) continue;
      all.push(d);
      if (d > depth) {
        depth = d;
        at = [x, y, z];
      }
      lo[0] = Math.min(lo[0], x); lo[1] = Math.min(lo[1], y); lo[2] = Math.min(lo[2], z);
      hi[0] = Math.max(hi[0], x); hi[1] = Math.max(hi[1], y); hi[2] = Math.max(hi[2], z);
    }
  }
  if (!(depth > 0)) return undefined;
  // Corners sink deeper than the faces around them (√2 × for a square corner): the median is the
  // per-side interference to fix.
  all.sort((x, y) => x - y);
  return { depth, typical: all[Math.floor(all.length / 2)]!, at, lo, hi };
}

/**
 * Volume both solids occupy. Columns on a grid over the common box (`res` across the larger side);
 * along each column the overlap length is exact, so boxes aligned with the axes come out exact.
 * Stretches no longer than `tol` along a column count as contact, not overlap.
 */
export function overlapVolume(a: Solid, b: Solid, tol = 0, res = 160, region?: { lo: Vec3; hi: Vec3 }): Overlap | undefined {
  const lo: Vec3 = [Math.max(a.lo[0], b.lo[0]), Math.max(a.lo[1], b.lo[1]), Math.max(a.lo[2], b.lo[2])];
  const hi: Vec3 = [Math.min(a.hi[0], b.hi[0]), Math.min(a.hi[1], b.hi[1]), Math.min(a.hi[2], b.hi[2])];
  if (region) for (let k = 0; k < 3; k++) {
    lo[k] = Math.max(lo[k]!, region.lo[k]!);
    hi[k] = Math.min(hi[k]!, region.hi[k]!);
  }
  if (hi[0] - lo[0] <= tol || hi[1] - lo[1] <= tol || hi[2] - lo[2] <= tol) return undefined;
  const dx = hi[0] - lo[0], dy = hi[1] - lo[1];
  const nx = Math.max(1, Math.round((res * dx) / Math.max(dx, dy)));
  const ny = Math.max(1, Math.round((res * dy) / Math.max(dx, dy)));
  const cell = (dx / nx) * (dy / ny);
  let volume = 0, sx = 0, sy = 0, sz = 0;
  const olo: Vec3 = [Infinity, Infinity, Infinity], ohi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let j = 0; j < ny; j++) {
    const y = lo[1] + ((j + 0.5) * dy) / ny;
    for (let i = 0; i < nx; i++) {
      const x = lo[0] + ((i + 0.5) * dx) / nx;
      const ia = a.intervals(x, y);
      if (!ia.length) continue;
      const ib = b.intervals(x, y);
      if (!ib.length) continue;
      let p = 0, q = 0;
      while (p < ia.length && q < ib.length) {
        const z0 = Math.max(ia[p]!, ib[q]!), z1 = Math.min(ia[p + 1]!, ib[q + 1]!);
        if (z1 - z0 > tol) {
          const len = z1 - z0;
          volume += len * cell;
          sx += x * len * cell;
          sy += y * len * cell;
          sz += ((z0 + z1) / 2) * len * cell;
          const hx = dx / nx / 2, hy = dy / ny / 2;
          olo[0] = Math.min(olo[0], x - hx);
          ohi[0] = Math.max(ohi[0], x + hx);
          olo[1] = Math.min(olo[1], y - hy);
          ohi[1] = Math.max(ohi[1], y + hy);
          olo[2] = Math.min(olo[2], z0);
          ohi[2] = Math.max(ohi[2], z1);
        }
        if (ia[p + 1]! < ib[q + 1]!) p += 2;
        else q += 2;
      }
    }
  }
  if (volume <= 0) return undefined;
  return { volume, centre: [sx / volume, sy / volume, sz / volume], lo: olo, hi: ohi };
}

export interface Gap {
  distance: number;
  /** Closest points found on each body. */
  onA: Vec3;
  onB: Vec3;
}

/**
 * Smallest distance between the surfaces of two bodies that do not overlap, from each body's probe
 * points to the other's surface; only gaps up to `limit` are looked for. Exact when the closest
 * feature is a vertex against a face; within the edge-probe spacing for edge against edge.
 */
export function minGap(a: AsmBody, b: AsmBody, limit: number): Gap | undefined {
  let best: Gap | undefined;
  const pass = (from: AsmBody, to: AsmBody, flip: boolean) => {
    const grid = to.solid.surface();
    const p = from.probes;
    for (let i = 0; i < from.probeCount; i++) {
      const x = p[i * 3]!, y = p[i * 3 + 1]!, z = p[i * 3 + 2]!;
      const reach = best ? Math.min(best.distance, limit) : limit;
      if (x < to.lo[0] - reach || x > to.hi[0] + reach || y < to.lo[1] - reach || y > to.hi[1] + reach || z < to.lo[2] - reach || z > to.hi[2] + reach) continue;
      const n = grid.nearest([x, y, z]);
      if (n.distance <= limit && (!best || n.distance < best.distance)) best = flip ? { distance: n.distance, onA: n.point, onB: [x, y, z] } : { distance: n.distance, onA: [x, y, z], onB: n.point };
    }
  };
  pass(a, b, false);
  pass(b, a, true);
  return best;
}

export interface PairReport {
  a: number;
  b: number;
  kind: 'interfering' | 'touching' | 'close' | 'clear';
  overlap?: Overlap;
  /** Smallest gap found, when under the search limit. */
  gap?: Gap;
}

export interface InterferenceOptions {
  /** Gaps below this are flagged (mm). Default 0.2. */
  clearance?: number;
  /** Contact tolerance (mm): closer than this counts as touching. Default 0.01. */
  tolerance?: number;
  /** Gaps are measured up to this (mm), so the report can name the nearest neighbours. Default max(2, 5 × clearance). */
  searchLimit?: number;
}

/** Every pair of bodies: interference volume, contact, and the smallest clearance. */
export function checkInterference(bodies: AsmBody[], opts: InterferenceOptions = {}): PairReport[] {
  const clearance = opts.clearance ?? 0.2;
  const tol = opts.tolerance ?? 0.01;
  const limit = opts.searchLimit ?? Math.max(2, clearance * 5);
  const out: PairReport[] = [];
  for (let i = 0; i < bodies.length; i++) {
    for (let j = i + 1; j < bodies.length; j++) {
      const a = bodies[i]!, b = bodies[j]!;
      if (!boxesOverlap(a.lo, a.hi, b.lo, b.hi, limit)) {
        out.push({ a: i, b: j, kind: 'clear' });
        continue;
      }
      let overlap = overlapVolume(a.solid, b.solid, tol);
      // A thin overlap (a lid lip 0.2 mm too tight) can fall between the sampling columns: look
      // for probe points sunk into the other body, then measure the volume finely around them.
      if (!overlap || overlap.volume <= Math.max(1e-6, tol * tol * tol)) {
        const pen = penetration(a, b, tol);
        if (pen) {
          const pad = pen.depth * 2;
          const region = { lo: pen.lo.map((x) => x - pad) as Vec3, hi: pen.hi.map((x) => x + pad) as Vec3 };
          const side = Math.max(region.hi[0] - region.lo[0], region.hi[1] - region.lo[1]);
          const res = Math.min(1500, Math.max(160, Math.ceil((side / pen.depth) * 3)));
          overlap = overlapVolume(a.solid, b.solid, tol, res, region) ?? { volume: 0, centre: pen.at, lo: pen.lo, hi: pen.hi };
          overlap.depth = pen.depth;
          overlap.typicalDepth = pen.typical;
          if (overlap.volume <= Math.max(1e-6, tol * tol * tol)) overlap.volume = Math.max(overlap.volume, 0);
          out.push({ a: i, b: j, kind: 'interfering', overlap });
          continue;
        }
      }
      // Below ~tol³ is numerical noise along a shared face.
      if (overlap && overlap.volume > Math.max(1e-6, tol * tol * tol)) {
        out.push({ a: i, b: j, kind: 'interfering', overlap });
        continue;
      }
      const gap = minGap(a, b, limit);
      const kind = !gap ? 'clear' : gap.distance <= tol ? 'touching' : gap.distance < clearance ? 'close' : 'clear';
      out.push({ a: i, b: j, kind, gap });
    }
  }
  return out;
}

/**
 * Per triangle corner of each body: how far it is inside another body (positive) or the gap to the
 * nearest other body (negative), clamped to ±range. For the live viewer's diverging scale: red where
 * parts collide, blue where they clear.
 */
/**
 * Depth inside another body (positive) or gap to the nearest one (negative, down to -range),
 * on refined copies of the bodies' meshes, so a small collision shows as a spot, not a smear.
 */
export function interferenceField(bodies: AsmBody[], range: number): { geometry: Float32Array[]; values: Float32Array[] } {
  return paintField(bodies.map((b) => b.mesh), ([x, y, z], i) => {
    let value = -range;
    for (let j = 0; j < bodies.length; j++) {
      if (j === i) continue;
      const o = bodies[j]!;
      if (x < o.lo[0] - range || x > o.hi[0] + range || y < o.lo[1] - range || y > o.hi[1] + range || z < o.lo[2] - range || z > o.hi[2] + range) continue;
      const d = o.solid.surface().nearest([x, y, z]).distance;
      const s = o.solid.inside(x, y, z) ? d : -d;
      if (s > value) value = Math.min(range, s);
    }
    return value;
  });
}

// ------------------------------------------------------------------------------ motion

export interface MotionSpec {
  type: 'rotate' | 'translate';
  /** Rotation axis, or direction of travel. Need not be unit length. */
  axis: Vec3;
  /** A point on the rotation axis. */
  point?: Vec3;
}

/** The rigid motion at parameter t (degrees for a rotation, mm for a translation). */
export function motionAt(spec: MotionSpec, t: number): Rigid {
  const l = norm(spec.axis) || 1;
  const u: Vec3 = [spec.axis[0] / l, spec.axis[1] / l, spec.axis[2] / l];
  if (spec.type === 'translate') return { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [u[0] * t, u[1] * t, u[2] * t] };
  const a = (t * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a), C = 1 - c;
  const [x, y, z] = u;
  const r = [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
  const p = spec.point ?? [0, 0, 0];
  // p' = R (q - p) + p
  const tr: Vec3 = [p[0] - (r[0]! * p[0] + r[1]! * p[1] + r[2]! * p[2]), p[1] - (r[3]! * p[0] + r[4]! * p[1] + r[5]! * p[2]), p[2] - (r[6]! * p[0] + r[7]! * p[1] + r[8]! * p[2])];
  return { r, t: tr };
}

function inverse(m: Rigid): Rigid {
  const r = m.r;
  const rt = [r[0]!, r[3]!, r[6]!, r[1]!, r[4]!, r[7]!, r[2]!, r[5]!, r[8]!];
  const t = m.t;
  return { r: rt, t: [-(rt[0]! * t[0] + rt[1]! * t[1] + rt[2]! * t[2]), -(rt[3]! * t[0] + rt[4]! * t[1] + rt[5]! * t[2]), -(rt[6]! * t[0] + rt[7]! * t[1] + rt[8]! * t[2])] };
}

export interface Contact {
  /** Motion parameter (degrees or mm). */
  t: number;
  /** Index of the body hit, in `others`. */
  with: number;
  /** Where, in assembly coordinates. */
  at: Vec3;
  depth: number;
}

/**
 * The first contact found between the moving body (moved by m) and the others, or undefined when
 * it is free. Contact means a probe point of one body lies inside the other deeper than `tol`.
 */
export function collisionAt(moving: AsmBody, others: AsmBody[], m: Rigid, tol: number, stats?: { probes: number }): Contact | undefined {
  const r = m.r, tr = m.t;
  // Box of the moved body.
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const p: Vec3 = [c & 1 ? moving.hi[0] : moving.lo[0], c & 2 ? moving.hi[1] : moving.lo[1], c & 4 ? moving.hi[2] : moving.lo[2]];
    for (let k = 0; k < 3; k++) {
      const v = r[k * 3]! * p[0] + r[k * 3 + 1]! * p[1] + r[k * 3 + 2]! * p[2] + tr[k]!;
      if (v < lo[k]!) lo[k] = v;
      if (v > hi[k]!) hi[k] = v;
    }
  }
  const inv = inverse(m);
  const ir = inv.r, it = inv.t;
  for (let j = 0; j < others.length; j++) {
    const o = others[j]!;
    if (!boxesOverlap(lo, hi, o.lo, o.hi, tol)) continue;
    // The moving body's probes, moved, against the fixed body.
    const p = moving.probes;
    for (let i = 0; i < moving.probeCount; i++) {
      const px = p[i * 3]!, py = p[i * 3 + 1]!, pz = p[i * 3 + 2]!;
      const x = r[0]! * px + r[1]! * py + r[2]! * pz + tr[0];
      const y = r[3]! * px + r[4]! * py + r[5]! * pz + tr[1];
      const z = r[6]! * px + r[7]! * py + r[8]! * pz + tr[2];
      if (x < o.lo[0] || x > o.hi[0] || y < o.lo[1] || y > o.hi[1] || z < o.lo[2] || z > o.hi[2]) continue;
      if (stats) stats.probes++;
      if (!o.solid.inside(x, y, z)) continue;
      const depth = o.solid.surface().nearest([x, y, z]).distance;
      if (depth > tol) return { t: 0, with: j, at: [x, y, z], depth };
    }
    // The fixed body's probes, moved back into the moving body's frame.
    const q = o.probes;
    for (let i = 0; i < o.probeCount; i++) {
      const qx = q[i * 3]!, qy = q[i * 3 + 1]!, qz = q[i * 3 + 2]!;
      if (qx < lo[0] || qx > hi[0] || qy < lo[1] || qy > hi[1] || qz < lo[2] || qz > hi[2]) continue;
      const x = ir[0]! * qx + ir[1]! * qy + ir[2]! * qz + it[0];
      const y = ir[3]! * qx + ir[4]! * qy + ir[5]! * qz + it[1];
      const z = ir[6]! * qx + ir[7]! * qy + ir[8]! * qz + it[2];
      if (stats) stats.probes++;
      if (!moving.solid.inside(x, y, z)) continue;
      const depth = moving.solid.surface().nearest([x, y, z]).distance;
      if (depth > tol) return { t: 0, with: j, at: [qx, qy, qz], depth };
    }
  }
  return undefined;
}

export interface SweepResult {
  /** Contact already at the start position. */
  start?: Contact;
  /** First contact going towards `to` (undefined: free all the way). */
  forward?: Contact;
  /** First contact going towards `from` (undefined: free all the way). */
  backward?: Contact;
  from: number;
  to: number;
  startAt: number;
  steps: number;
  /** Collision tests run, and probe points tested in all. */
  tests: number;
  probes: number;
  ms: number;
}

/**
 * Move one body through a range of a rotation or translation and find where it first hits the
 * others, both ways from the start position (0, or the end of the range nearest 0). Each contact is
 * refined by bisection to `resolution`.
 */
export function sweep(moving: AsmBody, others: AsmBody[], spec: MotionSpec, range: [number, number], opts: { steps?: number; tolerance?: number; resolution?: number } = {}): SweepResult {
  const t0 = performance.now();
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]];
  const steps = Math.max(2, Math.floor(opts.steps ?? 100));
  const tol = opts.tolerance ?? 0.01;
  const resolution = opts.resolution ?? (spec.type === 'rotate' ? 0.01 : 0.001);
  const startAt = Math.min(Math.max(0, from), to);
  const stats = { probes: 0 };
  let tests = 0;
  const hit = (t: number) => {
    tests++;
    const c = collisionAt(moving, others, motionAt(spec, t), tol, stats);
    if (c) c.t = t;
    return c;
  };
  const result: SweepResult = { from, to, startAt, steps, tests: 0, probes: 0, ms: 0 };
  const start = hit(startAt);
  if (start) result.start = start;
  else {
    const dt = (to - from) / steps;
    const go = (end: number): Contact | undefined => {
      if (end === startAt) return undefined;
      const dir = Math.sign(end - startAt);
      let free = startAt;
      for (let k = 1; ; k++) {
        const t = Math.abs(k * dt) >= Math.abs(end - startAt) ? end : startAt + dir * k * dt;
        const c = hit(t);
        if (c) {
          // Bisect between the last free position and the first hit.
          let lo = free, hiT = t, best = c;
          while (Math.abs(hiT - lo) > resolution) {
            const mid = (lo + hiT) / 2;
            const cm = hit(mid);
            if (cm) {
              hiT = mid;
              best = cm;
            } else lo = mid;
          }
          return best;
        }
        free = t;
        if (t === end) return undefined;
      }
    };
    result.forward = go(to);
    result.backward = go(from);
  }
  result.tests = tests;
  result.probes = stats.probes;
  result.ms = performance.now() - t0;
  return result;
}

// ------------------------------------------------------------------------------ mass properties

export interface MassProperties {
  /** mm³ (negative when the triangles face inwards). */
  volume: number;
  area: number;
  /** Centre of volume, mm. */
  centroid: Vec3;
  /** Second moments of volume about the centroid, ∫ r_i r_j dV, mm⁵. */
  covariance: number[][];
  /** Inertia tensor per unit density about the centroid, mm⁵. */
  inertia: number[][];
}

/**
 * Volume, centroid and inertia of a closed triangle mesh, exact for the mesh (divergence theorem:
 * a sum of signed tetrahedra from a reference point to each triangle).
 */
export function massProperties(mesh: Mesh): MassProperties {
  const t = mesh.tris;
  // Reference point inside the part's box keeps the sums well conditioned.
  const ref: Vec3 = [0, 0, 0];
  if (mesh.count) {
    const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < t.length; i += 3) for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, t[i + k]!);
      hi[k] = Math.max(hi[k]!, t[i + k]!);
    }
    for (let k = 0; k < 3; k++) ref[k] = (lo[k]! + hi[k]!) / 2;
  }
  let V = 0, area = 0;
  const S: Vec3 = [0, 0, 0];
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const a: Vec3 = [t[o]! - ref[0], t[o + 1]! - ref[1], t[o + 2]! - ref[2]];
    const b: Vec3 = [t[o + 3]! - ref[0], t[o + 4]! - ref[1], t[o + 5]! - ref[2]];
    const c: Vec3 = [t[o + 6]! - ref[0], t[o + 7]! - ref[1], t[o + 8]! - ref[2]];
    const bc: Vec3 = [b[1] * c[2] - b[2] * c[1], b[2] * c[0] - b[0] * c[2], b[0] * c[1] - b[1] * c[0]];
    const det = dot(a, bc);
    const ab = sub(b, a), ac = sub(c, a);
    area += norm([ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]]) / 2;
    V += det / 6;
    const s: Vec3 = [a[0] + b[0] + c[0], a[1] + b[1] + c[1], a[2] + b[2] + c[2]];
    for (let k = 0; k < 3; k++) S[k]! += (det / 24) * s[k]!;
    // ∫ x x^T over the tetrahedron (0, a, b, c) = det/120 (a a^T + b b^T + c c^T + s s^T)
    for (let p = 0; p < 3; p++)
      for (let q = p; q < 3; q++) C[p]![q]! += (det / 120) * (a[p]! * a[q]! + b[p]! * b[q]! + c[p]! * c[q]! + s[p]! * s[q]!);
  }
  for (let p = 0; p < 3; p++) for (let q = 0; q < p; q++) C[p]![q] = C[q]![p]!;
  const cen: Vec3 = V !== 0 ? [S[0] / V, S[1] / V, S[2] / V] : [0, 0, 0];
  const cov = C.map((row, p) => row.map((v, q) => v - V * cen[p]! * cen[q]!));
  const tr = cov[0]![0]! + cov[1]![1]! + cov[2]![2]!;
  const inertia = cov.map((row, p) => row.map((v, q) => (p === q ? tr : 0) - v));
  return { volume: V, area, centroid: [cen[0] + ref[0], cen[1] + ref[1], cen[2] + ref[2]], covariance: cov, inertia };
}

/** Principal moments (ascending) and their axes (unit vectors) of an inertia tensor. */
export function principalMoments(inertia: number[][]): { moments: Vec3; axes: [Vec3, Vec3, Vec3] } {
  const s = Math.max(1e-300, ...inertia.flat().map(Math.abs));
  const { values, vectors } = symmetricEigen(inertia.map((r) => r.map((v) => v / s)));
  const axis = (i: number): Vec3 => [vectors[0]![i]!, vectors[1]![i]!, vectors[2]![i]!];
  return { moments: [values[0]! * s, values[1]! * s, values[2]! * s], axes: [axis(0), axis(1), axis(2)] };
}

/** Densities in g/cm³ of common materials (typical values; solid, 100% infill). */
export const DENSITY: Record<string, number> = {
  pla: 1.24,
  petg: 1.27,
  abs: 1.04,
  asa: 1.07,
  tpu: 1.21,
  'pa12': 1.01,
  nylon: 1.14,
  pc: 1.2,
  pom: 1.41,
  resin: 1.15,
  'aluminium': 2.7,
  'aluminium 6061': 2.7,
  'aluminium 7075': 2.81,
  steel: 7.85,
  'stainless steel': 7.93,
  brass: 8.5,
  copper: 8.96,
  titanium: 4.43,
  wood: 0.6,
  plywood: 0.68,
  balsa: 0.16,
  'carbon fibre': 1.55,
  'carbon fiber': 1.55,
  'lw-pla': 0.75, // foamed light-weight PLA printed at the usual foaming temperature
  'epo foam': 0.035,
  // Whole bought components, as an effective density over their outer box or cylinder,
  // so a stand-in block of the right size gets the right mass in a CG check.
  lipo: 2.1, // hobby LiPo pack (3S 2200 mAh: 105 x 34 x 24 mm, about 185 g)
  'li-ion': 2.4, // 18650 packs
  'brushless motor': 3.2, // outrunner over its can (2212 class: 28 x 26 mm, about 50 g)
};

/** g/cm³ for a material name ("PLA", "Al 6061", "steel"), or undefined. */
export function densityOf(material: string): number | undefined {
  const m = material.trim().toLowerCase().replace(/aluminum/g, 'aluminium').replace(/^al\b/, 'aluminium').replace(/^ss\b|^stainless\b(?! steel)/, 'stainless steel').replace(/\s+/g, ' ');
  if (m in DENSITY) return DENSITY[m];
  const keys = Object.keys(DENSITY).sort((a, b) => b.length - a.length);
  for (const k of keys) if (m.includes(k)) return DENSITY[k];
  if (/^pa ?\d/.test(m)) return DENSITY.nylon;
  return undefined;
}

// ------------------------------------------------------------------------------ BOM grouping

export interface BodyGroup {
  /** Indices of the bodies that are the same part. */
  members: number[];
  volume: number;
  area: number;
}

/**
 * Bodies that are the same part, by shape alone: volume, area and principal moments (which do not
 * change when a copy is moved or turned) within a relative tolerance.
 */
export function groupBodies(meshes: Mesh[], rel = 0.005): BodyGroup[] {
  const sig = meshes.map((m) => {
    const p = massProperties(m);
    return { v: Math.abs(p.volume), a: p.area, i: principalMoments(p.inertia).moments.map(Math.abs) };
  });
  const close = (x: number, y: number, scale: number) => Math.abs(x - y) <= rel * Math.max(Math.abs(x), Math.abs(y), scale);
  const groups: BodyGroup[] = [];
  for (let i = 0; i < meshes.length; i++) {
    const s = sig[i]!;
    const g = groups.find((g) => {
      const t = sig[g.members[0]!]!;
      const iScale = Math.max(...s.i, ...t.i) * 1e-3;
      return close(s.v, t.v, 1e-9) && close(s.a, t.a, 1e-9) && s.i.every((v, k) => close(v, t.i[k]!, iScale));
    });
    if (g) g.members.push(i);
    else groups.push({ members: [i], volume: s.v, area: s.a });
  }
  return groups;
}

// ------------------------------------------------------------------------------ wing planform

export interface WingPlanform {
  /** Axis index along the span, along the chord (flight direction), and through the thickness. */
  spanAxis: number;
  chordAxis: number;
  span: number;
  /** Projected planform area, mm². */
  area: number;
  /** Mean aerodynamic chord, mm. */
  mac: number;
  /** Chord-axis coordinate of the leading edge of the mean aerodynamic chord. */
  macLe: number;
  /** +1 when the leading edge is at the low end of the chord axis (nose towards -axis). */
  forward: 1 | -1;
}

/**
 * The planform of a wing-like body (span much longer than chord, chord longer than thickness),
 * from sections cut across the span: chord c(y) and leading edge xle(y), then
 * MAC = ∫c² dy / ∫c dy and its leading edge ∫c·xle dy / ∫c dy (area-weighted, as in any
 * aircraft-design text). The leading edge is the end the section's area leans towards (an
 * airfoil's centroid sits near 40% chord); for a flat-plate section `nose`, a point towards
 * the front, decides. Undefined when the body does not look like a wing.
 */
export function wingPlanform(mesh: Mesh, nose?: Vec3): WingPlanform | undefined {
  const t = mesh.tris;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < t.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k]!, t[i + k]!); hi[k] = Math.max(hi[k]!, t[i + k]!); }
  const size = [0, 1, 2].map((k) => hi[k]! - lo[k]!);
  const order = [0, 1, 2].sort((a, b) => size[b]! - size[a]!);
  const [sa, ca, ta] = order as [number, number, number];
  if (!(size[sa]! > 3 * size[ca]!) || !(size[ca]! > 2 * size[ta]!)) return undefined;
  const N = 80;
  const ys: number[] = [], cs: number[] = [], les: number[] = [], tes: number[] = [];
  for (let s = 0; s <= N; s++) {
    const y = lo[sa]! + (size[sa]! * (s + 0.5 * (s === 0 ? 1e-3 : s === N ? -1e-3 : 0))) / N;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < t.length; i += 9) {
      for (let e = 0; e < 3; e++) {
        const a = i + e * 3, b = i + ((e + 1) % 3) * 3;
        const ya = t[a + sa]!, yb = t[b + sa]!;
        if ((ya - y) * (yb - y) > 0 || ya === yb) continue;
        const u = (y - ya) / (yb - ya);
        const x = t[a + ca]! + u * (t[b + ca]! - t[a + ca]!);
        if (x < mn) mn = x;
        if (x > mx) mx = x;
      }
    }
    if (mx > mn) { ys.push(y); cs.push(mx - mn); les.push(mn); tes.push(mx); }
  }
  if (ys.length < 3) return undefined;
  let A = 0, C2 = 0, CL = 0, CT = 0;
  for (let i = 1; i < ys.length; i++) {
    const dy = ys[i]! - ys[i - 1]!;
    const c = (cs[i]! + cs[i - 1]!) / 2;
    A += c * dy;
    C2 += ((cs[i]! ** 2 + cs[i - 1]! ** 2) / 2) * dy;
    CL += (c * (les[i]! + les[i - 1]!) / 2) * dy;
    CT += (c * (tes[i]! + tes[i - 1]!) / 2) * dy;
  }
  const midChord = (CL + CT) / (2 * A);
  const centroid = massProperties(mesh).centroid[ca]!;
  const lean = (centroid - midChord) / (C2 / A);
  const forward: 1 | -1 = Math.abs(lean) > 0.01 ? (lean < 0 ? 1 : -1) : nose === undefined || nose[ca]! <= midChord ? 1 : -1;
  return { spanAxis: sa, chordAxis: ca, span: size[sa]!, area: A, mac: C2 / A, macLe: forward === 1 ? CL / A : CT / A, forward };
}

/**
 * Where a centre of gravity sits on a wing's mean aerodynamic chord, in % of the MAC from its
 * leading edge (25-33% is the usual stable range for a plane with a tail).
 */
export function cgOnMac(w: WingPlanform, cg: Vec3): number {
  return ((w.forward * (cg[w.chordAxis]! - w.macLe)) / w.mac) * 100;
}
