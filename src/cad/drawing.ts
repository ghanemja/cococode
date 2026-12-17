/**
 * Engineering drawings from a triangle mesh: orthographic views with hidden lines, an isometric
 * view, an optional full section, automatic ISO 129 dimensions (overall sizes, datum-referenced
 * hole positions, hole callouts with counterbores and countersinks, radii, steps), centre lines,
 * and an ISO 5457 / 7200 sheet with border, zones, title block and notes.
 *
 * The pipeline:
 *   1. Model: weld the STL triangles, find edges, smooth regions (cylinders, cones) and flat faces.
 *   2. Features: holes (coaxial stacks: drill + counterbore / countersink, through or blind), bosses,
 *      levels (axis-aligned flat faces) per axis.
 *   3. Views: project, rasterise a depth buffer, keep sharp edges and silhouettes, split them into
 *      visible / hidden runs, chain the runs and fit true arcs and circles, merge collinear lines.
 *   4. Dimensions planned per view in model units; the sheet and scale are chosen so that views plus
 *      dimension bands fit; then everything is drawn into a display list in paper millimetres.
 *   5. The display list is written as SVG (here), PDF (pdf.ts) and, for one view, DXF (dxf.ts).
 */
import { section, type Mesh } from './mesh.ts';
import { symmetricEigen } from './scan.ts';
import { holeStandard } from './standards.ts';
import { CAP, hatchLines, STYLES, textWidth, toPdf } from './pdf.ts';
import { toDxf, type DxfEntity, type DxfLayer } from './dxf.ts';

// ------------------------------------------------------------------------------------ display list

/** One drawing primitive in paper millimetres, y down. Arc angles in degrees, counter-clockwise on paper. */
export type Item =
  | { k: 'line'; x1: number; y1: number; x2: number; y2: number; s: string }
  | { k: 'circle'; cx: number; cy: number; r: number; s: string }
  | { k: 'arc'; cx: number; cy: number; r: number; a0: number; a1: number; s: string }
  | { k: 'poly'; pts: number[]; s: string; closed?: boolean; fill?: boolean | 'white' }
  | { k: 'hatch'; loops: number[][]; spacing: number; angle: number }
  | { k: 'text'; x: number; y: number; t: string; h: number; anchor: 'start' | 'middle' | 'end'; rot?: number; bold?: boolean }
  /** Grouping only (an SVG <g id>): views, dimensions, the title block. */
  | { k: 'begin'; id: string }
  | { k: 'end' };

// ------------------------------------------------------------------------------------ vectors

type V3 = [number, number, number];
type P2 = [number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3): V3 => {
  const l = len(a);
  return l > 0 ? mul(a, 1 / l) : [0, 0, 0];
};

/** A dimension value: at most two decimals, no trailing zeros. */
export function fmtDim(v: number): string {
  const r = Math.round(v * 100) / 100;
  if (Math.abs(r) < 0.005) return '0';
  return r.toFixed(2).replace(/\.?0+$/, '');
}

// ------------------------------------------------------------------------------------ model

const COS_SHARP = Math.cos((25 * Math.PI) / 180);

interface Model {
  pos: Float64Array;
  nv: number;
  tri: Int32Array;
  nt: number;
  nrm: Float64Array;
  area: Float64Array;
  deg: Uint8Array;
  ea: Int32Array;
  eb: Int32Array;
  et0: Int32Array;
  et1: Int32Array;
  ne: number;
  lo: V3;
  hi: V3;
  diag: number;
  totalArea: number;
  volume: number;
}

function buildModel(mesh: Mesh): Model {
  const t = mesh.tris;
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.count * 9; i += 3) {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, t[i + k]!);
      hi[k] = Math.max(hi[k]!, t[i + k]!);
    }
  }
  if (!mesh.count) {
    lo.fill(0);
    hi.fill(0);
  }
  const diag = Math.max(len(sub(hi, lo)), 1e-9);
  const q = diag * 1e-7;
  const map = new Map<string, number>();
  const pos: number[] = [];
  const nt = mesh.count;
  const tri = new Int32Array(nt * 3);
  for (let i = 0; i < nt; i++) {
    for (let k = 0; k < 3; k++) {
      const o = i * 9 + k * 3;
      const x = t[o]!, y = t[o + 1]!, z = t[o + 2]!;
      const key = `${Math.round(x / q)},${Math.round(y / q)},${Math.round(z / q)}`;
      let idx = map.get(key);
      if (idx === undefined) {
        idx = pos.length / 3;
        map.set(key, idx);
        pos.push(x, y, z);
      }
      tri[i * 3 + k] = idx;
    }
  }
  const P = Float64Array.from(pos);
  const nv = P.length / 3;
  const nrm = new Float64Array(nt * 3);
  const area = new Float64Array(nt);
  const deg = new Uint8Array(nt);
  let totalArea = 0;
  let volume = 0;
  for (let i = 0; i < nt; i++) {
    const a = tri[i * 3]!, b = tri[i * 3 + 1]!, c = tri[i * 3 + 2]!;
    const A: V3 = [P[a * 3]!, P[a * 3 + 1]!, P[a * 3 + 2]!];
    const B: V3 = [P[b * 3]!, P[b * 3 + 1]!, P[b * 3 + 2]!];
    const C: V3 = [P[c * 3]!, P[c * 3 + 1]!, P[c * 3 + 2]!];
    const n = cross(sub(B, A), sub(C, A));
    const l = len(n);
    volume += dot(A, cross(B, C)) / 6;
    if (a === b || b === c || a === c || l < diag * diag * 1e-12) {
      deg[i] = 1;
      continue;
    }
    nrm[i * 3] = n[0] / l;
    nrm[i * 3 + 1] = n[1] / l;
    nrm[i * 3 + 2] = n[2] / l;
    area[i] = l / 2;
    totalArea += l / 2;
  }
  const emap = new Map<number, number>();
  const ea: number[] = [], eb: number[] = [], et0: number[] = [], et1: number[] = [];
  for (let i = 0; i < nt; i++) {
    for (let k = 0; k < 3; k++) {
      const a = tri[i * 3 + k]!, b = tri[i * 3 + ((k + 1) % 3)]!;
      if (a === b) continue;
      const lo2 = Math.min(a, b), hi2 = Math.max(a, b);
      const key = lo2 * nv + hi2;
      const e = emap.get(key);
      if (e === undefined) {
        emap.set(key, ea.length);
        ea.push(lo2);
        eb.push(hi2);
        et0.push(i);
        et1.push(-1);
      } else if (et1[e] === -1) et1[e] = i;
      else et1[e] = -2; // more than two triangles: always an edge
    }
  }
  return {
    pos: P, nv, tri, nt, nrm, area, deg,
    ea: Int32Array.from(ea), eb: Int32Array.from(eb), et0: Int32Array.from(et0), et1: Int32Array.from(et1), ne: ea.length,
    lo, hi, diag, totalArea, volume: Math.abs(volume),
  };
}

const vtx = (m: Model, i: number): V3 => [m.pos[i * 3]!, m.pos[i * 3 + 1]!, m.pos[i * 3 + 2]!];
const tn = (m: Model, t: number): V3 => [m.nrm[t * 3]!, m.nrm[t * 3 + 1]!, m.nrm[t * 3 + 2]!];

function unionFind(n: number) {
  const p = new Int32Array(n);
  for (let i = 0; i < n; i++) p[i] = i;
  const find = (x: number): number => {
    while (p[x] !== x) {
      p[x] = p[p[x]!]!;
      x = p[x]!;
    }
    return x;
  };
  return { find, union: (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) p[ra] = rb; } };
}

/** Group triangles: by a test on each manifold edge between two good triangles. */
function groups(m: Model, join: (t0: number, t1: number) => boolean): number[][] {
  const uf = unionFind(m.nt);
  for (let e = 0; e < m.ne; e++) {
    const a = m.et0[e]!, b = m.et1[e]!;
    if (b < 0 || m.deg[a] || m.deg[b]) continue;
    if (join(a, b)) uf.union(a, b);
  }
  const by = new Map<number, number[]>();
  for (let i = 0; i < m.nt; i++) {
    if (m.deg[i]) continue;
    const r = uf.find(i);
    const g = by.get(r);
    if (g) g.push(i);
    else by.set(r, [i]);
  }
  return [...by.values()];
}

// ------------------------------------------------------------------------------------ features

/** A cylinder or cone found in the mesh. `c` is the point of the axis closest to the origin. */
interface Round {
  kind: 'cyl' | 'cone';
  axis: V3;
  c: V3;
  t0: number;
  t1: number;
  /** Cylinder radius; for a cone the radius at t0 and t1. */
  r: number;
  r0: number;
  r1: number;
  hole: boolean;
  full: boolean;
  area: number;
}

interface Plane {
  normal: V3;
  centroid: V3;
  area: number;
  /** Largest distance from the centroid to a vertex. */
  reach: number;
  axis: number;
}

function snapAxis(a: V3): V3 {
  for (let k = 0; k < 3; k++) {
    if (Math.abs(a[k]!) > 0.9995) {
      const out: V3 = [0, 0, 0];
      out[k] = 1;
      return out;
    }
  }
  let k = 0;
  for (let i = 1; i < 3; i++) if (Math.abs(a[i]!) > Math.abs(a[k]!)) k = i;
  return a[k]! < 0 ? mul(a, -1) : a;
}

const axisIndex = (a: V3): number => (Math.abs(a[0]) > 0.9995 ? 0 : Math.abs(a[1]) > 0.9995 ? 1 : Math.abs(a[2]) > 0.9995 ? 2 : -1);

function basis(a: V3): [V3, V3] {
  const helper: V3 = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const e1 = unit(cross(a, helper));
  return [e1, cross(a, e1)];
}

function classifyRegion(m: Model, tris: number[]): Round | undefined {
  let A = 0;
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const t of tris) {
    const w = m.area[t]!;
    const n = tn(m, t);
    A += w;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i]![j]! += w * n[i]! * n[j]!;
  }
  if (A <= 0 || tris.length < 4) return undefined;
  for (const row of M) for (let j = 0; j < 3; j++) row[j]! /= A;
  const eig = symmetricEigen(M);
  if (eig.values[2]! > 0.995) return undefined; // flat
  let best: { axis: V3; mean: number; variance: number } | undefined;
  for (let k = 0; k < 3; k++) {
    const axis: V3 = [eig.vectors[0]![k]!, eig.vectors[1]![k]!, eig.vectors[2]![k]!];
    let mean = 0;
    for (const t of tris) mean += m.area[t]! * dot(tn(m, t), axis);
    mean /= A;
    let variance = 0;
    for (const t of tris) variance += m.area[t]! * (dot(tn(m, t), axis) - mean) ** 2;
    variance /= A;
    if (!best || variance < best.variance) best = { axis, mean, variance };
  }
  if (!best || best.variance > 4e-4) return undefined;
  const kind = Math.abs(best.mean) < 0.03 ? 'cyl' : Math.abs(best.mean) < 0.97 ? 'cone' : undefined;
  if (!kind) return undefined;
  const axis = snapAxis(best.axis);
  const [e1, e2] = basis(axis);
  // Axis position: least-squares meeting point of the normal lines, in the plane across the axis.
  let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0, inward = 0;
  const cents: P2[] = [];
  for (const t of tris) {
    const w = m.area[t]!;
    const p = mul(add(add(vtx(m, m.tri[t * 3]!), vtx(m, m.tri[t * 3 + 1]!)), vtx(m, m.tri[t * 3 + 2]!)), 1 / 3);
    const n = tn(m, t);
    let dx = dot(n, e1), dy = dot(n, e2);
    const l = Math.hypot(dx, dy) || 1;
    dx /= l;
    dy /= l;
    const px = dot(p, e1), py = dot(p, e2);
    cents.push([px, py]);
    const m11 = 1 - dx * dx, m12 = -dx * dy, m22 = 1 - dy * dy;
    a11 += w * m11;
    a12 += w * m12;
    a22 += w * m22;
    b1 += w * (m11 * px + m12 * py);
    b2 += w * (m12 * px + m22 * py);
  }
  const det = a11 * a22 - a12 * a12;
  if (Math.abs(det) < 1e-9 * A * A) return undefined;
  const cx = (b1 * a22 - b2 * a12) / det, cy = (a11 * b2 - a12 * b1) / det;
  tris.forEach((t, i) => {
    const n = tn(m, t);
    const [px, py] = cents[i]!;
    inward += m.area[t]! * (dot(n, e1) * (cx - px) + dot(n, e2) * (cy - py));
  });
  const verts = new Set<number>();
  for (const t of tris) for (let k = 0; k < 3; k++) verts.add(m.tri[t * 3 + k]!);
  const rs: number[] = [], ts: number[] = [], angs: number[] = [];
  for (const v of verts) {
    const p = vtx(m, v);
    const x = dot(p, e1) - cx, y = dot(p, e2) - cy;
    rs.push(Math.hypot(x, y));
    ts.push(dot(p, axis));
    angs.push(Math.atan2(y, x));
  }
  angs.sort((a, b) => a - b);
  let gap = angs[0]! + 2 * Math.PI - angs[angs.length - 1]!;
  for (let i = 1; i < angs.length; i++) gap = Math.max(gap, angs[i]! - angs[i - 1]!);
  const t0 = Math.min(...ts), t1 = Math.max(...ts);
  const c = add(mul(e1, cx), mul(e2, cy));
  let r = 0, r0 = 0, r1 = 0;
  if (kind === 'cyl') {
    r = rs.reduce((s, x) => s + x, 0) / rs.length;
    const dev = Math.max(...rs.map((x) => Math.abs(x - r)));
    if (r <= 0 || dev > 0.03 * r + m.diag * 1e-5) return undefined;
    r0 = r1 = r;
  } else {
    // r = alpha + beta t, least squares.
    const n = rs.length;
    const st = ts.reduce((s, x) => s + x, 0), sr = rs.reduce((s, x) => s + x, 0);
    let stt = 0, str = 0;
    for (let i = 0; i < n; i++) {
      stt += ts[i]! * ts[i]!;
      str += ts[i]! * rs[i]!;
    }
    const d = n * stt - st * st;
    if (Math.abs(d) < 1e-12) return undefined;
    const beta = (n * str - st * sr) / d, alpha = (sr - beta * st) / n;
    const dev = Math.max(...rs.map((x, i) => Math.abs(x - (alpha + beta * ts[i]!))));
    r0 = alpha + beta * t0;
    r1 = alpha + beta * t1;
    if (dev > 0.03 * Math.max(r0, r1) + m.diag * 1e-5) return undefined;
    r = Math.max(r0, r1);
  }
  return { kind, axis, c, t0, t1, r, r0, r1, hole: inward > 0, full: gap < 0.7, area: A };
}

function findPlanes(m: Model): Plane[] {
  const out: Plane[] = [];
  for (const g of groups(m, (a, b) => dot(tn(m, a), tn(m, b)) > 1 - 1e-7)) {
    let A = 0;
    let n: V3 = [0, 0, 0];
    let c: V3 = [0, 0, 0];
    for (const t of g) {
      const w = m.area[t]!;
      A += w;
      n = add(n, mul(tn(m, t), w));
      const p = mul(add(add(vtx(m, m.tri[t * 3]!), vtx(m, m.tri[t * 3 + 1]!)), vtx(m, m.tri[t * 3 + 2]!)), 1 / 3);
      c = add(c, mul(p, w));
    }
    if (A < m.totalArea * 0.002) continue;
    c = mul(c, 1 / A);
    n = unit(n);
    let reach = 0;
    for (const t of g) for (let k = 0; k < 3; k++) reach = Math.max(reach, len(sub(vtx(m, m.tri[t * 3 + k]!), c)));
    out.push({ normal: n, centroid: c, area: A, reach, axis: axisIndex(n) });
  }
  return out;
}

/** Parameters along the line o + s·d where it crosses the mesh (Möller–Trumbore). */
function rayHits(m: Model, o: V3, d: V3): number[] {
  const hits: number[] = [];
  for (let i = 0; i < m.nt; i++) {
    if (m.deg[i]) continue;
    const a = vtx(m, m.tri[i * 3]!), b = vtx(m, m.tri[i * 3 + 1]!), c = vtx(m, m.tri[i * 3 + 2]!);
    const e1 = sub(b, a), e2 = sub(c, a);
    const p = cross(d, e2);
    const det = dot(e1, p);
    if (Math.abs(det) < 1e-14) continue;
    const inv = 1 / det;
    const s = sub(o, a);
    const u = dot(s, p) * inv;
    if (u < 0 || u > 1) continue;
    const q = cross(s, e1);
    const v = dot(d, q) * inv;
    if (v < 0 || u + v > 1) continue;
    hits.push(dot(e2, q) * inv);
  }
  return hits;
}

export interface Hole {
  axis: V3;
  /** World axis index (0 x, 1 y, 2 z) or -1 when the hole is not along an axis. */
  dir: number;
  /** A point on the axis, and the axial range [t0, t1] of the whole stack. */
  c: V3;
  t0: number;
  t1: number;
  d: number;
  thru: boolean;
  depth?: number;
  cbore?: { d: number; depth: number };
  csk?: { d: number; angle: number };
  /** Which end is open: +1 the +axis end, -1 the other, 0 both (through). */
  open: number;
  stepped?: boolean;
}

export interface Boss {
  axis: V3;
  dir: number;
  c: V3;
  t0: number;
  t1: number;
  d: number;
}

interface Features {
  holes: Hole[];
  bosses: Boss[];
  planes: Plane[];
  /** Per world axis: coordinates of flat faces across that axis. */
  levels: number[][];
}

function sameLine(a: { axis: V3; c: V3 }, b: { axis: V3; c: V3 }, tol: number): boolean {
  if (Math.abs(dot(a.axis, b.axis)) < 0.9995) return false;
  const d = sub(b.c, a.c);
  const off = sub(d, mul(a.axis, dot(d, a.axis)));
  return len(off) < tol;
}

function findFeatures(m: Model): Features {
  const tol = m.diag * 2e-4 + 1e-6;
  const rounds: Round[] = [];
  for (const g of groups(m, (a, b) => dot(tn(m, a), tn(m, b)) >= COS_SHARP)) {
    const r = classifyRegion(m, g);
    if (r) rounds.push(r);
  }
  // Coaxial hole stacks.
  const stacks: Round[][] = [];
  for (const r of rounds.filter((r) => r.hole && (r.full || r.kind === 'cone'))) {
    const s = stacks.find((s) => sameLine(s[0]!, r, tol + 0.01 * r.r));
    if (s) s.push(r);
    else stacks.push([r]);
  }
  const holes: Hole[] = [];
  for (const s of stacks) {
    const cyls = s.filter((r) => r.kind === 'cyl').sort((a, b) => a.r - b.r);
    const main = cyls[0];
    if (!main) continue;
    const axis = main.axis;
    const T0 = Math.min(...s.map((r) => r.t0)), T1 = Math.max(...s.map((r) => r.t1));
    // Rays parallel to the axis, inside the drill: through when none meets material within the stack.
    const [e1, e2] = basis(axis);
    let blindLow = false, blindHigh = false, thru = true;
    for (const [px, py] of [[0.31, 0.17], [-0.23, 0.29], [0.05, -0.37]] as P2[]) {
      const o = add(add(main.c, mul(e1, px * main.r)), mul(e2, py * main.r));
      for (const h of rayHits(m, o, axis)) {
        if (h > T0 - tol * 5 && h < T1 + tol * 5) {
          thru = false;
          if (Math.abs(h - T0) < Math.abs(h - T1)) blindLow = true;
          else blindHigh = true;
        }
      }
    }
    const open = thru ? 0 : blindLow && !blindHigh ? 1 : blindHigh && !blindLow ? -1 : 0;
    const hole: Hole = { axis, dir: axisIndex(axis), c: add(main.c, mul(axis, (T0 + T1) / 2 - dot(main.c, axis))), t0: T0, t1: T1, d: 2 * main.r, thru, open };
    if (!thru) {
      const surface = open === 1 ? T1 : T0;
      const bottom = open === 1 ? main.t0 : main.t1;
      hole.depth = Math.abs(surface - bottom);
    }
    const atEnd = (r: Round, end: number) => Math.abs(r.t1 - end) < tol * 10 || Math.abs(r.t0 - end) < tol * 10;
    const ends = open === 0 ? [T0, T1] : [open === 1 ? T1 : T0];
    const bigger = cyls.slice(1).filter((r) => r.r > main.r * 1.05 && ends.some((e) => atEnd(r, e)));
    if (bigger.length) {
      const cb = bigger.sort((a, b) => b.r - a.r)[0]!;
      hole.cbore = { d: 2 * cb.r, depth: cb.t1 - cb.t0 };
    }
    const cone = s.find((r) => r.kind === 'cone' && ends.some((e) => atEnd(r, e)));
    if (cone) {
      const angle = (2 * Math.atan(Math.abs(cone.r1 - cone.r0) / Math.max(cone.t1 - cone.t0, 1e-9)) * 180) / Math.PI;
      hole.csk = { d: 2 * Math.max(cone.r0, cone.r1), angle };
    }
    if (cyls.length > (hole.cbore ? 2 : 1)) hole.stepped = true;
    holes.push(hole);
  }
  // Bosses: full outward cylinders, one per axis line and diameter.
  const bosses: Boss[] = [];
  for (const r of rounds.filter((r) => !r.hole && r.full && r.kind === 'cyl')) {
    if (bosses.some((b) => sameLine(b, r, tol) && Math.abs(b.d - 2 * r.r) < tol * 4)) continue;
    bosses.push({ axis: r.axis, dir: axisIndex(r.axis), c: add(r.c, mul(r.axis, (r.t0 + r.t1) / 2 - dot(r.c, r.axis))), t0: r.t0, t1: r.t1, d: 2 * r.r });
  }
  // Levels: flat faces across each axis, except counterbore floors and the bottoms of blind holes.
  const planes = findPlanes(m);
  const levels: number[][] = [[], [], []];
  for (const p of planes) {
    if (p.axis < 0) continue;
    const inHole = holes.some((h) => {
      if (h.dir !== p.axis) return false;
      const d = sub(p.centroid, h.c);
      const off = len(sub(d, mul(h.axis, dot(d, h.axis))));
      const outer = Math.max(h.d, h.cbore?.d ?? 0, h.csk?.d ?? 0) / 2;
      return off < tol * 10 && p.reach <= outer + tol * 10;
    });
    if (inHole) continue;
    const v = p.centroid[p.axis]!;
    if (!levels[p.axis]!.some((x) => Math.abs(x - v) < tol * 5)) levels[p.axis]!.push(v);
  }
  for (const l of levels) l.sort((a, b) => a - b);
  return { holes, bosses, planes, levels };
}

/** The callout lines for a hole, e.g. ["4× ⌀3.4 THRU"], ["⌀6.6 THRU", "CBORE ⌀11 DEEP 6.4"]. */
export function holeCallout(h: Hole, count: number): string[] {
  const n = count > 1 ? `${count}× ` : '';
  const lines = [`${n}⌀${fmtDim(h.d)} ${h.thru ? 'THRU' : `DEEP ${fmtDim(h.depth ?? 0)}`}`];
  if (h.cbore) lines.push(`CBORE ⌀${fmtDim(h.cbore.d)} DEEP ${fmtDim(h.cbore.depth)}`);
  if (h.csk) lines.push(`CSK ⌀${fmtDim(h.csk.d)} × ${fmtDim(h.csk.angle)}°`);
  return lines;
}

// ------------------------------------------------------------------------------------ views

export type ViewName = 'front' | 'top' | 'right' | 'iso' | 'section';

interface ViewSpec {
  name: ViewName;
  right: V3;
  up: V3;
  /** Towards the viewer. */
  tv: V3;
  /** World axes shown along u and v, or -1. */
  uAxis: number;
  vAxis: number;
}

function viewSpec(name: ViewName): ViewSpec {
  switch (name) {
    case 'front':
      return { name, right: [1, 0, 0], up: [0, 0, 1], tv: [0, -1, 0], uAxis: 0, vAxis: 2 };
    case 'top':
      return { name, right: [1, 0, 0], up: [0, 1, 0], tv: [0, 0, 1], uAxis: 0, vAxis: 1 };
    case 'right':
    case 'section':
      return { name, right: [0, 1, 0], up: [0, 0, 1], tv: [1, 0, 0], uAxis: 1, vAxis: 2 };
    default: {
      const tv = unit([1, -1, 1]);
      const right = unit(cross(mul(tv, -1), [0, 0, 1]));
      return { name: 'iso', right, up: cross(right, mul(tv, -1)), tv, uAxis: -1, vAxis: -1 };
    }
  }
}

interface Seg2 {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  hidden: boolean;
}

/** An arc counter-clockwise from a0 to a1 (radians, y up); a full circle when a1 - a0 ≥ 2π. */
interface Arc2 {
  cx: number;
  cy: number;
  r: number;
  a0: number;
  a1: number;
  hidden: boolean;
}

interface ViewGeo {
  spec: ViewSpec;
  lines: Seg2[];
  arcs: Arc2[];
  lo: P2;
  hi: P2;
  /** Section loops (closed polylines in view coordinates) to hatch. */
  cut?: P2[][];
}

const project = (spec: ViewSpec, p: V3): [number, number, number] => [dot(p, spec.right), dot(p, spec.up), dot(p, spec.tv)];

/** Project a model into a view: sharp edges and silhouettes, split into visible and hidden runs. */
function projectView(m: Model, spec: ViewSpec, opts: { hidden: boolean; cut?: { loops: P2[][]; depth: number } }): ViewGeo {
  const nv = m.nv;
  const U = new Float64Array(nv), V = new Float64Array(nv), D = new Float64Array(nv);
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (let i = 0; i < nv; i++) {
    const [u, v, d] = project(spec, vtx(m, i));
    U[i] = u;
    V[i] = v;
    D[i] = d;
    u0 = Math.min(u0, u);
    v0 = Math.min(v0, v);
    u1 = Math.max(u1, u);
    v1 = Math.max(v1, v);
  }
  if (!Number.isFinite(u0)) return { spec, lines: [], arcs: [], lo: [0, 0], hi: [0, 0] };
  const span = Math.max(u1 - u0, v1 - v0, 1e-6);
  const pix = Math.max(span / 1600, m.diag * 1e-5);
  const ox = u0 - 3 * pix, oy = v0 - 3 * pix;
  const W = Math.ceil((u1 - u0) / pix) + 7, H = Math.ceil((v1 - v0) / pix) + 7;
  const tid = new Int32Array(W * H).fill(-1);
  const zb = new Float64Array(W * H).fill(-Infinity);
  const pa = new Float64Array(m.nt + 1), pb = new Float64Array(m.nt + 1), pc = new Float64Array(m.nt + 1);
  for (let t = 0; t < m.nt; t++) {
    if (m.deg[t]) continue;
    const a = m.tri[t * 3]!, b = m.tri[t * 3 + 1]!, c = m.tri[t * 3 + 2]!;
    const x0 = U[a]!, y0 = V[a]!, x1 = U[b]!, y1 = V[b]!, x2 = U[c]!, y2 = V[c]!;
    const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (Math.abs(det) < pix * pix * 1e-6) continue;
    // depth = A u + B v + C
    const d0 = D[a]!, d1 = D[b]!, d2 = D[c]!;
    const A = ((d1 - d0) * (y2 - y0) - (d2 - d0) * (y1 - y0)) / det;
    const B = ((x1 - x0) * (d2 - d0) - (x2 - x0) * (d1 - d0)) / det;
    pa[t] = A;
    pb[t] = B;
    pc[t] = d0 - A * x0 - B * y0;
    const minI = Math.max(0, Math.floor((Math.min(x0, x1, x2) - ox) / pix - 0.5));
    const maxI = Math.min(W - 1, Math.ceil((Math.max(x0, x1, x2) - ox) / pix - 0.5));
    const minJ = Math.max(0, Math.floor((Math.min(y0, y1, y2) - oy) / pix - 0.5));
    const maxJ = Math.min(H - 1, Math.ceil((Math.max(y0, y1, y2) - oy) / pix - 0.5));
    const s = det > 0 ? 1 : -1;
    const eps = -1e-9 * Math.abs(det);
    for (let j = minJ; j <= maxJ; j++) {
      const py = oy + (j + 0.5) * pix;
      for (let i = minI; i <= maxI; i++) {
        const px = ox + (i + 0.5) * pix;
        const w0 = s * ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py));
        const w1 = s * ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py));
        const w2 = s * ((x0 - px) * (y1 - py) - (x1 - px) * (y0 - py));
        if (w0 < eps || w1 < eps || w2 < eps) continue;
        const z = A * px + B * py + pc[t]!;
        const idx = j * W + i;
        if (z > zb[idx]!) {
          zb[idx] = z;
          tid[idx] = t;
        }
      }
    }
  }
  if (opts.cut) {
    // The cut face of a section: flat at the cutting plane, filled even-odd.
    const T = m.nt;
    pa[T] = 0;
    pb[T] = 0;
    pc[T] = opts.cut.depth;
    for (let j = 0; j < H; j++) {
      const py = oy + (j + 0.5) * pix;
      const xs: number[] = [];
      for (const loop of opts.cut.loops) {
        for (let k = 0; k < loop.length; k++) {
          const [ax, ay] = loop[k]!, [bx, by] = loop[(k + 1) % loop.length]!;
          if ((ay <= py && by > py) || (by <= py && ay > py)) xs.push(ax + ((py - ay) / (by - ay)) * (bx - ax));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.ceil((xs[k]! - ox) / pix - 0.5)), i1 = Math.min(W - 1, Math.floor((xs[k + 1]! - ox) / pix - 0.5));
        for (let i = i0; i <= i1; i++) {
          const idx = j * W + i;
          if (opts.cut.depth > zb[idx]!) {
            zb[idx] = opts.cut.depth;
            tid[idx] = T;
          }
        }
      }
    }
  }
  const eps = m.diag * 2e-4;
  const visible = (u: number, v: number, d: number): boolean => {
    const ci = Math.floor((u - ox) / pix), cj = Math.floor((v - oy) / pix);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const i = ci + di, j = cj + dj;
        if (i < 0 || j < 0 || i >= W || j >= H) return true;
        const t = tid[j * W + i]!;
        if (t < 0) return true;
        if (pa[t]! * u + pb[t]! * v + pc[t]! <= d + eps) return true;
      }
    }
    return false;
  };
  const tv = spec.tv;
  const raw: Seg2[] = [];
  const step = pix * 0.75;
  for (let e = 0; e < m.ne; e++) {
    const t0 = m.et0[e]!, t1 = m.et1[e]!;
    if (t1 >= 0) {
      if (m.deg[t0] || m.deg[t1]) continue;
      const n0 = tn(m, t0), n1 = tn(m, t1);
      const sharp = dot(n0, n1) < COS_SHARP;
      const f0 = dot(n0, tv) > 1e-9, f1 = dot(n1, tv) > 1e-9;
      if (!sharp && f0 === f1) continue;
    } else if (t1 === -1 && m.deg[t0]) continue;
    const a = m.ea[e]!, b = m.eb[e]!;
    const ax = U[a]!, ay = V[a]!, ad = D[a]!, bx = U[b]!, by = V[b]!, bd = D[b]!;
    const l = Math.hypot(bx - ax, by - ay);
    // Keep short edges: a finely tessellated rim is made of edges far shorter than a pixel.
    if (l < m.diag * 1e-9) continue;
    const n = Math.max(2, Math.ceil(l / step) + 1);
    const flags: boolean[] = [];
    for (let k = 0; k < n; k++) {
      const s = k / (n - 1);
      flags.push(visible(ax + s * (bx - ax), ay + s * (by - ay), ad + s * (bd - ad)));
    }
    // Remove flicker: runs of one or two samples take their neighbours' state.
    for (let pass = 0; pass < 2; pass++) {
      let i = 0;
      while (i < n) {
        let j = i;
        while (j + 1 < n && flags[j + 1] === flags[i]) j++;
        if (j - i + 1 <= 2 && (i > 0 || j < n - 1) && n > 4) for (let k = i; k <= j; k++) flags[k] = !flags[k];
        i = j + 1;
      }
    }
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && flags[j + 1] === flags[i]) j++;
      const s0 = i === 0 ? 0 : (i - 0.5) / (n - 1), s1 = j === n - 1 ? 1 : (j + 0.5) / (n - 1);
      if (flags[i] || opts.hidden) raw.push({ x1: ax + s0 * (bx - ax), y1: ay + s0 * (by - ay), x2: ax + s1 * (bx - ax), y2: ay + s1 * (by - ay), hidden: !flags[i] });
      i = j + 1;
    }
  }
  const tol = Math.max(pix * 1.5, m.diag * 1e-4);
  const lines: Seg2[] = [];
  const arcs: Arc2[] = [];
  // Coincident edges (a face's front and back rims seen end-on) would branch every chain: keep one.
  const q = tol * 0.25;
  const seen = new Map<string, boolean>();
  let serial = 0;
  const keyOf = (s: Seg2) => {
    // Pieces shorter than the grid cannot be told apart by their rounded ends: never merge them.
    if (Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < q * 4) return `#${serial++}`;
    const a = `${Math.round(s.x1 / q)},${Math.round(s.y1 / q)}`, b = `${Math.round(s.x2 / q)},${Math.round(s.y2 / q)}`;
    return a < b ? `${a};${b}` : `${b};${a}`;
  };
  const keys = raw.map(keyOf);
  raw.forEach((s, i) => seen.set(keys[i]!, (seen.get(keys[i]!) ?? true) && s.hidden));
  const unique: Seg2[] = [];
  for (const [i, s] of raw.entries()) {
    const k = keys[i]!;
    if (!seen.has(k)) continue;
    unique.push({ ...s, hidden: seen.get(k)! });
    seen.delete(k);
  }
  for (const hidden of [false, true]) {
    const segs = unique.filter((s) => s.hidden === hidden);
    for (const chain of chainSegments(segs, tol * 0.5)) {
      // Circles are ellipses in a pictorial view: keep the polyline there.
      const prims: Prim[] = spec.name === 'iso' ? chain.pts.slice(0, chain.closed ? undefined : -1).map((a, i) => ({ kind: 'line' as const, a, b: chain.pts[(i + 1) % chain.pts.length]! })) : fitChain(chain.pts, chain.closed, tol, m.diag);
      for (const prim of prims) {
        if (prim.kind === 'line') lines.push({ x1: prim.a[0], y1: prim.a[1], x2: prim.b[0], y2: prim.b[1], hidden });
        else arcs.push({ cx: prim.cx, cy: prim.cy, r: prim.r, a0: prim.a0, a1: prim.a1, hidden });
      }
    }
  }
  const merged = mergeGeometry(lines, arcs, tol);
  return { spec, lines: merged.lines, arcs: merged.arcs, lo: [u0, v0], hi: [u1, v1] };
}

/** Join segments that share end points into polylines. */
function chainSegments(segs: { x1: number; y1: number; x2: number; y2: number }[], tol: number): { pts: P2[]; closed: boolean }[] {
  const cell = (x: number, y: number) => `${Math.floor(x / tol)},${Math.floor(y / tol)}`;
  const grid = new Map<string, number[]>();
  const end = (i: number): P2 => (i % 2 === 0 ? [segs[i >> 1]!.x1, segs[i >> 1]!.y1] : [segs[i >> 1]!.x2, segs[i >> 1]!.y2]);
  for (let i = 0; i < segs.length * 2; i++) {
    const [x, y] = end(i);
    const k = cell(x, y);
    const l = grid.get(k);
    if (l) l.push(i);
    else grid.set(k, [i]);
  }
  const near = (p: P2, self: number): number[] => {
    const out: number[] = [];
    const ci = Math.floor(p[0] / tol), cj = Math.floor(p[1] / tol);
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++)
        for (const i of grid.get(`${ci + di},${cj + dj}`) ?? []) {
          if (i >> 1 === self) continue;
          const q = end(i);
          if (Math.hypot(q[0] - p[0], q[1] - p[1]) <= tol) out.push(i);
        }
    return out;
  };
  const used = new Uint8Array(segs.length);
  const chains: { pts: P2[]; closed: boolean }[] = [];
  const walk = (start: number, fromEnd: number) => {
    // Start at end `fromEnd` of segment `start`, walk forwards.
    const pts: P2[] = [end(start * 2 + fromEnd), end(start * 2 + 1 - fromEnd)];
    used[start] = 1;
    let cur = start * 2 + 1 - fromEnd;
    let closed = false;
    for (;;) {
      const p = end(cur);
      const nexts = near(p, cur >> 1).filter((i) => !used[i >> 1]);
      const all = near(p, cur >> 1);
      if (nexts.length !== 1 || all.length !== 1) {
        if (all.length === 1 && Math.hypot(p[0] - pts[0]![0], p[1] - pts[0]![1]) <= tol && pts.length > 2) closed = true;
        break;
      }
      const nx = nexts[0]!;
      used[nx >> 1] = 1;
      const other = nx ^ 1;
      pts.push(end(other));
      cur = other;
      if (Math.hypot(end(other)[0] - pts[0]![0], end(other)[1] - pts[0]![1]) <= tol) {
        closed = true;
        break;
      }
    }
    if (closed) pts.pop();
    chains.push({ pts, closed });
  };
  // Open chains first: start where the end has no single continuation.
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    for (const e of [0, 1]) {
      if (used[i]) break;
      if (near(end(i * 2 + e), i).length !== 1) walk(i, e);
    }
  }
  for (let i = 0; i < segs.length; i++) if (!used[i]) walk(i, 0);
  return chains;
}

type Prim = { kind: 'line'; a: P2; b: P2 } | { kind: 'arc'; cx: number; cy: number; r: number; a0: number; a1: number };

function circleFit(pts: P2[], i: number, j: number): { cx: number; cy: number; r: number } | undefined {
  // Kåsa fit, centred for conditioning.
  const n = j - i + 1;
  let mx = 0, my = 0;
  for (let k = i; k <= j; k++) {
    mx += pts[k]![0];
    my += pts[k]![1];
  }
  mx /= n;
  my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (let k = i; k <= j; k++) {
    const u = pts[k]![0] - mx, v = pts[k]![1] - my;
    suu += u * u;
    svv += v * v;
    suv += u * v;
    suuu += u * u * u;
    svvv += v * v * v;
    suvv += u * v * v;
    svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-18) return undefined;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det, vc = (suu * b2 - suv * b1) / det;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  return { cx: uc + mx, cy: vc + my, r };
}

/** Split a polyline into straight segments and true arcs (and whole circles when it closes on one). */
function fitChain(raw: P2[], closed: boolean, tol: number, diag: number): Prim[] {
  // Drop points much closer together than the typical step (cuts through triangle diagonals make them).
  const gaps = raw.slice(1).map((p, i) => Math.hypot(p[0] - raw[i]![0], p[1] - raw[i]![1])).sort((a, b) => a - b);
  const typical = gaps.length ? gaps[gaps.length >> 1]! : 0;
  const input: P2[] = [];
  for (const [i, p] of raw.entries()) {
    const prev = input[input.length - 1];
    const lastOpen = !closed && i === raw.length - 1;
    if (prev && !lastOpen && Math.hypot(p[0] - prev[0], p[1] - prev[1]) < Math.min(Math.max(typical * 0.35, tol * 2), tol * 4)) continue;
    if (prev && lastOpen && Math.hypot(p[0] - prev[0], p[1] - prev[1]) < Math.min(Math.max(typical * 0.35, tol * 2), tol * 4) && input.length > 1) input.pop();
    input.push(p);
  }
  // Points in the middle of a straight run (or on a facet's chord) carry no shape: drop them.
  for (let k = input.length - 2; k >= 1; k--) {
    const a = input[k - 1]!, b = input[k]!, c = input[k + 1]!;
    const l = Math.hypot(c[0] - a[0], c[1] - a[1]);
    if (l > 0 && Math.abs((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / l < tol * 0.02) input.splice(k, 1);
  }
  let pts = input;
  const out: Prim[] = [];
  const turn = (a: P2, b: P2, c: P2) => (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
  const fits = (i: number, j: number): { cx: number; cy: number; r: number } | undefined => {
    if (j - i < 3) return undefined;
    const c = circleFit(pts, i, j);
    if (!c || c.r > diag * 20 || c.r < tol) return undefined;
    const lim = Math.max(tol, Math.min(c.r * 0.004, tol * 8));
    const why = (_reason: string) => undefined;
    // Tessellated arcs have even steps: a long straight run between short ones is a line, not an arc.
    const steps: number[] = [];
    for (let k = i; k < j; k++) steps.push(Math.hypot(pts[k + 1]![0] - pts[k]![0], pts[k + 1]![1] - pts[k]![1]));
    const sorted = [...steps].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1]!;
    if (steps.some((x, k) => x > median * 3 && k > 0 && k < steps.length - 1)) return why('steps');
    if (Math.max(steps[0]!, steps[steps.length - 1]!) > median * 2.5) return why('ends');
    let sign = 0;
    if (j - i < 4 && (Math.abs(turn(pts[i]!, pts[i + 1]!, pts[i + 2]!)) < 1e-12)) return undefined;
    for (let k = i; k <= j; k++) {
      if (Math.abs(Math.hypot(pts[k]![0] - c.cx, pts[k]![1] - c.cy) - c.r) > lim) return why('resid ' + k);
      if (k < j && Math.hypot(pts[k + 1]![0] - pts[k]![0], pts[k + 1]![1] - pts[k]![1]) > c.r * 0.45) return why('chord');
      if (k > i && k < j) {
        const t = turn(pts[k - 1]!, pts[k]!, pts[k + 1]!);
        // Points on a chord (a cut through a facet's diagonal) barely turn: they do not vote.
        if (Math.abs(t) < 0.01 * steps[k - i - 1]! * steps[k - i]!) continue;
        const s = Math.sign(t);
        if (sign && s !== sign) return why('sign ' + k);
        sign = s;
      }
    }
    return c;
  };
  if (closed && pts.length >= 8) {
    const all = [...pts, pts[0]!];
    pts = all;
    const c = fits(0, all.length - 1);
    if (c) return [{ kind: 'arc', cx: c.cx, cy: c.cy, r: c.r, a0: 0, a1: 2 * Math.PI }];
    pts = input;
  }
  if (closed) {
    // Start at the sharpest corner so arcs are not cut by the seam.
    let best = 0, bestAng = -1;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[(k - 1 + pts.length) % pts.length]!, b = pts[k]!, c = pts[(k + 1) % pts.length]!;
      const d1 = Math.atan2(b[1] - a[1], b[0] - a[0]), d2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
      let ang = Math.abs(d2 - d1);
      if (ang > Math.PI) ang = 2 * Math.PI - ang;
      if (ang > bestAng) {
        bestAng = ang;
        best = k;
      }
    }
    if (bestAng < 0.35) {
      // No corner (a rounded outline): start where the longest straight run starts.
      let longest = -1;
      for (let k = 0; k < pts.length; k++) {
        const a = pts[k]!, b = pts[(k + 1) % pts.length]!;
        const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (l > longest) {
          longest = l;
          best = k;
        }
      }
    }
    pts = [...pts.slice(best), ...pts.slice(0, best), pts[best]!];
  }
  let i = 0;
  while (i < pts.length - 1) {
    let best: { j: number; c: { cx: number; cy: number; r: number } } | undefined;
    for (let j = i + 3; j < pts.length; j++) {
      const c = fits(i, j);
      if (c) best = { j, c };
      else if (best) break;
      else if (j > i + 6) break;
    }
    if (best) {
      const { cx, cy, r } = best.c;
      let sweep = 0;
      for (let k = i; k < best.j; k++) {
        let d = Math.atan2(pts[k + 1]![1] - cy, pts[k + 1]![0] - cx) - Math.atan2(pts[k]![1] - cy, pts[k]![0] - cx);
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        sweep += d;
      }
      if (Math.abs(sweep) > (15 * Math.PI) / 180) {
        const as = Math.atan2(pts[i]![1] - cy, pts[i]![0] - cx);
        const a0 = sweep > 0 ? as : as + sweep;
        out.push({ kind: 'arc', cx, cy, r, a0, a1: a0 + Math.abs(sweep) });
        i = best.j;
        continue;
      }
    }
    out.push({ kind: 'line', a: pts[i]!, b: pts[i + 1]! });
    i++;
  }
  return out;
}

/** Merge collinear and coincident pieces; drop hidden pieces that lie under visible ones. */
function mergeGeometry(lines: Seg2[], arcs: Arc2[], tol: number): { lines: Seg2[]; arcs: Arc2[] } {
  const angQ = 3e-4;
  interface Bucket { th: number; c: number; hidden: boolean; iv: [number, number][] }
  const buckets = new Map<string, Bucket[]>();
  const all: Bucket[] = [];
  for (const s of lines) {
    let th = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
    if (th < -angQ / 2) th += Math.PI;
    if (th >= Math.PI - angQ / 2) th -= Math.PI;
    const dx = Math.cos(th), dy = Math.sin(th);
    const c = -dy * s.x1 + dx * s.y1;
    const t1 = dx * s.x1 + dy * s.y1, t2 = dx * s.x2 + dy * s.y2;
    const kq = Math.round(th / angQ);
    let found: Bucket | undefined;
    for (const dk of [0, -1, 1]) {
      for (const b of buckets.get(`${kq + dk}`) ?? []) if (b.hidden === s.hidden && Math.abs(b.th - th) < angQ && Math.abs(b.c - c) < tol) found = b;
      if (found) break;
    }
    if (!found) {
      found = { th, c, hidden: s.hidden, iv: [] };
      const l = buckets.get(`${kq}`);
      if (l) l.push(found);
      else buckets.set(`${kq}`, [found]);
      all.push(found);
    }
    found.iv.push([Math.min(t1, t2), Math.max(t1, t2)]);
  }
  const union = (iv: [number, number][], gap: number) => {
    iv.sort((a, b) => a[0] - b[0]);
    const out: [number, number][] = [];
    for (const [a, b] of iv) {
      const last = out[out.length - 1];
      if (last && a <= last[1] + gap) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
    }
    return out;
  };
  for (const b of all) b.iv = union(b.iv, tol);
  const outLines: Seg2[] = [];
  for (const b of all) {
    let iv = b.iv;
    if (b.hidden) {
      // Subtract visible pieces of the same line.
      const kq = Math.round(b.th / angQ);
      const vis: [number, number][] = [];
      for (const dk of [0, -1, 1]) for (const o of buckets.get(`${kq + dk}`) ?? []) if (!o.hidden && Math.abs(o.th - b.th) < angQ && Math.abs(o.c - b.c) < tol * 1.5) vis.push(...o.iv);
      for (const [va, vb] of vis) {
        const next: [number, number][] = [];
        for (const [a, c] of iv) {
          if (vb + tol < a || va - tol > c) next.push([a, c]);
          else {
            if (va - tol > a) next.push([a, va - tol]);
            if (vb + tol < c) next.push([vb + tol, c]);
          }
        }
        iv = next;
      }
    }
    const dx = Math.cos(b.th), dy = Math.sin(b.th);
    for (const [a, c] of iv) {
      if (c - a < tol * (b.hidden ? 3 : 0.1)) continue;
      outLines.push({ x1: a * dx - b.c * dy, y1: a * dy + b.c * dx, x2: c * dx - b.c * dy, y2: c * dy + b.c * dx, hidden: b.hidden });
    }
  }
  // Arcs: bucket by circle, union angular ranges.
  interface ABucket { cx: number; cy: number; r: number; hidden: boolean; iv: [number, number][] }
  const ab: ABucket[] = [];
  const TAU = 2 * Math.PI;
  for (const a of arcs) {
    let b = ab.find((o) => o.hidden === a.hidden && Math.hypot(o.cx - a.cx, o.cy - a.cy) < tol * 2 && Math.abs(o.r - a.r) < tol * 2);
    if (!b) {
      b = { cx: a.cx, cy: a.cy, r: a.r, hidden: a.hidden, iv: [] };
      ab.push(b);
    }
    if (a.a1 - a.a0 >= TAU - 1e-6) b.iv.push([0, TAU]);
    else {
      const s = ((a.a0 % TAU) + TAU) % TAU, e = s + (a.a1 - a.a0);
      if (e > TAU) b.iv.push([s, TAU], [0, e - TAU]);
      else b.iv.push([s, e]);
    }
  }
  const outArcs: Arc2[] = [];
  for (const b of ab) {
    const gap = tol / b.r;
    let iv = union(b.iv, gap);
    if (b.hidden) {
      for (const o of ab) {
        if (o.hidden || Math.hypot(o.cx - b.cx, o.cy - b.cy) > tol * 3 || Math.abs(o.r - b.r) > tol * 3) continue;
        for (const [va, vb] of union(o.iv, gap)) {
          const next: [number, number][] = [];
          for (const [a, c] of iv) {
            if (vb + gap < a || va - gap > c) next.push([a, c]);
            else {
              if (va - gap > a) next.push([a, va - gap]);
              if (vb + gap < c) next.push([vb + gap, c]);
            }
          }
          iv = next;
        }
      }
    }
    iv = iv.filter(([a, c]) => (c - a) * b.r > tol * (b.hidden ? 3 : 1));
    if (iv.length === 1 && iv[0]![0] <= gap && iv[0]![1] >= TAU - gap) {
      outArcs.push({ cx: b.cx, cy: b.cy, r: b.r, a0: 0, a1: TAU, hidden: b.hidden });
      continue;
    }
    // Join the piece that ends at 2π with the one that starts at 0.
    if (iv.length > 1 && iv[0]![0] <= gap && iv[iv.length - 1]![1] >= TAU - gap) {
      const first = iv.shift()!;
      iv[iv.length - 1]![1] = TAU + first[1];
    }
    for (const [a, c] of iv) outArcs.push({ cx: b.cx, cy: b.cy, r: b.r, a0: a, a1: c, hidden: b.hidden });
  }
  return { lines: outLines, arcs: outArcs };
}

// ------------------------------------------------------------------------------------ sections

/** Keep the part of the mesh on the far side of a plane (depth along `tv` ≤ cut). */
function clipMesh(m: Model, tv: V3, cut: number): Mesh {
  const out: number[] = [];
  const inter = (p: V3, q: V3): V3 => {
    // Same result whichever triangle asks: order the end points.
    const [a, b] = p[0] < q[0] || (p[0] === q[0] && (p[1] < q[1] || (p[1] === q[1] && p[2] < q[2]))) ? [p, q] : [q, p];
    const da = dot(a, tv) - cut, db = dot(b, tv) - cut;
    const s = da / (da - db);
    return add(a, mul(sub(b, a), s));
  };
  for (let t = 0; t < m.nt; t++) {
    const P = [vtx(m, m.tri[t * 3]!), vtx(m, m.tri[t * 3 + 1]!), vtx(m, m.tri[t * 3 + 2]!)];
    const d = P.map((p) => dot(p, tv) - cut);
    if (d.every((x) => x <= 0)) {
      for (const p of P) out.push(...p);
      continue;
    }
    if (d.every((x) => x > 0)) continue;
    const poly: V3[] = [];
    for (let k = 0; k < 3; k++) {
      const a = P[k]!, b = P[(k + 1) % 3]!, da = d[k]!, db = d[(k + 1) % 3]!;
      if (da <= 0) poly.push(a);
      if ((da <= 0) !== (db <= 0)) poly.push(inter(a, b));
    }
    for (let k = 1; k + 1 < poly.length; k++) out.push(...poly[0]!, ...poly[k]!, ...poly[k + 1]!);
  }
  return { tris: Float64Array.from(out), count: out.length / 9 };
}

/** Closed loops where the plane depth = cut crosses the mesh, in the view's (u, v). Joined by mesh edge, not by distance. */
function sectionLoops(m: Model, spec: ViewSpec, cut: number): P2[][] {
  const side = new Uint8Array(m.nv);
  for (let v = 0; v < m.nv; v++) side[v] = dot(vtx(m, v), spec.tv) - cut < 0 ? 0 : 1;
  const edgeOf = new Map<number, number>();
  for (let e = 0; e < m.ne; e++) if (side[m.ea[e]!] !== side[m.eb[e]!]) edgeOf.set(m.ea[e]! * m.nv + m.eb[e]!, e);
  const point = (e: number): P2 => {
    const a = vtx(m, m.ea[e]!), b = vtx(m, m.eb[e]!);
    const da = dot(a, spec.tv) - cut, db = dot(b, spec.tv) - cut;
    const p = add(a, mul(sub(b, a), da / (da - db)));
    return [dot(p, spec.right), dot(p, spec.up)];
  };
  // Each triangle the plane crosses joins two crossed edges.
  const links = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    const l = links.get(a);
    if (l) l.push(b);
    else links.set(a, [b]);
  };
  for (let t = 0; t < m.nt; t++) {
    const crossed: number[] = [];
    for (let k = 0; k < 3; k++) {
      const a = m.tri[t * 3 + k]!, b = m.tri[t * 3 + ((k + 1) % 3)]!;
      if (side[a] === side[b]) continue;
      const e = edgeOf.get(Math.min(a, b) * m.nv + Math.max(a, b));
      if (e !== undefined) crossed.push(e);
    }
    if (crossed.length === 2) {
      link(crossed[0]!, crossed[1]!);
      link(crossed[1]!, crossed[0]!);
    }
  }
  const used = new Set<number>();
  const loops: P2[][] = [];
  for (const start of links.keys()) {
    if (used.has(start)) continue;
    const loop: number[] = [start];
    used.add(start);
    let prev = -1, cur = start, closed = false;
    for (;;) {
      const next = (links.get(cur) ?? []).find((e) => e !== prev && (!used.has(e) || e === start));
      if (next === undefined) break;
      if (next === start) {
        closed = true;
        break;
      }
      used.add(next);
      loop.push(next);
      prev = cur;
      cur = next;
    }
    if (closed && loop.length > 2) {
      // Drop repeated points (the plane through a vertex).
      const pts: P2[] = [];
      for (const e of loop) {
        const p = point(e);
        const q = pts[pts.length - 1];
        if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > m.diag * 1e-9) pts.push(p);
      }
      if (pts.length > 2) loops.push(pts);
    }
  }
  return loops;
}

// ------------------------------------------------------------------------------------ options & result

export interface DrawingOptions {
  /** Part name: the title and the drawing number. */
  name: string;
  title?: string;
  views?: ViewName[];
  projection?: 'third' | 'first';
  material?: string;
  /** General tolerance class, e.g. "ISO 2768-m". */
  tolerance?: string;
  notes?: string[];
  sheet?: 'auto' | 'A4' | 'A3' | 'A2' | 'A1';
  /** "1:2", "2:1", or a number (paper / model). */
  scale?: string | number;
  /** Section A-A: the x coordinate of the cutting plane (viewed from +x). Default: through the main hole. */
  sectionAt?: number;
  /** Write a DXF of this view: front, top, right, section, profile (a z-section through the base), or "section:z=4". */
  dxf?: string;
  drawnBy?: string;
  date?: Date;
  revision?: string;
}

export interface DrawingResult {
  svg: string;
  pdf: Buffer;
  /** The display list both were written from (paper mm, y down). */
  items: Item[];
  dxf?: string;
  dxfName?: string;
  sheet: string;
  scale: string;
  width: number;
  height: number;
  views: string[];
  /** What is on the drawing, one line each, for a reader without vision. */
  dimensions: string[];
  warnings: string[];
}

const SHEETS: Record<string, [number, number]> = { A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594] };
const SCALES = [10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01];
export const scaleLabel = (s: number): string => (s >= 1 ? `${fmtDim(s)}:1` : `1:${fmtDim(1 / s)}`);

function parseScale(s: string | number | undefined): number | undefined {
  if (s === undefined) return undefined;
  if (typeof s === 'number') return s > 0 ? s : undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(s);
  if (m) return Number(m[1]) / Number(m[2]);
  const v = Number(s);
  return v > 0 ? v : undefined;
}

const DENSITY: [RegExp, number, string][] = [
  [/stainless|1\.4301|1\.4404|304|316/i, 7.9, 'stainless steel'],
  [/steel|s235|s355|c45|1\.0038|42crmo4/i, 7.85, 'steel'],
  [/alu|6061|6082|7075|5083|almg|alsi/i, 2.7, 'aluminium'],
  [/brass|cuzn/i, 8.5, 'brass'],
  [/bronze/i, 8.8, 'bronze'],
  [/copper|cu-etp/i, 8.96, 'copper'],
  [/titan|ti-?6al/i, 4.43, 'titanium'],
  [/pla\b/i, 1.24, 'PLA'],
  [/petg/i, 1.27, 'PETG'],
  [/abs\b/i, 1.04, 'ABS'],
  [/pom|delrin|acetal/i, 1.41, 'POM'],
  [/nylon|pa6|pa12|\bpa\b/i, 1.14, 'nylon'],
  [/peek/i, 1.31, 'PEEK'],
  [/polycarbonate|\bpc\b/i, 1.2, 'PC'],
];

// ------------------------------------------------------------------------------------ dimension plans

/** A station along one view axis: a value, and where the feature is on the near side for the extension line. */
interface Station {
  value: number;
  /** Perpendicular coordinate of the feature end nearest the dimension band. */
  near: number;
  what: string;
}

interface AxisGroup {
  view: ViewName;
  /** 'u': horizontal dims below the view; 'v': vertical dims left of it. */
  dir: 'u' | 'v';
  world: number;
  datum: Station;
  stations: Station[];
  ordinate: boolean;
}

interface Callout {
  view: ViewName;
  kind: 'hole' | 'boss' | 'radius';
  /** Circle (view coordinates). For radii, `angle` is the arc's middle. */
  cx: number;
  cy: number;
  r: number;
  angle?: number;
  span?: [number, number];
  lines: string[];
  what: string;
}

interface Mark {
  view: ViewName;
  kind: 'cross' | 'axis';
  cx: number;
  cy: number;
  r: number;
  /** For axis lines: the end points in view coordinates. */
  a?: P2;
  b?: P2;
}

interface Plan {
  groups: AxisGroup[];
  callouts: Callout[];
  marks: Mark[];
  warnings: string[];
  dims: string[];
}

const AXES = ['X', 'Y', 'Z'];

/** Where the feature lines of a view meet the station: the end nearest the band. */
function nearSide(g: ViewGeo, dir: 'u' | 'v', value: number, tol: number): number | undefined {
  let best: number | undefined;
  const better = (x: number) => (best === undefined || (dir === 'u' ? x < best : x < best) ? x : best);
  for (const l of g.lines) {
    if (l.hidden) continue;
    if (dir === 'u') {
      if (Math.abs(l.x1 - value) < tol && Math.abs(l.x2 - value) < tol) best = better(Math.min(l.y1, l.y2));
      else if (Math.abs(l.x1 - value) < tol) best = better(l.y1);
      else if (Math.abs(l.x2 - value) < tol) best = better(l.y2);
    } else {
      if (Math.abs(l.y1 - value) < tol && Math.abs(l.y2 - value) < tol) best = better(Math.min(l.x1, l.x2));
      else if (Math.abs(l.y1 - value) < tol) best = better(l.x1);
      else if (Math.abs(l.y2 - value) < tol) best = better(l.x2);
    }
  }
  for (const a of g.arcs) {
    if (a.hidden) continue;
    // Tangent points of arcs at the station (a rounded corner's extreme).
    for (const ang of [0, Math.PI / 2, Math.PI, 1.5 * Math.PI]) {
      const inside = a.a1 - a.a0 >= 2 * Math.PI - 1e-6 || [ang, ang + 2 * Math.PI].some((x) => x >= a.a0 - 1e-6 && x <= a.a1 + 1e-6);
      if (!inside) continue;
      const x = a.cx + a.r * Math.cos(ang), y = a.cy + a.r * Math.sin(ang);
      if (dir === 'u' && Math.abs(x - value) < tol) best = better(y);
      if (dir === 'v' && Math.abs(y - value) < tol) best = better(x);
    }
  }
  return best;
}

function planDimensions(m: Model, f: Features, geos: Map<ViewName, ViewGeo>, sectionX: number | undefined): Plan {
  const plan: Plan = { groups: [], callouts: [], marks: [], warnings: [], dims: [] };
  const tol = m.diag * 5e-4 + 1e-6;
  const ortho = (['top', 'front', 'right', 'section'] as ViewName[]).filter((v) => geos.has(v));
  // Which view carries each world axis's overall size and steps.
  const owner: (ViewName | undefined)[] = [
    geos.has('top') ? 'top' : geos.has('front') ? 'front' : undefined,
    geos.has('top') ? 'top' : geos.has('right') ? 'right' : geos.has('section') ? 'section' : undefined,
    geos.has('front') ? 'front' : geos.has('right') ? 'right' : geos.has('section') ? 'section' : undefined,
  ];
  // Holes and bosses grouped by the view that sees them end-on.
  const endOn = (dir: number): ViewName | undefined => {
    const v = dir === 2 ? 'top' : dir === 1 ? 'front' : dir === 0 ? (geos.has('right') ? 'right' : 'section') : undefined;
    return v && geos.has(v) ? v : undefined;
  };
  const used = new Set<string>();
  for (const vn of ortho) {
    const g = geos.get(vn)!;
    const spec = g.spec;
    const stations: Station[][] = [[], []];
    const add2 = (k: 0 | 1, s: Station) => {
      const o = stations[k]!.find((o) => Math.abs(o.value - s.value) < tol);
      // Several features at one station: extend from the one nearest the band.
      if (o) o.near = Math.min(o.near, s.near);
      else stations[k]!.push(s);
    };
    // Steps and the overall size along the axes this view owns.
    for (const [k, world] of [[0, spec.uAxis], [1, spec.vAxis]] as [0 | 1, number][]) {
      if (world < 0 || owner[world] !== vn || used.has(`axis${world}`)) continue;
      used.add(`axis${world}`);
      const lo = m.lo[world]!, hi = m.hi[world]!;
      const dirc = k === 0 ? 'u' : 'v';
      for (const v of [hi, ...f.levels[world]!]) {
        if (v < lo + tol) continue;
        add2(k, { value: v, near: nearSide(g, dirc, v, tol) ?? (k === 0 ? g.lo[1] : g.lo[0]), what: Math.abs(v - hi) < tol ? `overall ${AXES[world]}` : `step ${AXES[world]}` });
      }
    }
    // Hole and boss centres seen end-on in this view.
    const axisDir = vn === 'top' ? 2 : vn === 'front' ? 1 : 0;
    const circles: { c: P2; r: number; hole?: Hole; boss?: Boss }[] = [];
    if (endOn(axisDir) === vn) {
      for (const h of f.holes) if (h.dir === axisDir) circles.push({ c: [dot(h.c, spec.right), dot(h.c, spec.up)], r: h.d / 2, hole: h });
      for (const b of f.bosses) if (b.dir === axisDir) circles.push({ c: [dot(b.c, spec.right), dot(b.c, spec.up)], r: b.d / 2, boss: b });
    }
    // Concentric features share one centre: position it once, mark it once with the largest radius.
    const centres: { c: P2; r: number }[] = [];
    for (const c of circles) {
      const o = centres.find((o) => Math.hypot(o.c[0] - c.c[0], o.c[1] - c.c[1]) < tol);
      if (o) o.r = Math.max(o.r, c.r);
      else centres.push({ c: c.c, r: c.r });
    }
    for (const c of centres) {
      plan.marks.push({ view: vn, kind: 'cross', cx: c.c[0], cy: c.c[1], r: c.r });
      add2(0, { value: c.c[0], near: c.c[1] - c.r, what: 'hole centre' });
      add2(1, { value: c.c[1], near: c.c[0] - c.r, what: 'hole centre' });
    }
    // Do not dimension a centre to the same value as a face (symmetric parts): keep the face.
    for (const k of [0, 1] as const) {
      const world = k === 0 ? spec.uAxis : spec.vAxis;
      if (world < 0 || !stations[k]!.length) continue;
      const lo = m.lo[world]!;
      const list = stations[k]!.filter((s) => s.value > lo + tol).sort((a, b) => a.value - b.value);
      if (!list.length) continue;
      const dirc = k === 0 ? 'u' : 'v';
      const datum: Station = { value: lo, near: nearSide(g, dirc, lo, tol) ?? (k === 0 ? g.lo[1] : g.lo[0]), what: 'datum' };
      plan.groups.push({ view: vn, dir: dirc, world, datum, stations: list, ordinate: list.length > 4 });
      for (const s of list) plan.dims.push(`${vn.toUpperCase()}: ${fmtDim(s.value - lo)} (${AXES[world]} ${s.what} from ${AXES[world]} datum)`);
    }
    // Hole callouts: identical holes grouped, one leader to the upper-right one.
    const holeGroups: { h: Hole; at: { c: P2; r: number }[] }[] = [];
    for (const c of circles) {
      if (!c.hole) continue;
      const key = holeCallout(c.hole, 1).join('|');
      const grp = holeGroups.find((g) => holeCallout(g.h, 1).join('|') === key);
      if (grp) grp.at.push(c);
      else holeGroups.push({ h: c.hole, at: [c] });
    }
    for (const hg of holeGroups) {
      const rep = hg.at.reduce((a, b) => (b.c[0] + b.c[1] > a.c[0] + a.c[1] ? b : a));
      const lines = holeCallout(hg.h, hg.at.length);
      const outer = Math.max(hg.h.d, hg.h.cbore?.d ?? 0, hg.h.csk?.d ?? 0) / 2;
      plan.callouts.push({ view: vn, kind: 'hole', cx: rep.c[0], cy: rep.c[1], r: outer, lines, what: lines.join(', ') });
      const std = holeStandard(hg.h.d);
      plan.dims.push(`${vn.toUpperCase()}: ${lines.join(' / ')}${std ? ` (${std})` : ''}`);
      if (hg.h.stepped) plan.warnings.push(`Hole ⌀${fmtDim(hg.h.d)} is stepped: only the drill and the counterbore are called out.`);
    }
    const bossGroups: { b: Boss; at: { c: P2; r: number }[] }[] = [];
    for (const c of circles) {
      if (!c.boss) continue;
      const grp = bossGroups.find((g) => Math.abs(g.b.d - c.boss!.d) < tol);
      if (grp) grp.at.push(c);
      else bossGroups.push({ b: c.boss, at: [c] });
    }
    for (const bg of bossGroups) {
      const rep = bg.at.reduce((a, b) => (b.c[0] - b.c[1] > a.c[0] - a.c[1] ? b : a));
      const text = `${bg.at.length > 1 ? `${bg.at.length}× ` : ''}⌀${fmtDim(bg.b.d)}`;
      plan.callouts.push({ view: vn, kind: 'boss', cx: rep.c[0], cy: rep.c[1], r: bg.b.d / 2, lines: [text], what: text });
      plan.dims.push(`${vn.toUpperCase()}: ${text} (boss / shaft)`);
    }
    // Axis lines for holes and bosses seen side-on.
    for (const item of [...f.holes, ...f.bosses] as (Hole | Boss)[]) {
      if (item.dir < 0 || Math.abs(dot(item.axis, spec.tv)) > 1e-6) continue;
      const p0 = add(item.c, mul(item.axis, item.t0 - dot(item.c, item.axis)));
      const p1 = add(item.c, mul(item.axis, item.t1 - dot(item.c, item.axis)));
      let a: P2 = [dot(p0, spec.right), dot(p0, spec.up)], b: P2 = [dot(p1, spec.right), dot(p1, spec.up)];
      const hole = item as Partial<Hole>;
      const r = Math.max(item.d, hole.cbore?.d ?? 0, hole.csk?.d ?? 0) / 2;
      // A section shows no hidden detail: only the axes of features the plane cuts.
      if (vn === 'section' && sectionX !== undefined && Math.abs(item.c[0] - sectionX) > r + tol && item.dir !== 0) continue;
      const same = plan.marks.find((o) => o.view === vn && o.kind === 'axis' && o.a && o.b && Math.abs((o.a[0] - a[0]) * (o.b[1] - o.a[1]) - (o.a[1] - a[1]) * (o.b[0] - o.a[0])) < tol * Math.hypot(o.b[0] - o.a[0], o.b[1] - o.a[1]) && Math.abs((o.a[0] - b[0]) * (o.b[1] - o.a[1]) - (o.a[1] - b[1]) * (o.b[0] - o.a[0])) < tol * Math.hypot(o.b[0] - o.a[0], o.b[1] - o.a[1]));
      if (same) {
        const all = [same.a!, same.b!, a, b];
        const horiz = Math.abs(b[0] - a[0]) > Math.abs(b[1] - a[1]);
        all.sort((p, q) => (horiz ? p[0] - q[0] : p[1] - q[1]));
        same.a = all[0]!;
        same.b = all[3]!;
        same.r = Math.max(same.r, r);
        continue;
      }
      a = [a[0], a[1]];
      b = [b[0], b[1]];
      plan.marks.push({ view: vn, kind: 'axis', cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, r, a, b });
    }
  }
  // Radii: partial arcs in the orthographic views, grouped by radius; each radius once on the sheet.
  const radiusDone: number[] = [];
  for (const vn of ortho) {
    const g = geos.get(vn)!;
    const groups: { r: number; arcs: Arc2[] }[] = [];
    for (const a of g.arcs) {
      if (a.hidden || a.a1 - a.a0 >= 2 * Math.PI - 1e-6) continue;
      if (a.r > m.diag * 0.5) continue;
      // Arcs of holes and bosses cut by hidden lines are not radii.
      if (plan.marks.some((k) => k.view === vn && k.kind === 'cross' && Math.hypot(k.cx - a.cx, k.cy - a.cy) < tol * 4)) continue;
      const grp = groups.find((o) => Math.abs(o.r - a.r) < tol * 2);
      if (grp) grp.arcs.push(a);
      else groups.push({ r: a.r, arcs: [a] });
    }
    for (const grp of groups) {
      if (radiusDone.some((r) => Math.abs(r - grp.r) < tol * 2)) continue;
      radiusDone.push(grp.r);
      const rep = grp.arcs.reduce((a, b) => (b.cx + b.cy > a.cx + a.cy ? b : a));
      const text = `${grp.arcs.length > 1 ? `${grp.arcs.length}× ` : ''}R${fmtDim(grp.r)}`;
      plan.callouts.push({ view: vn, kind: 'radius', cx: rep.cx, cy: rep.cy, r: rep.r, angle: (rep.a0 + rep.a1) / 2, span: [rep.a0, rep.a1], lines: [text], what: text });
      plan.dims.push(`${vn.toUpperCase()}: ${text}`);
    }
  }
  // Features not covered.
  for (const h of f.holes) if (h.dir < 0) plan.warnings.push(`Hole ⌀${fmtDim(h.d)} on an inclined axis is not dimensioned: add an auxiliary view or a note.`);
  for (const h of f.holes) if (h.dir >= 0 && !endOn(h.dir)) plan.warnings.push(`Hole ⌀${fmtDim(h.d)} along ${AXES[h.dir]} has no end-on view: add the ${h.dir === 2 ? 'top' : h.dir === 1 ? 'front' : 'right'} view to dimension it.`);
  for (let k = 0; k < 3; k++) if (!owner[k]) plan.warnings.push(`No view shows the ${AXES[k]} size: add views to dimension it.`);
  return plan;
}

// ------------------------------------------------------------------------------------ layout

const TEXT_H = 3.5;
const FONT = TEXT_H / CAP;
const ARROW = 3;
const FIRST = 9;
const STEP = 7.5;
const GAP_VIEWS = 14;

interface Placed {
  name: ViewName;
  geo: ViewGeo;
  s: number;
  ox: number;
  oy: number;
  /** Paper space needed beyond the geometry on each side. */
  band: { l: number; r: number; t: number; b: number };
}

function bands(name: ViewName, plan: Plan, cutLine: boolean): Placed['band'] {
  const band = { l: 2, r: 2, t: 2, b: 2 };
  for (const g of plan.groups) {
    if (g.view !== name) continue;
    const need = g.ordinate
      ? FIRST + Math.max(...g.stations.map((s) => textWidth(fmtDim(s.value - g.datum.value), FONT))) + 3
      : FIRST + STEP * (g.stations.length - 1) + TEXT_H + 2;
    if (g.dir === 'u') band.b = Math.max(band.b, need);
    else band.l = Math.max(band.l, need);
  }
  const callouts = plan.callouts.filter((c) => c.view === name);
  if (callouts.length) {
    const w = Math.max(...callouts.map((c) => Math.max(...c.lines.map((l) => textWidth(l, FONT))))) * 0.6;
    band.t = Math.max(band.t, 12);
    band.r = Math.max(band.r, 8 + w);
  }
  if (name === 'section' || name === 'iso') band.b += 9;
  if (cutLine) {
    band.t = Math.max(band.t, 10);
    band.b += 10;
  }
  return band;
}

interface Layout {
  placed: Placed[];
  lo: P2;
  hi: P2;
}

function layout(geos: Map<ViewName, ViewGeo>, plan: Plan, s: number, isoS: number, third: boolean, cutLine: boolean, gap = GAP_VIEWS): Layout {
  const placed = new Map<ViewName, Placed>();
  for (const [name, geo] of geos) placed.set(name, { name, geo, s: name === 'iso' ? isoS : s, ox: 0, oy: 0, band: bands(name, plan, cutLine && name === 'front') });
  const side = placed.get('right') ?? placed.get('section');
  const front = placed.get('front'), top = placed.get('top'), iso = placed.get('iso');
  // Extents of a view around its origin (paper, y down).
  const ext = (p: Placed) => ({
    l: -p.geo.lo[0] * p.s + p.band.l,
    r: p.geo.hi[0] * p.s + p.band.r,
    t: p.geo.hi[1] * p.s + p.band.t,
    b: -p.geo.lo[1] * p.s + p.band.b,
  });
  const anchor = front ?? top ?? side ?? iso;
  if (!anchor) return { placed: [], lo: [0, 0], hi: [0, 0] };
  const ea = ext(anchor);
  anchor.ox = 0;
  anchor.oy = 0;
  if (front && top) {
    // Same x: the top view above (third angle) or below (first angle) the front view.
    const et = ext(top);
    top.ox = front.ox;
    top.oy = third ? front.oy - ea.t - gap - et.b : front.oy + ea.b + gap + et.t;
  }
  if (front && side) {
    const es = ext(side);
    side.oy = front.oy;
    side.ox = third ? front.ox + ea.r + gap + es.l : front.ox - ea.l - gap - es.r;
  }
  if (iso && iso !== anchor) {
    // The free corner: beside the top view, over (or under) the side view.
    const ei = ext(iso);
    const w = ei.l + ei.r, h = ei.t + ei.b;
    const colRef = side ?? front!;
    const rowRef = top ?? front!;
    const er = ext(colRef), et = ext(rowRef);
    let x0: number, x1: number;
    if (side) {
      x0 = side.ox - er.l;
      x1 = side.ox + er.r;
    } else {
      x0 = third ? front!.ox + er.r + gap : front!.ox - er.l - gap - w;
      x1 = x0 + w;
    }
    let y0 = rowRef.oy - et.t, y1 = rowRef.oy + et.b;
    if (!top) {
      y0 = front!.oy - et.t;
      y1 = front!.oy + et.b;
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    let left = cx - w / 2, upper = cy - h / 2;
    // Overflow away from the other views only.
    if (side) {
      if (third && left < x0) left = x0;
      if (!third && left + w > x1) left = x1 - w;
    }
    if (top) {
      if (third && upper + h > y1) upper = y1 - h;
      if (!third && upper < y0) upper = y0;
    }
    iso.ox = left + ei.l;
    iso.oy = upper + ei.t;
  }
  const lo: P2 = [Infinity, Infinity], hi: P2 = [-Infinity, -Infinity];
  for (const p of placed.values()) {
    const e = ext(p);
    lo[0] = Math.min(lo[0], p.ox - e.l);
    hi[0] = Math.max(hi[0], p.ox + e.r);
    lo[1] = Math.min(lo[1], p.oy - e.t);
    hi[1] = Math.max(hi[1], p.oy + e.b);
  }
  return { placed: [...placed.values()], lo, hi };
}

// ------------------------------------------------------------------------------------ paper & collisions

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

class Paper {
  items: Item[] = [];
  segs: [number, number, number, number][] = [];
  boxes: Box[] = [];
  line(x1: number, y1: number, x2: number, y2: number, s: string, collide = true) {
    this.items.push({ k: 'line', x1, y1, x2, y2, s });
    if (collide) this.segs.push([x1, y1, x2, y2]);
  }
  text(x: number, y: number, t: string, h: number, anchor: 'start' | 'middle' | 'end' = 'start', rot = 0, bold = false, collide = true) {
    // ISO 3098 writes the diameter sign as a slashed capital O: Ø is in every font (and WinAnsi).
    t = t.replace(/⌀/g, 'Ø');
    this.items.push({ k: 'text', x, y, t, h, anchor, rot: rot || undefined, bold: bold || undefined });
    if (collide) this.boxes.push(textBox(x, y, t, h, anchor, rot));
  }
  arcSegs(cx: number, cy: number, r: number, a0: number, a1: number) {
    const n = Math.max(4, Math.ceil(((a1 - a0) * r) / 2));
    for (let i = 0; i < n; i++) {
      const p = a0 + ((a1 - a0) * i) / n, q = a0 + ((a1 - a0) * (i + 1)) / n;
      this.segs.push([cx + r * Math.cos(p), cy - r * Math.sin(p), cx + r * Math.cos(q), cy - r * Math.sin(q)]);
    }
  }
  arrow(tx: number, ty: number, dx: number, dy: number) {
    // Tip at (tx, ty), pointing along (dx, dy).
    const l = Math.hypot(dx, dy) || 1;
    const ux = dx / l, uy = dy / l;
    const bx = tx - ux * ARROW, by = ty - uy * ARROW;
    const w = ARROW * 0.18;
    this.items.push({ k: 'poly', pts: [tx, ty, bx - uy * w, by + ux * w, bx + uy * w, by - ux * w], s: 'thin', fill: true, closed: true });
  }
  /** How badly a box collides with what is already on the paper. */
  cost(b: Box, ignore = 0): number {
    let c = 0;
    for (const o of this.boxes) if (o.x0 < b.x1 && o.x1 > b.x0 && o.y0 < b.y1 && o.y1 > b.y0) c += 40;
    for (let i = 0; i < this.segs.length - ignore; i++) if (segBox(this.segs[i]!, b)) c += 8;
    return c;
  }
  segCost(s: [number, number, number, number]): number {
    let c = 0;
    for (const o of this.boxes) if (segBox(s, o)) c += 30;
    for (const o of this.segs) if (segCross(s, o)) c += 3;
    return c;
  }
}

function textBox(x: number, y: number, t: string, h: number, anchor: string, rot: number): Box {
  const w = textWidth(t, h / CAP);
  const shift = anchor === 'middle' ? w / 2 : anchor === 'end' ? w : 0;
  const pad = 0.6;
  if (Math.abs(rot) === 90) {
    // Reading upwards: the text runs along -y from (x, y).
    const y0 = y + shift - w, y1 = y + shift;
    return { x0: x - h - pad, x1: x + pad, y0: y0 - pad, y1: y1 + pad };
  }
  return { x0: x - shift - pad, x1: x - shift + w + pad, y0: y - h - pad, y1: y + pad };
}

function segBox(s: [number, number, number, number], b: Box): boolean {
  let [x1, y1, x2, y2] = s;
  // Liang–Barsky clip.
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  for (const [p, q] of [[-dx, x1 - b.x0], [dx, b.x1 - x1], [-dy, y1 - b.y0], [dy, b.y1 - y1]] as [number, number][]) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  void x1;
  void y1;
  void x2;
  void y2;
  return t0 <= t1;
}

function segCross(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  const d = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d1 = d(b[0], b[1], b[2], b[3], a[0], a[1]), d2 = d(b[0], b[1], b[2], b[3], a[2], a[3]);
  const d3 = d(a[0], a[1], a[2], a[3], b[0], b[1]), d4 = d(a[0], a[1], a[2], a[3], b[2], b[3]);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/** A chain line (long dash, gap, short dash, gap) from the middle out, ending in long dashes. */
function chainDashes(x1: number, y1: number, x2: number, y2: number, centreDot = true): [number, number, number, number][] {
  const L = Math.hypot(x2 - x1, y2 - y1);
  if (L < 1e-6) return [];
  const ux = (x2 - x1) / L, uy = (y2 - y1) / L;
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const half = L / 2;
  const out: [number, number, number, number][] = [];
  const seg = (a: number, b: number) => out.push([mx + ux * a, my + uy * a, mx + ux * b, my + uy * b]);
  // Pattern outwards from the centre: short dash (±0.75), gap 1, long dash ~9, gap 1, short 1, gap 1, ...
  const pieces: [number, number][] = [];
  let at = 0;
  if (centreDot) {
    pieces.push([0, Math.min(0.75, half)]);
    at = 0.75 + 1;
  }
  while (at < half) {
    const remaining = half - at;
    if (remaining <= 12) {
      pieces.push([at, half]);
      break;
    }
    pieces.push([at, at + 8]);
    pieces.push([at + 9, at + 10]);
    at += 11;
  }
  for (const [a, b] of pieces) {
    if (a === 0) seg(-b, b);
    else {
      seg(a, b);
      seg(-b, -a);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ the drawing

interface Built {
  paper: Paper;
  dims: string[];
}

function drawViews(paper: Paper, lay: Layout, plan: Plan, f: Features, opts: { cutX?: number; frontName: boolean; isoLabel?: string; area: Box }): void {
  const byName = new Map(lay.placed.map((p) => [p.name, p]));
  const X = (p: Placed, u: number) => p.ox + u * p.s;
  const Y = (p: Placed, v: number) => p.oy - v * p.s;
  // Geometry, hidden first so visible lines draw over them.
  for (const p of lay.placed) {
    paper.items.push({ k: 'begin', id: `view-${p.name}` });
    if (p.geo.cut) {
      const loops = p.geo.cut.map((loop) => loop.flatMap(([u, v]) => [X(p, u), Y(p, v)]));
      paper.items.push({ k: 'hatch', loops, spacing: 2.5, angle: 45 });
    }
    for (const hidden of [true, false]) {
      const s = hidden ? 'hidden' : 'visible';
      // Runs of joined lines (ellipses in the pictorial view, outlines) as one polyline each.
      const own = p.geo.lines.filter((l) => l.hidden === hidden);
      for (const chain of chainSegments(own, 1e-3 / p.s)) {
        const pts = chain.pts.flatMap(([u, v]) => [X(p, u), Y(p, v)]);
        if (chain.pts.length === 2) {
          paper.line(pts[0]!, pts[1]!, pts[2]!, pts[3]!, s);
          continue;
        }
        paper.items.push({ k: 'poly', pts, s, closed: chain.closed });
        for (let i = 0; i + 3 < pts.length; i += 2) paper.segs.push([pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!]);
        if (chain.closed) paper.segs.push([pts[pts.length - 2]!, pts[pts.length - 1]!, pts[0]!, pts[1]!]);
      }
      for (const a of p.geo.arcs) {
        if (a.hidden !== hidden) continue;
        const cx = X(p, a.cx), cy = Y(p, a.cy), r = a.r * p.s;
        if (a.a1 - a.a0 >= 2 * Math.PI - 1e-6) paper.items.push({ k: 'circle', cx, cy, r, s });
        else paper.items.push({ k: 'arc', cx, cy, r, a0: (a.a0 * 180) / Math.PI, a1: (a.a1 * 180) / Math.PI, s });
        paper.arcSegs(cx, cy, r, a.a0, a.a1);
      }
    }
    paper.items.push({ k: 'end' });
  }
  paper.items.push({ k: 'begin', id: 'annotations' });
  // Centre marks and axis lines.
  for (const mk of plan.marks) {
    const p = byName.get(mk.view);
    if (!p) continue;
    const ext = 2.5;
    if (mk.kind === 'cross') {
      const cx = X(p, mk.cx), cy = Y(p, mk.cy), r = mk.r * p.s;
      const L = r + ext;
      if (r < 1.2) {
        paper.line(cx - L, cy, cx + L, cy, 'thin', false);
        paper.line(cx, cy - L, cx, cy + L, 'thin', false);
      } else {
        for (const d of [...chainDashes(cx - L, cy, cx + L, cy), ...chainDashes(cx, cy - L, cx, cy + L)]) paper.line(d[0], d[1], d[2], d[3], 'center', false);
      }
    } else if (mk.a && mk.b) {
      const ax = X(p, mk.a[0]), ay = Y(p, mk.a[1]), bx = X(p, mk.b[0]), by = Y(p, mk.b[1]);
      const l = Math.hypot(bx - ax, by - ay) || 1;
      const ux = (bx - ax) / l, uy = (by - ay) / l;
      for (const d of chainDashes(ax - ux * ext, ay - uy * ext, bx + ux * ext, by + uy * ext, false)) paper.line(d[0], d[1], d[2], d[3], 'center', false);
    }
  }
  // Cutting plane A-A in the front view.
  const front = byName.get('front');
  if (opts.cutX !== undefined && front && byName.has('section')) {
    const x = X(front, opts.cutX);
    const yTop = Y(front, front.geo.hi[1]) - 6, yBot = Y(front, front.geo.lo[1]) + 6;
    for (const d of chainDashes(x, yTop, x, yBot, false)) paper.line(d[0], d[1], d[2], d[3], 'thin', false);
    for (const y of [yTop, yBot]) {
      paper.items.push({ k: 'line', x1: x, y1: y - (y === yTop ? 0 : 0), x2: x, y2: y + (y === yTop ? 4 : -4), s: 'border' });
      // Arrow: the direction of sight, towards -x (to the left on the front view).
      paper.line(x, y, x - 7, y, 'thin');
      paper.arrow(x - 7, y, -1, 0);
      paper.text(x - 9, y + (y === yTop ? -1.5 : 5.5), 'A', 5, 'end', 0, true);
    }
  }
  // View labels.
  const sec = byName.get('section');
  if (sec) {
    const y = Y(sec, sec.geo.lo[1]) + sec.band.b - 3;
    paper.text(X(sec, (sec.geo.lo[0] + sec.geo.hi[0]) / 2), y, 'SECTION A-A', 5, 'middle', 0, true);
  }
  const iso = byName.get('iso');
  if (iso && opts.isoLabel) {
    paper.text(X(iso, (iso.geo.lo[0] + iso.geo.hi[0]) / 2), Y(iso, iso.geo.lo[1]) + 8, opts.isoLabel, TEXT_H, 'middle');
  }
  // Linear dimensions.
  for (const g of plan.groups) {
    const p = byName.get(g.view);
    if (!p) continue;
    if (g.ordinate) drawOrdinate(paper, p, g);
    else drawBaseline(paper, p, g);
  }
  // Leaders last: they find space among everything else.
  const area = opts.area;
  for (const c of plan.callouts) {
    const p = byName.get(c.view);
    if (p) drawLeader(paper, p, c, area);
  }
  paper.items.push({ k: 'end' });
  void f;
}

function drawBaseline(paper: Paper, p: Placed, g: AxisGroup): void {
  const X = (u: number) => p.ox + u * p.s;
  const Y = (v: number) => p.oy - v * p.s;
  const gap = 1, over = 2;
  if (g.dir === 'u') {
    const base = Y(p.geo.lo[1]);
    g.stations.forEach((st, i) => {
      const yd = base + FIRST + STEP * i;
      const xa = X(g.datum.value), xb = X(st.value);
      // Extension lines from the features down to just past the dimension line.
      const ya = Y(g.datum.near) + gap, yb = Y(st.near) + gap;
      paper.line(xa, ya, xa, yd + over, 'dim');
      paper.line(xb, yb, xb, yd + over, 'dim');
      linearDim(paper, xa, yd, xb, yd, fmtDim(st.value - g.datum.value), 'h');
    });
  } else {
    const base = X(p.geo.lo[0]);
    g.stations.forEach((st, i) => {
      const xd = base - FIRST - STEP * i;
      const ya = Y(g.datum.value), yb = Y(st.value);
      const xa = X(g.datum.near) - gap, xb = X(st.near) - gap;
      paper.line(xa, ya, xd - over, ya, 'dim');
      paper.line(xb, yb, xd - over, yb, 'dim');
      linearDim(paper, xd, ya, xd, yb, fmtDim(st.value - g.datum.value), 'v');
    });
  }
}

/** A dimension line between two points on a horizontal or vertical line, with arrows and text above it. */
function linearDim(paper: Paper, x1: number, y1: number, x2: number, y2: number, text: string, dir: 'h' | 'v'): void {
  const w = textWidth(text, FONT);
  const L = dir === 'h' ? Math.abs(x2 - x1) : Math.abs(y2 - y1);
  const inside = L >= w + 2 * ARROW + 2;
  const before = paper.segs.length;
  if (dir === 'h') {
    const [a, b] = x1 < x2 ? [x1, x2] : [x2, x1];
    const y = y1;
    if (inside) {
      paper.line(a, y, b, y, 'dim');
      paper.arrow(a, y, -1, 0);
      paper.arrow(b, y, 1, 0);
    } else {
      paper.line(a - ARROW - 2, y, b + ARROW + 2, y, 'dim');
      paper.arrow(a, y, 1, 0);
      paper.arrow(b, y, -1, 0);
    }
    // Text above the line: centred if it fits and is clear, else slid along or put outside.
    const cands: [number, string][] = inside
      ? [[(a + b) / 2, 'middle'], [a + ARROW + 1 + w / 2, 'middle'], [b - ARROW - 1 - w / 2, 'middle'], [(a * 2 + b) / 3, 'middle'], [(a + 2 * b) / 3, 'middle']]
      : [[b + ARROW + 2.5, 'start'], [a - ARROW - 2.5, 'end']];
    let best = cands[0]!, bestCost = Infinity;
    cands.forEach((c, i) => {
      const box = textBox(c[0], y - 1, text, TEXT_H, c[1], 0);
      const cost = paper.cost(box, paper.segs.length - before) + i * 0.5;
      if (cost < bestCost) {
        bestCost = cost;
        best = c;
      }
    });
    if (!inside && best[1] === 'start') paper.line(b, y, b + ARROW + 2 + w + 1, y, 'dim');
    if (!inside && best[1] === 'end') paper.line(a - ARROW - 2 - w - 1, y, a, y, 'dim');
    paper.text(best[0], y - 1, text, TEXT_H, best[1] as 'middle');
  } else {
    const [a, b] = y1 < y2 ? [y1, y2] : [y2, y1];
    const x = x1;
    if (inside) {
      paper.line(x, a, x, b, 'dim');
      paper.arrow(x, a, 0, -1);
      paper.arrow(x, b, 0, 1);
    } else {
      paper.line(x, a - ARROW - 2, x, b + ARROW + 2, 'dim');
      paper.arrow(x, a, 0, 1);
      paper.arrow(x, b, 0, -1);
    }
    // Text reads from the right: rotated 90°, left of the line.
    const cands: [number, string][] = inside
      ? [[(a + b) / 2, 'middle'], [b - ARROW - 1 - w / 2, 'middle'], [a + ARROW + 1 + w / 2, 'middle']]
      : [[a - ARROW - 2.5, 'start'], [b + ARROW + 2.5, 'end']];
    let best = cands[0]!, bestCost = Infinity;
    cands.forEach((c, i) => {
      const box = textBox(x - 1, c[0], text, TEXT_H, c[1], 90);
      const cost = paper.cost(box, paper.segs.length - before) + i * 0.5;
      if (cost < bestCost) {
        bestCost = cost;
        best = c;
      }
    });
    if (!inside && best[1] === 'start') paper.line(x, a - ARROW - 2 - w - 1, x, a, 'dim');
    if (!inside && best[1] === 'end') paper.line(x, b, x, b + ARROW + 2 + w + 1, 'dim');
    paper.text(x - 1, best[0], text, TEXT_H, best[1] as 'middle', 90);
  }
}

function drawOrdinate(paper: Paper, p: Placed, g: AxisGroup): void {
  const X = (u: number) => p.ox + u * p.s;
  const Y = (v: number) => p.oy - v * p.s;
  const all = [g.datum, ...g.stations];
  const minGap = TEXT_H + 1.5;
  // Spread text positions apart where features are close; jog the lines to reach them.
  const pos = all.map((s) => (g.dir === 'u' ? X(s.value) : Y(s.value)));
  const spread = [...pos];
  const order = spread.map((_, i) => i).sort((a, b) => spread[a]! - spread[b]!);
  for (let k = 1; k < order.length; k++) {
    const prev = spread[order[k - 1]!]!, cur = order[k]!;
    if (spread[cur]! < prev + minGap) spread[cur] = prev + minGap;
  }
  if (g.dir === 'u') {
    const base = Y(p.geo.lo[1]);
    const yEnd = base + FIRST;
    all.forEach((s, i) => {
      const x = pos[i]!, xs = spread[i]!;
      const y0 = Y(s.near) + 1;
      if (Math.abs(xs - x) < 0.01) paper.line(x, y0, x, yEnd, 'dim');
      else {
        paper.line(x, y0, x, yEnd - 4, 'dim');
        paper.line(x, yEnd - 4, xs, yEnd - 2, 'dim');
        paper.line(xs, yEnd - 2, xs, yEnd, 'dim');
      }
      paper.text(xs + TEXT_H / 2, yEnd + 1, fmtDim(s.value - g.datum.value), TEXT_H, 'end', 90);
    });
  } else {
    const base = X(p.geo.lo[0]);
    const xEnd = base - FIRST;
    all.forEach((s, i) => {
      const y = pos[i]!, ys = spread[i]!;
      const x0 = X(s.near) - 1;
      if (Math.abs(ys - y) < 0.01) paper.line(x0, y, xEnd, y, 'dim');
      else {
        paper.line(x0, y, xEnd + 4, y, 'dim');
        paper.line(xEnd + 4, y, xEnd + 2, ys, 'dim');
        paper.line(xEnd + 2, ys, xEnd, ys, 'dim');
      }
      paper.text(xEnd - 1, ys + TEXT_H / 2, fmtDim(s.value - g.datum.value), TEXT_H, 'end');
    });
  }
}

function drawLeader(paper: Paper, p: Placed, c: Callout, area: Box): void {
  const cx = p.ox + c.cx * p.s, cy = p.oy - c.cy * p.s, r = c.r * p.s;
  const widths = c.lines.map((l) => textWidth(l, FONT));
  const w = Math.max(...widths);
  const lineH = TEXT_H * 1.7;
  const H = lineH * (c.lines.length - 1) + TEXT_H;
  let angles = [45, 135, 30, 150, 60, 120, -45, -135, -30, -150, 15, 165, 75, 105, -60, -120];
  if (c.kind === 'radius' && c.span) {
    const [a0, a1] = c.span;
    const mid = ((a0 + a1) / 2) * (180 / Math.PI);
    angles = [mid, mid - 15, mid + 15, mid - 30, mid + 30].filter((a) => (a * Math.PI) / 180 >= a0 - 1e-6 && (a * Math.PI) / 180 <= a1 + 1e-6);
    if (!angles.length) angles = [mid];
  }
  let best: { cost: number; draw: () => void } | undefined;
  for (const [ai, deg] of angles.entries()) {
    const a = (deg * Math.PI) / 180;
    const ux = Math.cos(a), uy = -Math.sin(a);
    for (const L of [7, 11, 16, 22, 30]) {
      const tx = cx + ux * r, ty = cy + uy * r;
      const kx = tx + ux * L, ky = ty + uy * L;
      const right = ux >= -1e-9;
      const shoulder = 3;
      const sx = kx + (right ? shoulder : -shoulder);
      const textX = sx + (right ? 1 : -1);
      // Text block: first line centred on the shoulder, others below.
      const top = ky - TEXT_H / 2 - 0.2;
      const box: Box = right ? { x0: textX - 0.6, x1: textX + w + 0.6, y0: top - 0.6, y1: top + H + 0.6 } : { x0: textX - w - 0.6, x1: textX + 0.6, y0: top - 0.6, y1: top + H + 0.6 };
      let cost = paper.cost(box) + paper.segCost([tx + ux * 0.5, ty + uy * 0.5, kx, ky]) + L * 0.15 + ai * 0.3;
      if (box.x0 < area.x0 || box.x1 > area.x1 || box.y0 < area.y0 || box.y1 > area.y1) cost += 500;
      if (!best || cost < best.cost) {
        best = {
          cost,
          draw: () => {
            paper.line(tx, ty, kx, ky, 'dim');
            paper.line(kx, ky, sx, ky, 'dim');
            paper.arrow(tx, ty, -ux, -uy);
            c.lines.forEach((t, i) => paper.text(textX, top + TEXT_H + i * lineH, t, TEXT_H, right ? 'start' : 'end'));
          },
        };
      }
    }
  }
  best?.draw();
}

// ------------------------------------------------------------------------------------ sheet

function projectionSymbol(paper: Paper, x: number, y: number, third: boolean): void {
  // ISO 5456-2: a truncated cone and its end view. h = cone small diameter.
  const h = 3.4;
  const D = 2 * h, Lc = 1.7 * h;
  const circles = (cx: number) => {
    paper.items.push({ k: 'circle', cx, cy: y, r: D / 2, s: 'frame' });
    paper.items.push({ k: 'circle', cx, cy: y, r: h / 2, s: 'frame' });
    paper.items.push({ k: 'line', x1: cx - D / 2 - 1.5, y1: y, x2: cx + D / 2 + 1.5, y2: y, s: 'thin' });
    paper.items.push({ k: 'line', x1: cx, y1: y - D / 2 - 1.5, x2: cx, y2: y + D / 2 + 1.5, s: 'thin' });
  };
  const cone = (x0: number, narrowRight: boolean) => {
    const xl = x0, xr = x0 + Lc;
    const hl = narrowRight ? D / 2 : h / 2, hr = narrowRight ? h / 2 : D / 2;
    paper.items.push({ k: 'poly', pts: [xl, y - hl, xr, y - hr, xr, y + hr, xl, y + hl], s: 'frame', closed: true });
    paper.items.push({ k: 'line', x1: xl - 1.5, y1: y, x2: xr + 1.5, y2: y, s: 'thin' });
  };
  if (third) {
    // The view from the small end is drawn on the small end's side.
    cone(x, true);
    circles(x + Lc + 3 + D / 2 + 1.5);
  } else {
    circles(x + D / 2 + 1.5);
    cone(x + D + 3 + 3, true);
  }
}

interface SheetInfo {
  name: string;
  title: string;
  material: string;
  tolerance: string;
  scale: string;
  third: boolean;
  sheet: string;
  date: string;
  drawnBy: string;
  revision: string;
  mass: string;
  notes: string[];
}

const TB_W = 180;
const TB_H = 33;

/** Wrap note text into lines that fit a width. */
function wrap(text: string, width: number, size: number): string[] {
  const words = text.split(/\s+/);
  const out: string[] = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (textWidth(next, size / CAP) > width && line) {
      out.push(line);
      line = w;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

function noteLines(notes: string[], width: number): string[][] {
  return notes.map((n, i) => wrap(`${i + 1}.  ${n}`, width, 2.5));
}

function drawSheet(paper: Paper, W: number, H: number, info: SheetInfo): { frame: Box; viewArea: Box } {
  const L = 20, M = 10;
  const frame: Box = { x0: L, y0: M, x1: W - M, y1: H - M };
  paper.items.push({ k: 'begin', id: 'sheet' });
  // Trimmed sheet edge and the drawing frame.
  paper.items.push({ k: 'poly', pts: [0.5, 0.5, W - 0.5, 0.5, W - 0.5, H - 0.5, 0.5, H - 0.5], s: 'thin', closed: true });
  paper.items.push({ k: 'poly', pts: [frame.x0, frame.y0, frame.x1, frame.y0, frame.x1, frame.y1, frame.x0, frame.y1], s: 'border', closed: true });
  // Centring marks.
  paper.items.push({ k: 'line', x1: W / 2, y1: 0.5, x2: W / 2, y2: frame.y0 + 5, s: 'border' });
  paper.items.push({ k: 'line', x1: W / 2, y1: H - 0.5, x2: W / 2, y2: frame.y1 - 5, s: 'border' });
  paper.items.push({ k: 'line', x1: 0.5, y1: H / 2, x2: frame.x0 + 5, y2: H / 2, s: 'border' });
  paper.items.push({ k: 'line', x1: W - 0.5, y1: H / 2, x2: frame.x1 - 5, y2: H / 2, s: 'border' });
  // Grid reference zones: numbers across, letters down, about 50 mm each.
  const cols = Math.max(2, Math.round((frame.x1 - frame.x0) / 50) & ~1), rows = Math.max(2, Math.round((frame.y1 - frame.y0) / 50) & ~1);
  const zone = 5;
  paper.items.push({ k: 'poly', pts: [frame.x0 + zone, frame.y0 + zone, frame.x1 - zone, frame.y0 + zone, frame.x1 - zone, frame.y1 - zone, frame.x0 + zone, frame.y1 - zone], s: 'thin', closed: true });
  for (let i = 0; i < cols; i++) {
    const x0 = frame.x0 + ((frame.x1 - frame.x0) * i) / cols, x1 = frame.x0 + ((frame.x1 - frame.x0) * (i + 1)) / cols;
    if (i > 0) {
      paper.items.push({ k: 'line', x1: x0, y1: frame.y0, x2: x0, y2: frame.y0 + zone, s: 'thin' });
      paper.items.push({ k: 'line', x1: x0, y1: frame.y1, x2: x0, y2: frame.y1 - zone, s: 'thin' });
    }
    paper.text((x0 + x1) / 2, frame.y0 + 3.75, String(i + 1), 2.5, 'middle', 0, false, false);
    paper.text((x0 + x1) / 2, frame.y1 - 1.25, String(i + 1), 2.5, 'middle', 0, false, false);
  }
  for (let j = 0; j < rows; j++) {
    const y0 = frame.y0 + ((frame.y1 - frame.y0) * j) / rows, y1 = frame.y0 + ((frame.y1 - frame.y0) * (j + 1)) / rows;
    if (j > 0) {
      paper.items.push({ k: 'line', x1: frame.x0, y1: y0, x2: frame.x0 + zone, y2: y0, s: 'thin' });
      paper.items.push({ k: 'line', x1: frame.x1, y1: y0, x2: frame.x1 - zone, y2: y0, s: 'thin' });
    }
    const letter = String.fromCharCode(65 + j);
    paper.text(frame.x0 + zone / 2, (y0 + y1) / 2 + 1.25, letter, 2.5, 'middle', 0, false, false);
    paper.text(frame.x1 - zone / 2, (y0 + y1) / 2 + 1.25, letter, 2.5, 'middle', 0, false, false);
  }
  const inner: Box = { x0: frame.x0 + zone, y0: frame.y0 + zone, x1: frame.x1 - zone, y1: frame.y1 - zone };
  // Title block, bottom right (ISO 7200 fields).
  const tb: Box = { x0: inner.x1 - TB_W, y0: inner.y1 - TB_H, x1: inner.x1, y1: inner.y1 };
  paper.items.push({ k: 'poly', pts: [tb.x0, tb.y0, tb.x1, tb.y0, tb.x1, tb.y1, tb.x0, tb.y1], s: 'border', closed: true });
  const rowsH = [13, 10, 10];
  const cells: [number, string, string, number, boolean?][][] = [
    [[96, 'TITLE', info.title.toUpperCase(), 5, true], [62, 'DRAWING NO.', info.name.toUpperCase(), 3.5], [22, 'REV', info.revision, 5, true]],
    [[58, 'MATERIAL', info.material, 3], [48, 'GENERAL TOLERANCES', info.tolerance, 3], [26, 'SCALE', info.scale, 3.5, true], [48, 'PROJECTION', '', 3]],
    [[34, 'DRAWN', info.drawnBy, 3], [26, 'DATE', info.date, 3], [20, 'UNITS', 'mm', 3], [20, 'SIZE', info.sheet, 3], [20, 'SHEET', '1 / 1', 3], [60, info.mass.startsWith('MASS') ? 'MASS' : 'VOLUME', info.mass.replace(/^(MASS|VOLUME)\s*/, ''), 3]],
  ];
  let y = tb.y0;
  cells.forEach((row, ri) => {
    const h = rowsH[ri]!;
    if (ri > 0) paper.items.push({ k: 'line', x1: tb.x0, y1: y, x2: tb.x1, y2: y, s: 'frame' });
    let x = tb.x0;
    row.forEach(([w, label, text, size, bold], ci) => {
      let value = text;
      if (ci > 0) paper.items.push({ k: 'line', x1: x, y1: y, x2: x, y2: y + h, s: 'frame' });
      paper.text(x + 1.2, y + 2.6, label, 1.8, 'start', 0, false, false);
      if (label === 'PROJECTION') {
        projectionSymbol(paper, x + 6, y + h / 2 + 1.4, info.third);
        paper.text(x + w - 1.5, y + h - 2, info.third ? 'THIRD ANGLE' : 'FIRST ANGLE', 2, 'end', 0, false, false);
      } else {
        let sz = size;
        while (sz > 1.8 && textWidth(value, sz / CAP, bold) > w - 3) sz -= 0.25;
        while (value.length > 4 && textWidth(value, sz / CAP, bold) > w - 3) value = value.slice(0, -2) + '…';
        paper.text(x + 1.5, y + h - (h - sz) / 2 + (ri === 0 ? 1 : 0.8), value, sz, 'start', 0, !!bold, false);
      }
      x += w;
    });
    y += h;
  });
  paper.boxes.push({ x0: tb.x0 - 2, y0: tb.y0 - 2, x1: tb.x1, y1: tb.y1 });
  // Notes, left of the title block.
  const notesW = tb.x0 - inner.x0 - 8;
  const wrapped = noteLines(info.notes, notesW - 4);
  const count = wrapped.reduce((s, l) => s + l.length, 0);
  const nh = 6 + count * 3.9;
  const ny0 = Math.min(tb.y0, inner.y1 - nh);
  if (info.notes.length) {
    let yy = ny0 + 3.6;
    paper.text(inner.x0 + 3, yy, 'NOTES', 2.8, 'start', 0, true, false);
    yy += 4.6;
    for (const note of wrapped) {
      for (const [i, l] of note.entries()) {
        paper.text(inner.x0 + 3 + (i ? 5 : 0), yy, l, 2.5, 'start', 0, false, false);
        yy += 3.9;
      }
    }
    paper.boxes.push({ x0: inner.x0, y0: ny0, x1: inner.x0 + notesW, y1: inner.y1 });
  }
  paper.items.push({ k: 'end' });
  const viewArea: Box = { x0: inner.x0 + 3, y0: inner.y0 + 3, x1: inner.x1 - 3, y1: Math.min(tb.y0, ny0) - 4 };
  return { frame: inner, viewArea };
}

// ------------------------------------------------------------------------------------ SVG

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r3 = (v: number) => String(Math.round(v * 1000) / 1000);

export function toSvg(items: Item[], W: number, H: number, title: string): string {
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">`,
    `<title>${esc(title)}</title>`,
    `<rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/>`,
    `<g fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round" font-family="'Liberation Sans', Helvetica, Arial, sans-serif">`,
  ];
  let clip = 0;
  const strokeAttr = (s: string) => {
    const st = STYLES[s] ?? STYLES.thin!;
    return `stroke-width="${st.width}"${st.dash ? ` stroke-dasharray="${st.dash.join(' ')}"` : ''} class="${s}"`;
  };
  for (const it of items) {
    switch (it.k) {
      case 'line':
        out.push(`<line x1="${r3(it.x1)}" y1="${r3(it.y1)}" x2="${r3(it.x2)}" y2="${r3(it.y2)}" ${strokeAttr(it.s)}/>`);
        break;
      case 'circle':
        out.push(`<circle cx="${r3(it.cx)}" cy="${r3(it.cy)}" r="${r3(it.r)}" ${strokeAttr(it.s)}/>`);
        break;
      case 'arc': {
        const a0 = (it.a0 * Math.PI) / 180, a1 = (it.a1 * Math.PI) / 180;
        const x0 = it.cx + it.r * Math.cos(a0), y0 = it.cy - it.r * Math.sin(a0);
        const x1 = it.cx + it.r * Math.cos(a1), y1 = it.cy - it.r * Math.sin(a1);
        const large = it.a1 - it.a0 > 180 ? 1 : 0;
        out.push(`<path d="M${r3(x0)} ${r3(y0)}A${r3(it.r)} ${r3(it.r)} 0 ${large} 0 ${r3(x1)} ${r3(y1)}" ${strokeAttr(it.s)}/>`);
        break;
      }
      case 'poly': {
        const pts: string[] = [];
        for (let i = 0; i < it.pts.length; i += 2) pts.push(`${r3(it.pts[i]!)},${r3(it.pts[i + 1]!)}`);
        const tag = it.closed || it.fill ? 'polygon' : 'polyline';
        const fill = it.fill ? ` fill="${it.fill === 'white' ? '#fff' : '#000'}" stroke="none"` : '';
        out.push(`<${tag} points="${pts.join(' ')}" ${it.fill ? '' : strokeAttr(it.s)}${fill}/>`);
        break;
      }
      case 'hatch': {
        const id = `cut${clip++}`;
        const d = it.loops.filter((l) => l.length >= 6).map((l) => {
          let s = `M${r3(l[0]!)} ${r3(l[1]!)}`;
          for (let i = 2; i < l.length; i += 2) s += `L${r3(l[i]!)} ${r3(l[i + 1]!)}`;
          return s + 'Z';
        }).join('');
        if (!d) break;
        let lo: P2 = [Infinity, Infinity], hi: P2 = [-Infinity, -Infinity];
        for (const l of it.loops) for (let i = 0; i < l.length; i += 2) {
          lo = [Math.min(lo[0], l[i]!), Math.min(lo[1], l[i + 1]!)];
          hi = [Math.max(hi[0], l[i]!), Math.max(hi[1], l[i + 1]!)];
        }
        out.push(`<clipPath id="${id}"><path d="${d}" clip-rule="evenodd"/></clipPath>`);
        out.push(`<g clip-path="url(#${id})" ${strokeAttr('hatch')}>`);
        for (const [x1, y1, x2, y2] of hatchLines(lo, hi, it.spacing, it.angle)) out.push(`<line x1="${r3(x1)}" y1="${r3(y1)}" x2="${r3(x2)}" y2="${r3(y2)}"/>`);
        out.push('</g>');
        break;
      }
      case 'begin':
        out.push(`<g id="${esc(it.id)}">`);
        break;
      case 'end':
        out.push('</g>');
        break;
      case 'text': {
        const size = it.h / CAP;
        const tr = it.rot ? ` transform="rotate(${-it.rot} ${r3(it.x)} ${r3(it.y)})"` : '';
        out.push(`<text x="${r3(it.x)}" y="${r3(it.y)}" font-size="${r3(size)}" text-anchor="${it.anchor}" fill="#000" stroke="none"${it.bold ? ' font-weight="bold"' : ''}${tr}>${esc(it.t)}</text>`);
        break;
      }
    }
  }
  out.push('</g>', '</svg>');
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------------------------------ DXF of a view

function viewEntities(g: ViewGeo, marks: Mark[]): DxfEntity[] {
  const ents: DxfEntity[] = [];
  for (const l of g.lines) ents.push({ type: 'line', layer: l.hidden ? 'HIDDEN' : 'VISIBLE', x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2 });
  for (const a of g.arcs) {
    const layer: DxfLayer = a.hidden ? 'HIDDEN' : 'VISIBLE';
    if (a.a1 - a.a0 >= 2 * Math.PI - 1e-6) ents.push({ type: 'circle', layer, cx: a.cx, cy: a.cy, r: a.r });
    else ents.push({ type: 'arc', layer, cx: a.cx, cy: a.cy, r: a.r, a0: (a.a0 * 180) / Math.PI, a1: (a.a1 * 180) / Math.PI });
  }
  for (const mk of marks) {
    if (mk.view !== g.spec.name) continue;
    const e = 2;
    if (mk.kind === 'cross') {
      ents.push({ type: 'line', layer: 'CENTER', x1: mk.cx - mk.r - e, y1: mk.cy, x2: mk.cx + mk.r + e, y2: mk.cy });
      ents.push({ type: 'line', layer: 'CENTER', x1: mk.cx, y1: mk.cy - mk.r - e, x2: mk.cx, y2: mk.cy + mk.r + e });
    } else if (mk.a && mk.b) ents.push({ type: 'line', layer: 'CENTER', x1: mk.a[0], y1: mk.a[1], x2: mk.b[0], y2: mk.b[1] });
  }
  return ents;
}

/** A flat profile: the loops where a plane across one axis cuts the part, as lines, arcs and circles. */
function profileEntities(m: Model, axis: number, at: number): DxfEntity[] {
  const spec: ViewSpec = axis === 2 ? viewSpec('top') : axis === 1 ? { ...viewSpec('front'), tv: [0, 1, 0] } : viewSpec('right');
  const loops = sectionLoops(m, spec, spec.tv[axis]! * at);
  const tol = m.diag * 1e-4;
  const ents: DxfEntity[] = [];
  const lines: Seg2[] = [], arcs: Arc2[] = [];
  for (const loop of loops) {
    for (const p of fitChain(loop, true, tol, m.diag)) {
      if (p.kind === 'line') lines.push({ x1: p.a[0], y1: p.a[1], x2: p.b[0], y2: p.b[1], hidden: false });
      else arcs.push({ cx: p.cx, cy: p.cy, r: p.r, a0: p.a0, a1: p.a1, hidden: false });
    }
  }
  const merged = mergeGeometry(lines, arcs, tol);
  for (const l of merged.lines) ents.push({ type: 'line', layer: 'CUT', x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2 });
  for (const a of merged.arcs) {
    if (a.a1 - a.a0 >= 2 * Math.PI - 1e-6) ents.push({ type: 'circle', layer: 'CUT', cx: a.cx, cy: a.cy, r: a.r });
    else ents.push({ type: 'arc', layer: 'CUT', cx: a.cx, cy: a.cy, r: a.r, a0: (a.a0 * 180) / Math.PI, a1: (a.a1 * 180) / Math.PI });
  }
  return ents;
}

// ------------------------------------------------------------------------------------ entry point

/** Make a dimensioned drawing of a part (all its meshes merged). */
export function makeDrawing(meshes: Mesh | Mesh[], options: DrawingOptions): DrawingResult {
  const list = Array.isArray(meshes) ? meshes : [meshes];
  const count = list.reduce((s, m) => s + m.count, 0);
  const tris = new Float64Array(count * 9);
  let at = 0;
  for (const m of list) {
    tris.set(m.tris.subarray(0, m.count * 9), at);
    at += m.count * 9;
  }
  const model = buildModel({ tris, count });
  if (!model.nt) throw new Error('the part has no triangles');
  const warnings: string[] = [];
  const third = (options.projection ?? 'third') !== 'first';
  const features = findFeatures(model);
  let wanted: ViewName[] = options.views?.length ? [...new Set(options.views)] : ['front', 'top', 'right', 'iso'];
  if (wanted.includes('section') && wanted.includes('right')) {
    wanted = wanted.filter((v) => v !== 'right');
    warnings.push('Section A-A takes the place of the right view.');
  }
  if (wanted.includes('section') && !wanted.includes('front')) {
    wanted.push('front');
  }
  // Section plane: through the main hole or boss along x, else the middle.
  let cutX: number | undefined;
  if (wanted.includes('section')) {
    const along = [...features.holes, ...features.bosses].filter((h) => h.dir === 2 || h.dir === 1).sort((a, b) => b.d - a.d);
    cutX = options.sectionAt ?? (along[0] ? along[0].c[0] : (model.lo[0] + model.hi[0]) / 2);
    cutX = Math.min(Math.max(cutX, model.lo[0] + model.diag * 1e-3), model.hi[0] - model.diag * 1e-3) + model.diag * 3e-5;
  }
  const geos = new Map<ViewName, ViewGeo>();
  for (const v of wanted) {
    const spec = viewSpec(v);
    if (v === 'section') {
      const clipped = buildModel(clipMesh(model, spec.tv, cutX!));
      const loops = sectionLoops(model, spec, cutX!);
      const g = projectView(clipped, spec, { hidden: false, cut: { loops, depth: cutX! } });
      g.cut = loops;
      geos.set(v, g);
    } else geos.set(v, projectView(model, spec, { hidden: v !== 'iso' }));
  }
  const plan = planDimensions(model, features, geos, cutX);
  warnings.push(...plan.warnings);
  // Notes.
  const tolerance = options.tolerance ?? 'ISO 2768-m';
  const notes = [
    'ALL DIMENSIONS IN MILLIMETRES. DO NOT SCALE THE DRAWING.',
    `UNTOLERANCED DIMENSIONS: ${tolerance.toUpperCase()}.${/2768/.test(tolerance) ? ' TOLERANCING PER ISO 8015.' : ''}`,
    'REMOVE BURRS AND BREAK SHARP EDGES 0.5 × 45° MAX.',
    ...(options.notes ?? []).map((n) => n.trim()).filter(Boolean),
  ];
  // Mass from the material, when the material is one we know.
  const material = options.material?.trim() || 'SEE NOTES';
  const dens = DENSITY.find(([re]) => re.test(material));
  const vol = model.volume;
  const mass = dens ? (() => {
    const g = (vol / 1000) * dens[1];
    return `MASS ${g >= 1000 ? `${fmtDim(g / 1000)} kg` : `${fmtDim(g)} g`}`;
  })() : `VOLUME ${fmtDim(vol / 1000)} cm³`;
  const date = (options.date ?? new Date()).toISOString().slice(0, 10);
  // Sheet and scale: the largest standard scale at which the views and their dimensions fit.
  const override = parseScale(options.scale);
  const sizes = options.sheet && options.sheet !== 'auto' ? [options.sheet] : ['A4', 'A3', 'A2', 'A1'];
  const info = (sheet: string, scale: string): SheetInfo => ({
    name: options.name, title: options.title ?? options.name, material, tolerance, scale, third, sheet, date,
    drawnBy: options.drawnBy ?? 'opencad', revision: options.revision ?? 'A', mass, notes,
  });
  const tryFit = (sheet: string, s: number): { lay: Layout; isoS: number; area: Box; fits: boolean } => {
    const [W, H] = SHEETS[sheet]!;
    const probe = new Paper();
    const { viewArea } = drawSheet(probe, W, H, info(sheet, scaleLabel(s)));
    const aw = viewArea.x1 - viewArea.x0, ah = viewArea.y1 - viewArea.y0;
    let last: Layout | undefined;
    for (const isoS of geos.has('iso') ? SCALES.filter((x) => x <= s && x >= s / 4.01) : [s]) {
      const lay = layout(geos, plan, s, isoS, third, cutX !== undefined);
      last = lay;
      if (lay.hi[0] - lay.lo[0] <= aw && lay.hi[1] - lay.lo[1] <= ah) return { lay, isoS, area: viewArea, fits: true };
    }
    return { lay: last!, isoS: s, area: viewArea, fits: false };
  };
  let choice: { sheet: string; s: number; fit: ReturnType<typeof tryFit> } | undefined;
  if (override) {
    for (const sheet of sizes) {
      const fit = tryFit(sheet, override);
      if (fit.fits) {
        choice = { sheet, s: override, fit };
        break;
      }
    }
    if (!choice) {
      const sheet = sizes[sizes.length - 1]!;
      choice = { sheet, s: override, fit: tryFit(sheet, override) };
      warnings.push(`At ${scaleLabel(override)} the views do not fit on ${sheet}: choose a smaller scale.`);
    }
  } else {
    const best: Record<string, { s: number; fit: ReturnType<typeof tryFit> }> = {};
    for (const sheet of sizes) {
      for (const s of SCALES) {
        const fit = tryFit(sheet, s);
        if (fit.fits) {
          best[sheet] = { s, fit };
          break;
        }
      }
    }
    const size = Math.max(...[0, 1, 2].map((k) => model.hi[k]! - model.lo[k]!));
    const order = sizes.filter((x) => best[x]);
    if (order.length) {
      let pick = order[0]!;
      // A bigger sheet when it allows a larger scale and the part would be small on the smaller one.
      for (const next of order.slice(1)) {
        if (best[next]!.s > best[pick]!.s && size * best[pick]!.s < 70) pick = next;
        else break;
      }
      choice = { sheet: pick, s: best[pick]!.s, fit: best[pick]!.fit };
    } else {
      const sheet = sizes[sizes.length - 1]!;
      const s = SCALES[SCALES.length - 1]!;
      choice = { sheet, s, fit: tryFit(sheet, s) };
      warnings.push('The part is too large for the sheets and scales available: the views overflow the frame.');
    }
  }
  const { sheet, s } = choice;
  const [W, H] = SHEETS[sheet]!;
  const paper = new Paper();
  const scale = scaleLabel(s);
  const { viewArea } = drawSheet(paper, W, H, info(sheet, scale));
  // Spread the views out over the space there is (wider gaps read better), then centre them.
  let lay = choice.fit.lay;
  const aw = viewArea.x1 - viewArea.x0, ah = viewArea.y1 - viewArea.y0;
  for (const extra of [30, 22, 15, 8]) {
    const wider = layout(geos, plan, s, choice.fit.isoS, third, cutX !== undefined, GAP_VIEWS + extra);
    if (wider.hi[0] - wider.lo[0] <= aw - 10 && wider.hi[1] - wider.lo[1] <= ah - 6) {
      lay = wider;
      break;
    }
  }
  const dx = (viewArea.x0 + viewArea.x1) / 2 - (lay.lo[0] + lay.hi[0]) / 2;
  const dy = (viewArea.y0 + viewArea.y1) / 2 - (lay.lo[1] + lay.hi[1]) / 2;
  for (const p of lay.placed) {
    p.ox += dx;
    p.oy += dy;
  }
  const isoS = choice.fit.isoS;
  const isoLabel = geos.has('iso') ? (isoS !== s ? `ISOMETRIC VIEW  SCALE ${scaleLabel(isoS)}` : 'ISOMETRIC VIEW') : undefined;
  drawViews(paper, lay, plan, features, { cutX, frontName: true, isoLabel, area: viewArea });
  const svg = toSvg(paper.items, W, H, `${options.title ?? options.name} — drawing`);
  const pdf = toPdf(paper.items, W, H, { title: `${options.title ?? options.name} drawing`, date: options.date });
  const result: DrawingResult = {
    svg, pdf, items: paper.items, sheet, scale, width: W, height: H,
    views: lay.placed.map((p) => (p.name === 'section' ? `section A-A (x = ${fmtDim(cutX!)})` : p.name)),
    dimensions: plan.dims,
    warnings: [...new Set(warnings)],
  };
  if (options.dxf) {
    const want = options.dxf.trim().toLowerCase();
    const sec = /^section:([xyz])\s*=\s*(-?\d+(?:\.\d+)?)$/.exec(want);
    if (sec) {
      const axis = 'xyz'.indexOf(sec[1]!);
      result.dxf = toDxf(profileEntities(model, axis, Number(sec[2])));
      result.dxfName = `section-${sec[1]}${sec[2]}`;
    } else if (want === 'profile') {
      // Mid-thickness of the base: the outline a laser or waterjet cuts.
      // The cut that leaves most material: through-holes at their drilled size, not counterbores.
      const z = features.levels[2]!.find((v) => v > model.lo[2] + model.diag * 1e-3) ?? model.hi[2];
      const flat = { tris: tris, count };
      let bestZ = (model.lo[2] + z) / 2, bestArea = -Infinity;
      for (const f of [0.03, 0.25, 0.5, 0.75, 0.97]) {
        const at = model.lo[2] + f * (z - model.lo[2]);
        const a = section(flat, 'z', at).area;
        if (a > bestArea + 1e-6) {
          bestArea = a;
          bestZ = at;
        }
      }
      result.dxf = toDxf(profileEntities(model, 2, bestZ));
      result.dxfName = 'profile';
    } else if (want === 'front' || want === 'top' || want === 'right' || want === 'section') {
      let g = geos.get(want as ViewName);
      if (!g) {
        if (want === 'section') {
          const x = (model.lo[0] + model.hi[0]) / 2;
          const spec = viewSpec('section');
          g = projectView(buildModel(clipMesh(model, spec.tv, x)), spec, { hidden: false, cut: { loops: sectionLoops(model, spec, x), depth: x } });
        } else g = projectView(model, viewSpec(want as ViewName), { hidden: true });
      }
      result.dxf = toDxf(viewEntities(g, plan.marks));
      result.dxfName = want;
    } else warnings.push(`Unknown DXF view "${options.dxf}": use front, top, right, section, profile or section:z=<mm>.`);
  }
  return result;
}
