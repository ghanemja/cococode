/**
 * Scans and meshes as input: the measurements a mesh-to-CAD rebuild needs.
 *
 * - Load STL, OBJ and PLY (meshes or bare point clouds).
 * - Find the planes, cylinders and spheres a mechanical part is made of, in the spirit of
 *   Schnabel, Wahl & Klein, "Efficient RANSAC for Point-Cloud Shape Detection" (2007):
 *   propose a primitive from a minimal sample of oriented points, keep the one most points agree
 *   with, refit it by least squares, remove its points and repeat.
 * - Align one shape to another with trimmed ICP (Besl & McKay 1992; Horn's closed-form
 *   rotation, 1987), starting from the principal axes when the frames differ.
 * - Measure how far a rebuilt CAD model is from the scan, both ways, with the sign of the error.
 *
 * Everything is plain TypeScript with no dependencies, sized for interactive use: surfaces are
 * sampled to a few tens of thousands of points.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Vec3 } from './kernel.ts';
import { meshFromStl, type Mesh } from './mesh.ts';

// ------------------------------------------------------------------------------- loading

export interface Cloud {
  /** xyz triples. */
  points: Float64Array;
  count: number;
}

export type Loaded = { kind: 'mesh'; mesh: Mesh } | { kind: 'cloud'; cloud: Cloud };

export function loadScan(file: string): Loaded {
  const ext = path.extname(file).toLowerCase();
  if (!['.stl', '.obj', '.ply', '.xyz', '.pts', '.txt', '.csv'].includes(ext)) throw new Error(`Cannot read ${ext || 'this'} files: use STL, OBJ, PLY or XYZ.`);
  const buf = fs.readFileSync(file);
  if (ext === '.stl') return { kind: 'mesh', mesh: meshFromStl(buf) };
  if (ext === '.obj') return fromIndexed(parseObj(buf.toString('utf8')));
  if (ext === '.ply') return fromIndexed(parsePly(buf));
  if (ext === '.xyz' || ext === '.pts' || ext === '.txt' || ext === '.csv') return fromIndexed({ vertices: parseXyz(buf.toString('utf8')), faces: [] });
  throw new Error(`Cannot read ${ext || 'this'} files: use STL, OBJ, PLY or XYZ.`);
}

interface Indexed {
  vertices: number[];
  faces: number[];
}

function fromIndexed({ vertices, faces }: Indexed): Loaded {
  const n = vertices.length / 3;
  if (n === 0) throw new Error('The file has no vertices.');
  if (faces.length === 0) return { kind: 'cloud', cloud: { points: Float64Array.from(vertices), count: n } };
  const count = faces.length / 3;
  const tris = new Float64Array(count * 9);
  for (let i = 0; i < faces.length; i++) {
    const v = faces[i]!;
    if (v < 0 || v >= n) throw new Error(`A face refers to vertex ${v + 1}, but there are ${n}.`);
    tris[i * 3] = vertices[v * 3]!;
    tris[i * 3 + 1] = vertices[v * 3 + 1]!;
    tris[i * 3 + 2] = vertices[v * 3 + 2]!;
  }
  return { kind: 'mesh', mesh: { tris, count } };
}

export function parseObj(text: string): Indexed {
  const vertices: number[] = [];
  const faces: number[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const [, x, y, z] = line.split(/\s+/);
      vertices.push(Number(x), Number(y), Number(z));
    } else if (line.startsWith('f ')) {
      const n = vertices.length / 3;
      const idx = line
        .split(/\s+/)
        .slice(1)
        .map((tok) => {
          const i = parseInt(tok.split('/')[0]!, 10);
          return i < 0 ? n + i : i - 1;
        });
      for (let k = 1; k + 1 < idx.length; k++) faces.push(idx[0]!, idx[k]!, idx[k + 1]!);
    }
  }
  return { vertices, faces };
}

const PLY_TYPES: Record<string, [number, (b: Buffer, o: number, le: boolean) => number]> = {
  char: [1, (b, o) => b.readInt8(o)],
  int8: [1, (b, o) => b.readInt8(o)],
  uchar: [1, (b, o) => b.readUInt8(o)],
  uint8: [1, (b, o) => b.readUInt8(o)],
  short: [2, (b, o, le) => (le ? b.readInt16LE(o) : b.readInt16BE(o))],
  int16: [2, (b, o, le) => (le ? b.readInt16LE(o) : b.readInt16BE(o))],
  ushort: [2, (b, o, le) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o))],
  uint16: [2, (b, o, le) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o))],
  int: [4, (b, o, le) => (le ? b.readInt32LE(o) : b.readInt32BE(o))],
  int32: [4, (b, o, le) => (le ? b.readInt32LE(o) : b.readInt32BE(o))],
  uint: [4, (b, o, le) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o))],
  uint32: [4, (b, o, le) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o))],
  float: [4, (b, o, le) => (le ? b.readFloatLE(o) : b.readFloatBE(o))],
  float32: [4, (b, o, le) => (le ? b.readFloatLE(o) : b.readFloatBE(o))],
  double: [8, (b, o, le) => (le ? b.readDoubleLE(o) : b.readDoubleBE(o))],
  float64: [8, (b, o, le) => (le ? b.readDoubleLE(o) : b.readDoubleBE(o))],
};

interface PlyProp {
  name: string;
  type: string;
  /** For list properties: the type of the count. */
  countType?: string;
}

export function parsePly(buf: Buffer): Indexed {
  const end = buf.indexOf('end_header');
  if (buf.toString('latin1', 0, 3) !== 'ply' || end < 0) throw new Error('not a PLY file');
  const nl = buf.indexOf('\n', end);
  const header = buf.toString('latin1', 0, end).split(/\r?\n/);
  let format = 'ascii';
  const elements: { name: string; count: number; props: PlyProp[] }[] = [];
  for (const line of header) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'format') format = t[1]!;
    else if (t[0] === 'element') elements.push({ name: t[1]!, count: Number(t[2]), props: [] });
    else if (t[0] === 'property' && elements.length) {
      const props = elements[elements.length - 1]!.props;
      if (t[1] === 'list') props.push({ name: t[4]!, type: t[3]!, countType: t[2]! });
      else props.push({ name: t[2]!, type: t[1]! });
    }
  }
  const vertices: number[] = [];
  const faces: number[] = [];
  const take = (el: { name: string; props: PlyProp[] }, values: Map<string, number | number[]>) => {
    if (el.name === 'vertex') vertices.push(Number(values.get('x')), Number(values.get('y')), Number(values.get('z')));
    else if (el.name === 'face') {
      const idx = (values.get('vertex_indices') ?? values.get('vertex_index')) as number[] | undefined;
      if (idx) for (let k = 1; k + 1 < idx.length; k++) faces.push(idx[0]!, idx[k]!, idx[k + 1]!);
    }
  };
  if (format === 'ascii') {
    const tokens = buf.toString('latin1', nl + 1).split(/\s+/).filter(Boolean);
    let at = 0;
    for (const el of elements) {
      for (let i = 0; i < el.count; i++) {
        const values = new Map<string, number | number[]>();
        for (const p of el.props) {
          if (p.countType) {
            const n = Number(tokens[at++]);
            values.set(p.name, tokens.slice(at, at + n).map(Number));
            at += n;
          } else values.set(p.name, Number(tokens[at++]));
        }
        take(el, values);
      }
    }
    return { vertices, faces };
  }
  const le = format === 'binary_little_endian';
  if (!le && format !== 'binary_big_endian') throw new Error(`Unknown PLY format "${format}".`);
  let o = nl + 1;
  const read = (type: string) => {
    const t = PLY_TYPES[type];
    if (!t) throw new Error(`Unknown PLY property type "${type}".`);
    const v = t[1](buf, o, le);
    o += t[0];
    return v;
  };
  for (const el of elements) {
    for (let i = 0; i < el.count; i++) {
      const values = new Map<string, number | number[]>();
      for (const p of el.props) {
        if (p.countType) {
          const n = read(p.countType);
          const list: number[] = [];
          for (let k = 0; k < n; k++) list.push(read(p.type));
          values.set(p.name, list);
        } else values.set(p.name, read(p.type));
      }
      take(el, values);
    }
  }
  return { vertices, faces };
}

function parseXyz(text: string): number[] {
  const out: number[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim().split(/[\s,;]+/).map(Number);
    if (t.length >= 3 && t.slice(0, 3).every(Number.isFinite)) out.push(t[0]!, t[1]!, t[2]!);
  }
  return out;
}

// ------------------------------------------------------------------------- vector helpers

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => {
  const n = norm(a);
  return n > 0 ? scale(a, 1 / n) : [0, 0, 0];
};

/** Eigen-decomposition of a symmetric matrix (Jacobi rotations). Eigenvalues ascending, vectors as columns. */
export function symmetricEigen(m: number[][]): { values: number[]; vectors: number[][] } {
  const n = m.length;
  const a = m.map((r) => [...r]);
  const v: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += a[i]![j]! ** 2;
    if (off < 1e-22) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(a[p]![q]!) < 1e-300) continue;
        const theta = (a[q]![q]! - a[p]![p]!) / (2 * a[p]![q]!);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k]![p]!, akq = a[k]![q]!;
          a[k]![p] = c * akp - s * akq;
          a[k]![q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p]![k]!, aqk = a[q]![k]!;
          a[p]![k] = c * apk - s * aqk;
          a[q]![k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k]![p]!, vkq = v[k]![q]!;
          v[k]![p] = c * vkp - s * vkq;
          v[k]![q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[i]![i]! - a[j]![j]!);
  return { values: order.map((i) => a[i]![i]!), vectors: v.map((row) => order.map((i) => row[i]!)) };
}

/** Principal axes of a point set: centroid, and axes from the largest spread to the smallest. */
export function principalAxes(points: Float64Array, count: number): { centre: Vec3; axes: [Vec3, Vec3, Vec3]; spread: Vec3 } {
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < count; i++) {
    cx += points[i * 3]!;
    cy += points[i * 3 + 1]!;
    cz += points[i * 3 + 2]!;
  }
  const c: Vec3 = [cx / count, cy / count, cz / count];
  const m = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < count; i++) {
    const d = [points[i * 3]! - c[0], points[i * 3 + 1]! - c[1], points[i * 3 + 2]! - c[2]];
    for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) m[r]![k]! += d[r]! * d[k]!;
  }
  const { values, vectors } = symmetricEigen(m);
  const col = (j: number): Vec3 => [vectors[0]![j]!, vectors[1]![j]!, vectors[2]![j]!];
  let axes: [Vec3, Vec3, Vec3] = [col(2), col(1), col(0)];
  // Right-handed.
  if (dot(cross(axes[0], axes[1]), axes[2]) < 0) axes = [axes[0], axes[1], scale(axes[2], -1)];
  return { centre: c, axes, spread: [values[2]!, values[1]!, values[0]!].map((v) => Math.sqrt(Math.max(v, 0) / count)) as Vec3 };
}

// --------------------------------------------------------------------------- sampling

export interface Samples {
  points: Float64Array;
  normals: Float64Array;
  count: number;
  /** Surface area each sample stands for (mesh input), for area estimates. */
  areaEach: number;
}

/** Deterministic pseudo-random numbers, so a report is the same every time. */
export function rng(seed = 1): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** Area-weighted random points on a mesh, with the face normal of each. */
export function sampleMesh(mesh: Mesh, n: number, seed = 1): Samples {
  const t = mesh.tris;
  const cum = new Float64Array(mesh.count);
  const nrm = new Float64Array(mesh.count * 3);
  let total = 0;
  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const u: Vec3 = [t[o + 3]! - t[o]!, t[o + 4]! - t[o + 1]!, t[o + 5]! - t[o + 2]!];
    const v: Vec3 = [t[o + 6]! - t[o]!, t[o + 7]! - t[o + 1]!, t[o + 8]! - t[o + 2]!];
    const c = cross(u, v);
    const a = norm(c) / 2;
    total += a;
    cum[i] = total;
    const un = unit(c);
    nrm.set(un, i * 3);
  }
  const rand = rng(seed);
  const points = new Float64Array(n * 3);
  const normals = new Float64Array(n * 3);
  for (let s = 0; s < n; s++) {
    const r = rand() * total;
    let lo = 0, hi = mesh.count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid]! < r) lo = mid + 1;
      else hi = mid;
    }
    let a = rand(), b = rand();
    if (a + b > 1) {
      a = 1 - a;
      b = 1 - b;
    }
    const o = lo * 9;
    for (let k = 0; k < 3; k++) points[s * 3 + k] = t[o + k]! + a * (t[o + 3 + k]! - t[o + k]!) + b * (t[o + 6 + k]! - t[o + k]!);
    normals[s * 3] = nrm[lo * 3]!;
    normals[s * 3 + 1] = nrm[lo * 3 + 1]!;
    normals[s * 3 + 2] = nrm[lo * 3 + 2]!;
  }
  return { points, normals, count: n, areaEach: total / Math.max(n, 1) };
}

/** A subset of a point cloud, with normals estimated from each point's neighbours (local PCA). */
export function sampleCloud(cloud: Cloud, n: number, seed = 1): Samples {
  const rand = rng(seed);
  const count = Math.min(n, cloud.count);
  const pick = new Int32Array(count);
  if (count === cloud.count) for (let i = 0; i < count; i++) pick[i] = i;
  else for (let i = 0; i < count; i++) pick[i] = Math.floor(rand() * cloud.count);
  const points = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) points[i * 3 + k] = cloud.points[pick[i]! * 3 + k]!;
  const grid = new PointGrid(cloud.points, cloud.count);
  const normals = new Float64Array(count * 3);
  const { centre } = principalAxes(cloud.points, cloud.count);
  for (let i = 0; i < count; i++) {
    const p: Vec3 = [points[i * 3]!, points[i * 3 + 1]!, points[i * 3 + 2]!];
    const near = grid.knn(p, 16);
    const local = new Float64Array(near.length * 3);
    near.forEach((j, k) => local.set(cloud.points.subarray(j * 3, j * 3 + 3), k * 3));
    let nv = near.length >= 3 ? principalAxes(local, near.length).axes[2] : ([0, 0, 1] as Vec3);
    // Without a scanner position, point normals away from the middle of the part.
    if (dot(nv, sub(p, centre)) < 0) nv = scale(nv, -1);
    normals.set(nv, i * 3);
  }
  return { points, normals, count, areaEach: 0 };
}

export function samplesOf(input: Loaded, n: number, seed = 1): Samples {
  return input.kind === 'mesh' ? sampleMesh(input.mesh, n, seed) : sampleCloud(input.cloud, n, seed);
}

// ------------------------------------------------------------------------ spatial grids

/** Uniform grid over points, for nearest-neighbour queries. */
export class PointGrid {
  points: Float64Array;
  count: number;
  cell: number;
  lo: Vec3;
  cells = new Map<string, number[]>();

  constructor(points: Float64Array, count: number) {
    this.points = points;
    this.count = count;
    const lo: Vec3 = [Infinity, Infinity, Infinity];
    const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k]!, points[i * 3 + k]!);
        hi[k] = Math.max(hi[k]!, points[i * 3 + k]!);
      }
    }
    this.lo = lo;
    const size = sub(hi, lo);
    const vol = Math.max(size[0], 1e-9) * Math.max(size[1], 1e-9) * Math.max(size[2], 1e-9);
    // About four points per occupied cell for surface-like data.
    this.cell = Math.max(Math.cbrt(vol / Math.max(count / 4, 1)), Math.max(...size) / 2000, 1e-6);
    for (let i = 0; i < count; i++) {
      const key = this.key(points[i * 3]!, points[i * 3 + 1]!, points[i * 3 + 2]!);
      const list = this.cells.get(key);
      if (list) list.push(i);
      else this.cells.set(key, [i]);
    }
  }

  private idx(v: number, k: number): number {
    return Math.floor((v - this.lo[k]!) / this.cell);
  }

  private key(x: number, y: number, z: number): string {
    return `${this.idx(x, 0)},${this.idx(y, 1)},${this.idx(z, 2)}`;
  }

  /** The k nearest points (indices). */
  knn(p: Vec3, k: number): number[] {
    const c = [this.idx(p[0], 0), this.idx(p[1], 1), this.idx(p[2], 2)];
    const found: [number, number][] = [];
    for (let r = 0; r < 64; r++) {
      for (let i = -r; i <= r; i++)
        for (let j = -r; j <= r; j++)
          for (let l = -r; l <= r; l++) {
            if (Math.max(Math.abs(i), Math.abs(j), Math.abs(l)) !== r) continue;
            for (const q of this.cells.get(`${c[0]! + i},${c[1]! + j},${c[2]! + l}`) ?? []) {
              const dx = this.points[q * 3]! - p[0], dy = this.points[q * 3 + 1]! - p[1], dz = this.points[q * 3 + 2]! - p[2];
              found.push([dx * dx + dy * dy + dz * dz, q]);
            }
          }
      if (found.length >= k) {
        found.sort((a, b) => a[0] - b[0]);
        // Everything within r cells is in; a closer point could still sit one ring further out.
        if (Math.sqrt(found[k - 1]![0]) <= r * this.cell) return found.slice(0, k).map((f) => f[1]);
      }
      if (found.length >= this.count) break;
    }
    found.sort((a, b) => a[0] - b[0]);
    return found.slice(0, k).map((f) => f[1]);
  }
}

/** The closest point on triangle abc to p (Ericson, Real-Time Collision Detection, 5.1.5). */
export function closestOnTriangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b);
  const d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a, scale(ab, d1 / (d1 - d3)));
  const cp = sub(p, c);
  const d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a, scale(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return add(b, scale(sub(c, b), (d4 - d3) / (d4 - d3 + (d5 - d6))));
  const denom = 1 / (va + vb + vc);
  return add(a, add(scale(ab, vb * denom), scale(ac, vc * denom)));
}

export interface Nearest {
  distance: number;
  point: Vec3;
  /** Outward normal of the surface there (unit). */
  normal: Vec3;
}

/** Something a point's distance can be measured to. */
export interface Surface {
  nearest(p: Vec3): Nearest;
}

/** Triangles bucketed in a uniform grid, for closest-point queries. */
export class TriangleGrid implements Surface {
  mesh: Mesh;
  cell: number;
  lo: Vec3;
  hi: Vec3;
  cells = new Map<string, number[]>();
  normals: Float64Array;

  constructor(mesh: Mesh) {
    this.mesh = mesh;
    const t = mesh.tris;
    const lo: Vec3 = [Infinity, Infinity, Infinity];
    const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < t.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k]!, t[i + k]!);
        hi[k] = Math.max(hi[k]!, t[i + k]!);
      }
    }
    this.lo = lo;
    this.hi = hi;
    const size = sub(hi, lo);
    const area = 2 * (size[0] * size[1] + size[1] * size[2] + size[0] * size[2]);
    this.cell = Math.max(Math.sqrt(area / Math.max(mesh.count, 1)) * 2, Math.max(...size) / 400, 1e-6);
    this.normals = new Float64Array(mesh.count * 3);
    for (let i = 0; i < mesh.count; i++) {
      const o = i * 9;
      const n = unit(cross([t[o + 3]! - t[o]!, t[o + 4]! - t[o + 1]!, t[o + 5]! - t[o + 2]!], [t[o + 6]! - t[o]!, t[o + 7]! - t[o + 1]!, t[o + 8]! - t[o + 2]!]));
      this.normals.set(n, i * 3);
      const a = [0, 1, 2].map((k) => Math.floor((Math.min(t[o + k]!, t[o + 3 + k]!, t[o + 6 + k]!) - lo[k]!) / this.cell));
      const b = [0, 1, 2].map((k) => Math.floor((Math.max(t[o + k]!, t[o + 3 + k]!, t[o + 6 + k]!) - lo[k]!) / this.cell));
      for (let x = a[0]!; x <= b[0]!; x++)
        for (let y = a[1]!; y <= b[1]!; y++)
          for (let z = a[2]!; z <= b[2]!; z++) {
            const key = `${x},${y},${z}`;
            const list = this.cells.get(key);
            if (list) list.push(i);
            else this.cells.set(key, [i]);
          }
    }
  }

  nearest(p: Vec3): Nearest {
    const t = this.mesh.tris;
    // Start from the grid cell nearest the point (it may lie outside the grid).
    const c = [0, 1, 2].map((k) => {
      const max = Math.floor((this.hi[k]! - this.lo[k]!) / this.cell);
      return Math.min(Math.max(Math.floor((p[k]! - this.lo[k]!) / this.cell), 0), max);
    });
    const outside = norm(sub(p, [0, 1, 2].map((k) => Math.min(Math.max(p[k]!, this.lo[k]!), this.hi[k]!)) as Vec3));
    let best = Infinity, bestPt: Vec3 = p, bestTri = -1;
    const seen = new Set<number>();
    const maxR = Math.ceil(Math.max(...sub(this.hi, this.lo)) / this.cell) + 2;
    for (let r = 0; r <= maxR; r++) {
      for (let i = -r; i <= r; i++)
        for (let j = -r; j <= r; j++)
          for (let l = -r; l <= r; l++) {
            if (Math.max(Math.abs(i), Math.abs(j), Math.abs(l)) !== r) continue;
            for (const tri of this.cells.get(`${c[0]! + i},${c[1]! + j},${c[2]! + l}`) ?? []) {
              if (seen.has(tri)) continue;
              seen.add(tri);
              const o = tri * 9;
              const q = closestOnTriangle(p, [t[o]!, t[o + 1]!, t[o + 2]!], [t[o + 3]!, t[o + 4]!, t[o + 5]!], [t[o + 6]!, t[o + 7]!, t[o + 8]!]);
              const d = norm(sub(p, q));
              if (d < best) {
                best = d;
                bestPt = q;
                bestTri = tri;
              }
            }
          }
      // Cells within r rings cover everything closer than (r * cell) beyond the point's own distance to the grid.
      if (bestTri >= 0 && best <= r * this.cell + outside) break;
    }
    const normal: Vec3 = bestTri >= 0 ? [this.normals[bestTri * 3]!, this.normals[bestTri * 3 + 1]!, this.normals[bestTri * 3 + 2]!] : [0, 0, 1];
    return { distance: best, point: bestPt, normal };
  }
}

/** A point cloud as a surface: distance to the nearest point, normal from the samples. */
export class CloudSurface implements Surface {
  grid: PointGrid;
  normals: Float64Array;

  constructor(samples: Samples) {
    this.grid = new PointGrid(samples.points, samples.count);
    this.normals = samples.normals;
  }

  nearest(p: Vec3): Nearest {
    const [i] = this.grid.knn(p, 1);
    const pts = this.grid.points;
    const q: Vec3 = [pts[i! * 3]!, pts[i! * 3 + 1]!, pts[i! * 3 + 2]!];
    return { distance: norm(sub(p, q)), point: q, normal: [this.normals[i! * 3]!, this.normals[i! * 3 + 1]!, this.normals[i! * 3 + 2]!] };
  }
}

export function surfaceOf(input: Loaded, samples?: Samples): Surface {
  return input.kind === 'mesh' ? new TriangleGrid(input.mesh) : new CloudSurface(samples ?? sampleCloud(input.cloud, 40000));
}

// ------------------------------------------------------------------------ rigid motion

/** A rigid motion: p -> R p + t. R is row-major 3x3. */
export interface Rigid {
  r: number[];
  t: Vec3;
}

export const IDENTITY: Rigid = { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };

export function applyRigid(m: Rigid, p: Vec3): Vec3 {
  const r = m.r;
  return [r[0]! * p[0] + r[1]! * p[1] + r[2]! * p[2] + m.t[0], r[3]! * p[0] + r[4]! * p[1] + r[5]! * p[2] + m.t[1], r[6]! * p[0] + r[7]! * p[1] + r[8]! * p[2] + m.t[2]];
}

function rotate(m: Rigid, v: Vec3): Vec3 {
  const r = m.r;
  return [r[0]! * v[0] + r[1]! * v[1] + r[2]! * v[2], r[3]! * v[0] + r[4]! * v[1] + r[5]! * v[2], r[6]! * v[0] + r[7]! * v[1] + r[8]! * v[2]];
}

export function compose(a: Rigid, b: Rigid): Rigid {
  // a after b.
  const r: number[] = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r.push(a.r[i * 3]! * b.r[j]! + a.r[i * 3 + 1]! * b.r[3 + j]! + a.r[i * 3 + 2]! * b.r[6 + j]!);
  return { r, t: add(rotate(a, b.t), a.t) };
}

/** The inverse of a rigid motion. */
export function invert(m: Rigid): Rigid {
  const r = m.r;
  const rt = [r[0]!, r[3]!, r[6]!, r[1]!, r[4]!, r[7]!, r[2]!, r[5]!, r[8]!];
  const t = m.t;
  return { r: rt, t: [-(rt[0]! * t[0] + rt[1]! * t[1] + rt[2]! * t[2]), -(rt[3]! * t[0] + rt[4]! * t[1] + rt[5]! * t[2]), -(rt[6]! * t[0] + rt[7]! * t[1] + rt[8]! * t[2])] };
}

/**
 * The rigid motion that best maps points `from` onto `to` in the least-squares sense,
 * by Horn's closed-form unit-quaternion method.
 */
export function bestRigid(from: Vec3[], to: Vec3[]): Rigid {
  const n = from.length;
  const cf: Vec3 = [0, 0, 0], ct: Vec3 = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      cf[k]! += from[i]![k]! / n;
      ct[k]! += to[i]![k]! / n;
    }
  }
  const s = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const a = sub(from[i]!, cf), b = sub(to[i]!, ct);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) s[r * 3 + c]! += a[r]! * b[c]!;
  }
  const [sxx, sxy, sxz, syx, syy, syz, szx, szy, szz] = s as [number, number, number, number, number, number, number, number, number];
  const nm = [
    [sxx + syy + szz, syz - szy, szx - sxz, sxy - syx],
    [syz - szy, sxx - syy - szz, sxy + syx, szx + sxz],
    [szx - sxz, sxy + syx, -sxx + syy - szz, syz + szy],
    [sxy - syx, szx + sxz, syz + szy, -sxx - syy + szz],
  ];
  const { vectors } = symmetricEigen(nm);
  const [w, x, y, z] = [vectors[0]![3]!, vectors[1]![3]!, vectors[2]![3]!, vectors[3]![3]!];
  const r = [
    w * w + x * x - y * y - z * z, 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), w * w - x * x + y * y - z * z, 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), w * w - x * x - y * y + z * z,
  ];
  const m: Rigid = { r, t: [0, 0, 0] };
  return { r, t: sub(ct, rotate(m, cf)) };
}

export interface IcpResult {
  motion: Rigid;
  /** RMS distance of the kept (best 90%) pairs after alignment. */
  rms: number;
  /** RMS distance of all pairs: the measure for choosing between starting poses. */
  fullRms: number;
  iterations: number;
}

/**
 * Trimmed ICP: move `points` onto `target`. The worst 10% of pairs are dropped each round so a
 * partial scan or a missing feature does not drag the fit.
 */
export function icp(points: Vec3[], target: Surface, start: Rigid = IDENTITY, iterations = 40): IcpResult {
  let motion = start;
  let rms = Infinity;
  let fullRms = Infinity;
  let it = 0;
  for (; it < iterations; it++) {
    const moved = points.map((p) => applyRigid(motion, p));
    const pairs = moved.map((p) => ({ p, q: target.nearest(p) }));
    pairs.sort((a, b) => a.q.distance - b.q.distance);
    fullRms = Math.sqrt(pairs.reduce((s, k) => s + k.q.distance ** 2, 0) / pairs.length);
    const kept = pairs.slice(0, Math.max(3, Math.floor(pairs.length * 0.9)));
    const next = Math.sqrt(kept.reduce((s, k) => s + k.q.distance ** 2, 0) / kept.length);
    const step = bestRigid(
      kept.map((k) => k.p),
      kept.map((k) => k.q.point),
    );
    motion = compose(step, motion);
    if (Math.abs(rms - next) < 1e-7 * Math.max(1, next)) {
      rms = next;
      break;
    }
    rms = next;
  }
  // The error of the final motion over every point (the loop measured the motion before the last step).
  const final = points.map((p) => target.nearest(applyRigid(motion, p)).distance);
  fullRms = Math.sqrt(final.reduce((s, d) => s + d * d, 0) / final.length);
  return { motion, rms, fullRms, iterations: it + 1 };
}

/**
 * Coarse alignments of `from` onto `to` from their principal axes: the four right-handed ways
 * of matching the axes up to sign, plus the identity.
 */
export function pcaStarts(from: Samples, to: Samples): Rigid[] {
  const a = principalAxes(from.points, from.count);
  const b = principalAxes(to.points, to.count);
  const starts: Rigid[] = [IDENTITY];
  for (const [s0, s1] of [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ] as const) {
    const s2 = s0 * s1;
    const src = [a.axes[0], a.axes[1], a.axes[2]];
    const dst = [scale(b.axes[0], s0), scale(b.axes[1], s1), scale(b.axes[2], s2)];
    // R maps src axes to dst axes: R = sum dst_i src_i^T.
    const r = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 3; i++) for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) r[row * 3 + col]! += dst[i]![row]! * src[i]![col]!;
    const m: Rigid = { r, t: [0, 0, 0] };
    starts.push({ r, t: sub(b.centre, rotate(m, a.centre)) });
  }
  return starts;
}

/**
 * Move sampled points `from` onto `target` (whose own samples are `targetSamples`) the way
 * MeshAnalyze compare does: trimmed ICP from where they are, then from the principal-axis poses
 * when that is not already within `tolerance / 2`, then refined from the best. `fromIdentity` is
 * the RMS error before moving anything.
 */
export function alignSamples(from: Samples, target: Surface, targetSamples: Samples, tolerance: number, probes = 1500): IcpResult & { fromIdentity: number } {
  const probe: Vec3[] = [];
  const step = Math.max(1, Math.floor(from.count / probes));
  for (let i = 0; i < from.count; i += step) probe.push([from.points[i * 3]!, from.points[i * 3 + 1]!, from.points[i * 3 + 2]!]);
  // Compare starting poses by the error over every point: the trimmed error can look perfect
  // for a flipped pose when the feature that tells them apart is in the trimmed tenth.
  let best = icp(probe, target, IDENTITY, 30);
  const fromIdentity = best.fullRms;
  for (const start of pcaStarts(from, targetSamples).slice(1)) {
    if (best.fullRms < tolerance / 2) break;
    const r = icp(probe, target, start, 30);
    if (r.fullRms < best.fullRms * 0.98) best = r;
  }
  return { ...icp(probe, target, best.motion, 60), fromIdentity };
}

// ----------------------------------------------------------------------- deviation

export interface Deviation {
  samples: number;
  mean: number;
  rms: number;
  p95: number;
  max: number;
  /** Share of samples within the tolerance. */
  within: number;
  tolerance: number;
  /** Where the error is largest, grouped by position. */
  worst: { at: Vec3; deviation: number; peak: number; size: Vec3; side: 'missing' | 'extra'; share: number }[];
}

/**
 * How far points of A lie from surface B. Signed: a point of A outside B means B is missing
 * material there; inside means B has material A does not.
 */
export function deviation(a: Samples, b: Surface, tolerance: number, move: Rigid = IDENTITY): Deviation {
  const d = new Float64Array(a.count);
  const signed = new Float64Array(a.count);
  const at: Vec3[] = [];
  for (let i = 0; i < a.count; i++) {
    const p = applyRigid(move, [a.points[i * 3]!, a.points[i * 3 + 1]!, a.points[i * 3 + 2]!]);
    const q = b.nearest(p);
    d[i] = q.distance;
    signed[i] = dot(sub(p, q.point), q.normal) >= 0 ? q.distance : -q.distance;
    at.push(p);
  }
  const sorted = Float64Array.from(d).sort();
  const n = a.count;
  const mean = d.reduce((s, x) => s + x, 0) / n;
  const rms = Math.sqrt(d.reduce((s, x) => s + x * x, 0) / n);
  const within = d.reduce((s, x) => s + (x <= tolerance ? 1 : 0), 0) / n;
  // Group the out-of-tolerance samples into regions with a coarse grid, largest first.
  const out = [...d.keys()].filter((i) => d[i]! > tolerance);
  let diag = 0;
  {
    const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of at) for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, p[k]!);
      hi[k] = Math.max(hi[k]!, p[k]!);
    }
    diag = norm(sub(hi, lo));
  }
  // Connected regions of out-of-tolerance points with the same sign: points are bucketed in
  // small cells and touching cells joined, so a ring around a boss is one region, not five.
  const cell = Math.max(diag / 40, 1e-6);
  const cells = new Map<string, number[]>();
  const cellKey = (p: Vec3, sign: string, dx = 0, dy = 0, dz = 0) =>
    `${Math.floor(p[0] / cell) + dx},${Math.floor(p[1] / cell) + dy},${Math.floor(p[2] / cell) + dz},${sign}`;
  for (const i of out) {
    const key = cellKey(at[i]!, signed[i]! > 0 ? '+' : '-');
    const g = cells.get(key);
    if (g) g.push(i);
    else cells.set(key, [i]);
  }
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  for (const k of cells.keys()) parent.set(k, k);
  for (const [k, members] of cells) {
    const p = at[members[0]!]!, sign = k.endsWith('+') ? '+' : '-';
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const nk = cellKey(p, sign, dx, dy, dz);
      if (nk !== k && cells.has(nk)) parent.set(find(nk), find(k));
    }
  }
  const groups = new Map<string, number[]>();
  for (const [k, members] of cells) {
    const r = find(k);
    const g = groups.get(r);
    if (g) g.push(...members);
    else groups.set(r, [...members]);
  }
  // Rank by how much the region matters: its area times how far off it is.
  const worst = [...groups.values()]
    .map((g) => ({ g, weight: g.reduce((s, i) => s + d[i]!, 0) }))
    .sort((x, y) => y.weight - x.weight)
    .slice(0, 5)
    .map(({ g }) => {
      const c: Vec3 = [0, 0, 0];
      const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
      let peak = 0;
      for (const i of g) {
        for (let k = 0; k < 3; k++) {
          c[k]! += at[i]![k]! / g.length;
          lo[k] = Math.min(lo[k]!, at[i]![k]!);
          hi[k] = Math.max(hi[k]!, at[i]![k]!);
        }
        peak = Math.max(peak, d[i]!);
      }
      const dev = g.reduce((s, i) => s + d[i]!, 0) / g.length;
      return { at: c, deviation: dev, peak, size: sub(hi, lo), side: signed[g[0]!]! > 0 ? ('missing' as const) : ('extra' as const), share: g.length / n };
    });
  return { samples: n, mean, rms, p95: sorted[Math.min(n - 1, Math.floor(n * 0.95))]!, max: sorted[n - 1]!, within, tolerance, worst };
}

// ---------------------------------------------------------------------- primitive fitting

export type Primitive =
  | { type: 'plane'; normal: Vec3; offset: number; centre: Vec3; points: number; area?: number; extent: [number, number] }
  | { type: 'cylinder'; axis: Vec3; point: Vec3; radius: number; points: number; area?: number; length: number; hole: boolean; rmsError: number }
  | { type: 'sphere'; centre: Vec3; radius: number; points: number; area?: number; hole: boolean; rmsError: number };

export interface FitOptions {
  /** Distance a point may be from a primitive and still belong to it. Default 0.5% of the size. */
  tolerance?: number;
  /** Largest angle (degrees) between a point's normal and the primitive's. Default 15. */
  angle?: number;
  /** Smallest share of the points a primitive must explain. Default 0.5%. */
  minShare?: number;
  maxShapes?: number;
  seed?: number;
}

function fitPlane(pts: Vec3[]): { normal: Vec3; offset: number; centre: Vec3 } {
  const flat = new Float64Array(pts.length * 3);
  pts.forEach((p, i) => flat.set(p, i * 3));
  const { centre, axes } = principalAxes(flat, pts.length);
  return { normal: axes[2], offset: dot(axes[2], centre), centre };
}

/** Least-squares circle through 2D points (Kåsa fit). */
function fitCircle(pts: [number, number][]): { cx: number; cy: number; r: number } {
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  const n = pts.length;
  for (const [x, y] of pts) {
    const z = x * x + y * y;
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
    sxz += x * z;
    syz += y * z;
    sz += z;
  }
  // Solve [sxx sxy sx; sxy syy sy; sx sy n] [a b c] = [sxz syz sz]; centre (a/2, b/2).
  const m = [
    [sxx, sxy, sx, sxz],
    [sxy, syy, sy, syz],
    [sx, sy, n, sz],
  ];
  for (let i = 0; i < 3; i++) {
    let piv = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(m[r]![i]!) > Math.abs(m[piv]![i]!)) piv = r;
    [m[i], m[piv]] = [m[piv]!, m[i]!];
    const d = m[i]![i]! || 1e-300;
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const f = m[r]![i]! / d;
      for (let c = i; c < 4; c++) m[r]![c]! -= f * m[i]![c]!;
    }
  }
  const a = m[0]![3]! / (m[0]![0]! || 1e-300), b = m[1]![3]! / (m[1]![1]! || 1e-300), c = m[2]![3]! / (m[2]![2]! || 1e-300);
  const cx = a / 2, cy = b / 2;
  return { cx, cy, r: Math.sqrt(Math.max(c + cx * cx + cy * cy, 0)) };
}

function basis(axis: Vec3): [Vec3, Vec3] {
  const helper: Vec3 = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = unit(cross(axis, helper));
  return [u, cross(axis, u)];
}

function refineCylinder(pts: Vec3[], nrm: Vec3[]): { axis: Vec3; point: Vec3; radius: number } {
  // The axis is the direction the normals do not vary along: the smallest principal direction of the normals.
  const m = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (const n of nrm) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) m[r]![c]! += n[r]! * n[c]!;
  const { vectors } = symmetricEigen(m);
  const axis = unit([vectors[0]![0]!, vectors[1]![0]!, vectors[2]![0]!]);
  const [u, v] = basis(axis);
  const circ = fitCircle(pts.map((p) => [dot(p, u), dot(p, v)]));
  const mean = scale(pts.reduce((s, p) => add(s, p), [0, 0, 0] as Vec3), 1 / pts.length);
  const point = add(add(scale(u, circ.cx), scale(v, circ.cy)), scale(axis, dot(mean, axis)));
  return { axis, point, radius: circ.r };
}

function fitSphere(pts: Vec3[]): { centre: Vec3; radius: number } {
  // Linear least squares: x^2+y^2+z^2 = 2ax + 2by + 2cz + d.
  const ata = Array.from({ length: 4 }, () => [0, 0, 0, 0, 0]);
  for (const p of pts) {
    const row = [2 * p[0], 2 * p[1], 2 * p[2], 1];
    const rhs = dot(p, p);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) ata[i]![j]! += row[i]! * row[j]!;
      ata[i]![4]! += row[i]! * rhs;
    }
  }
  for (let i = 0; i < 4; i++) {
    let piv = i;
    for (let r = i + 1; r < 4; r++) if (Math.abs(ata[r]![i]!) > Math.abs(ata[piv]![i]!)) piv = r;
    [ata[i], ata[piv]] = [ata[piv]!, ata[i]!];
    const d = ata[i]![i]! || 1e-300;
    for (let r = 0; r < 4; r++) {
      if (r === i) continue;
      const f = ata[r]![i]! / d;
      for (let c = i; c < 5; c++) ata[r]![c]! -= f * ata[i]![c]!;
    }
  }
  const sol = ata.map((row, i) => row[4]! / (row[i]! || 1e-300));
  const centre: Vec3 = [sol[0]!, sol[1]!, sol[2]!];
  return { centre, radius: Math.sqrt(Math.max(sol[3]! + dot(centre, centre), 0)) };
}

interface Candidate {
  shape: Primitive;
  dist: (p: Vec3, n: Vec3) => number | undefined;
}

/**
 * Find the planes, cylinders and spheres that make up a part. Returns them largest first, with
 * the share of the surface each explains.
 */
export function fitPrimitives(s: Samples, opts: FitOptions = {}): { shapes: Primitive[]; explained: number; tolerance: number } {
  const all: Vec3[] = [];
  const nrm: Vec3[] = [];
  for (let i = 0; i < s.count; i++) {
    all.push([s.points[i * 3]!, s.points[i * 3 + 1]!, s.points[i * 3 + 2]!]);
    nrm.push([s.normals[i * 3]!, s.normals[i * 3 + 1]!, s.normals[i * 3 + 2]!]);
  }
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const p of all) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k]!, p[k]!);
    hi[k] = Math.max(hi[k]!, p[k]!);
  }
  const diag = norm(sub(hi, lo));
  const eps = opts.tolerance ?? Math.max(diag * 0.005, 1e-4);
  const cosA = Math.cos(((opts.angle ?? 15) * Math.PI) / 180);
  const minPts = Math.max(12, Math.floor(s.count * (opts.minShare ?? 0.005)));
  const rand = rng(opts.seed ?? 7);
  let remaining = [...all.keys()];
  const shapes: Primitive[] = [];

  const planeCand = (p: Vec3, n: Vec3): Candidate => {
    const off = dot(n, p);
    return {
      shape: { type: 'plane', normal: n, offset: off, centre: p, points: 0, extent: [0, 0] },
      dist: (q, qn) => (Math.abs(dot(qn, n)) >= cosA ? Math.abs(dot(q, n) - off) : undefined),
    };
  };
  const cylCand = (axis: Vec3, point: Vec3, radius: number): Candidate => ({
    shape: { type: 'cylinder', axis, point, radius, points: 0, length: 0, hole: false, rmsError: 0 },
    dist: (q, qn) => {
      const d = sub(q, point);
      const radial = sub(d, scale(axis, dot(d, axis)));
      const r = norm(radial);
      if (r < 1e-12) return undefined;
      if (Math.abs(dot(qn, scale(radial, 1 / r))) < cosA) return undefined;
      return Math.abs(r - radius);
    },
  });
  const sphCand = (centre: Vec3, radius: number): Candidate => ({
    shape: { type: 'sphere', centre, radius, points: 0, hole: false, rmsError: 0 },
    dist: (q, qn) => {
      const d = sub(q, centre);
      const r = norm(d);
      if (r < 1e-12 || Math.abs(dot(qn, scale(d, 1 / r))) < cosA) return undefined;
      return Math.abs(r - radius);
    },
  });

  // Points closer than this are neighbours on the surface (a few sample spacings).
  const spacing = s.areaEach > 0 ? Math.sqrt(s.areaEach) : diag / Math.sqrt(Math.max(s.count, 1));
  const linkR = Math.max(spacing * 3, eps);
  /** The largest connected piece of a point set, as in Schnabel et al.: one shape, one region. */
  const largestPiece = (idx: number[]): number[] => {
    const cell = (p: Vec3) => `${Math.floor(p[0] / linkR)},${Math.floor(p[1] / linkR)},${Math.floor(p[2] / linkR)}`;
    const grid = new Map<string, number[]>();
    for (const i of idx) {
      const k = cell(all[i]!);
      const g = grid.get(k);
      if (g) g.push(i);
      else grid.set(k, [i]);
    }
    const seen = new Set<number>();
    let best: number[] = [];
    for (const start of idx) {
      if (seen.has(start)) continue;
      const piece = [start];
      seen.add(start);
      for (let h = 0; h < piece.length; h++) {
        const p = all[piece[h]!]!;
        const c = [Math.floor(p[0] / linkR), Math.floor(p[1] / linkR), Math.floor(p[2] / linkR)];
        for (let a = -1; a <= 1; a++)
          for (let b = -1; b <= 1; b++)
            for (let d = -1; d <= 1; d++) {
              for (const j of grid.get(`${c[0]! + a},${c[1]! + b},${c[2]! + d}`) ?? []) {
                if (seen.has(j)) continue;
                const q = all[j]!;
                if ((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2 <= linkR * linkR) {
                  seen.add(j);
                  piece.push(j);
                }
              }
            }
      }
      if (piece.length > best.length) best = piece;
    }
    return best;
  };
  // Coplanar faces stay one plane (useful: "these pads are level"); curved shapes are one region each.
  const support = (c: Candidate, pool: number[]): number[] => {
    const hits = pool.filter((i) => {
      const d = c.dist(all[i]!, nrm[i]!);
      return d !== undefined && d <= eps;
    });
    return c.shape.type === 'plane' ? hits : largestPiece(hits);
  };

  let misses = 0;
  for (let round = 0; shapes.length < (opts.maxShapes ?? 40) && remaining.length >= minPts && misses < 6; round++) {
    // Score candidates on a subset, then measure the best on everything that is left.
    const probe = remaining.length > 3000 ? Array.from({ length: 3000 }, () => remaining[Math.floor(rand() * remaining.length)]!) : remaining;
    let best: Candidate | undefined;
    let bestScore = 0;
    for (let trial = 0; trial < 250; trial++) {
      const i = remaining[Math.floor(rand() * remaining.length)]!;
      const j = remaining[Math.floor(rand() * remaining.length)]!;
      const k = remaining[Math.floor(rand() * remaining.length)]!;
      const cands: Candidate[] = [planeCand(all[i]!, nrm[i]!)];
      // Cylinder from two oriented points: the axis is perpendicular to both normals.
      const ax = cross(nrm[i]!, nrm[j]!);
      if (norm(ax) > 0.05) {
        const axis = unit(ax);
        const [u, v] = basis(axis);
        // Intersect the two normal lines in the plane across the axis.
        const p1: [number, number] = [dot(all[i]!, u), dot(all[i]!, v)], p2: [number, number] = [dot(all[j]!, u), dot(all[j]!, v)];
        const d1: [number, number] = [dot(nrm[i]!, u), dot(nrm[i]!, v)], d2: [number, number] = [dot(nrm[j]!, u), dot(nrm[j]!, v)];
        const den = d1[0] * d2[1] - d1[1] * d2[0];
        if (Math.abs(den) > 1e-9) {
          const tpar = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den;
          const c2: [number, number] = [p1[0] + tpar * d1[0], p1[1] + tpar * d1[1]];
          const r = Math.hypot(p1[0] - c2[0], p1[1] - c2[1]);
          const r2 = Math.hypot(p2[0] - c2[0], p2[1] - c2[1]);
          if (r > eps && Math.abs(r - r2) < eps * 2 && r < diag) {
            const point = add(add(scale(u, c2[0]), scale(v, c2[1])), scale(axis, dot(all[i]!, axis)));
            cands.push(cylCand(axis, point, r));
          }
        }
      }
      // Sphere from two oriented points: the normals' lines meet at the centre.
      {
        const a = all[i]!, b = all[k]!, na = nrm[i]!, nb = nrm[k]!;
        const w = sub(a, b);
        const aa = dot(na, na), bb = dot(na, nb), cc = dot(nb, nb), dd = dot(na, w), ee = dot(nb, w);
        const den = aa * cc - bb * bb;
        if (den > 1e-6) {
          const sa = (bb * ee - cc * dd) / den, sb = (aa * ee - bb * dd) / den;
          const ca = add(a, scale(na, sa)), cb = add(b, scale(nb, sb));
          if (norm(sub(ca, cb)) < eps * 2) {
            const centre = scale(add(ca, cb), 0.5);
            const r = (norm(sub(a, centre)) + norm(sub(b, centre))) / 2;
            if (r > eps && r < diag) cands.push(sphCand(centre, r));
          }
        }
      }
      for (const c of cands) {
        let score = 0;
        for (const q of probe) {
          const d = c.dist(all[q]!, nrm[q]!);
          if (d !== undefined && d <= eps) score++;
        }
        // Prefer the simpler shape on a tie: planes, then cylinders, then spheres.
        const weight = c.shape.type === 'plane' ? 1 : c.shape.type === 'cylinder' ? 0.98 : 0.96;
        if (score * weight > bestScore) {
          bestScore = score * weight;
          best = c;
        }
      }
    }
    // Small features are rare in a random draw: a miss means draw again, not stop.
    if (!best) {
      misses++;
      continue;
    }
    let inliers = support(best, remaining);
    if (inliers.length < minPts) {
      misses++;
      continue;
    }
    misses = 0;
    // Refit on the inliers, then gather again with the refined shape.
    let shape: Primitive = best.shape;
    for (let pass = 0; pass < 2; pass++) {
      const pts = inliers.map((i) => all[i]!);
      const ns = inliers.map((i) => nrm[i]!);
      let c: Candidate;
      if (shape.type === 'plane') {
        const f = fitPlane(pts);
        const n = dot(f.normal, ns[0]!) < 0 ? scale(f.normal, -1) : f.normal;
        c = planeCand(f.centre, n);
      } else if (shape.type === 'cylinder') {
        const f = refineCylinder(pts, ns);
        c = cylCand(f.axis, f.point, f.radius);
      } else {
        const f = fitSphere(pts);
        c = sphCand(f.centre, f.radius);
      }
      const again = support(c, remaining);
      if (again.length < inliers.length * 0.8) break;
      inliers = again;
      shape = c.shape;
    }
    // A short flat face also fits a large cylinder or sphere within the tolerance: if a plane
    // explains the same points as well, it is a plane (the simpler shape wins).
    if (shape.type !== 'plane') {
      const pts = inliers.map((i) => all[i]!);
      const f = fitPlane(pts);
      const rms = Math.sqrt(pts.reduce((acc, p) => acc + (dot(p, f.normal) - f.offset) ** 2, 0) / pts.length);
      if (rms < eps / 2) {
        const n = dot(f.normal, nrm[inliers[0]!]!) < 0 ? scale(f.normal, -1) : f.normal;
        const c = planeCand(f.centre, n);
        const again = support(c, remaining);
        if (again.length >= inliers.length * 0.8) {
          inliers = again;
          shape = c.shape;
        }
      }
    }
    const pts = inliers.map((i) => all[i]!);
    const ns = inliers.map((i) => nrm[i]!);
    const area = s.areaEach ? inliers.length * s.areaEach : undefined;
    if (shape.type === 'plane') {
      const [u, v] = basis(shape.normal);
      const us = pts.map((p) => dot(p, u)), vs = pts.map((p) => dot(p, v));
      const centre = scale(pts.reduce((acc, p) => add(acc, p), [0, 0, 0] as Vec3), 1 / pts.length);
      shapes.push({ ...shape, centre, points: inliers.length, area, extent: [Math.max(...us) - Math.min(...us), Math.max(...vs) - Math.min(...vs)] });
    } else if (shape.type === 'cylinder') {
      const ts = pts.map((p) => dot(sub(p, shape.point), shape.axis));
      const tmin = Math.min(...ts), tmax = Math.max(...ts);
      // Hole when the surface normals point towards the axis.
      let inward = 0;
      let err = 0;
      pts.forEach((p, i) => {
        const d = sub(p, shape.point);
        const radial = sub(d, scale(shape.axis, dot(d, shape.axis)));
        if (dot(radial, ns[i]!) < 0) inward++;
        err += (norm(radial) - shape.radius) ** 2;
      });
      const point = add(shape.point, scale(shape.axis, tmin));
      shapes.push({ ...shape, point, points: inliers.length, area, length: tmax - tmin, hole: inward > pts.length / 2, rmsError: Math.sqrt(err / pts.length) });
    } else {
      let inward = 0;
      let err = 0;
      pts.forEach((p, i) => {
        const d = sub(p, shape.centre);
        if (dot(d, ns[i]!) < 0) inward++;
        err += (norm(d) - shape.radius) ** 2;
      });
      shapes.push({ ...shape, points: inliers.length, area, hole: inward > pts.length / 2, rmsError: Math.sqrt(err / pts.length) });
    }
    const taken = new Set(inliers);
    remaining = remaining.filter((i) => !taken.has(i));
  }
  const explained = shapes.reduce((sum, sh) => sum + sh.points, 0) / Math.max(s.count, 1);
  return { shapes, explained, tolerance: eps };
}

/**
 * A canonical frame for a scanned part: Z along the normal of the largest plane (the part's
 * base, usually), X along the next plane at right angles to it, origin at the bounding-box
 * corner in that frame. Falls back to principal axes.
 */
export function canonicalFrame(s: Samples, shapes: Primitive[]): { motion: Rigid; why: string } {
  const all = shapes.filter((p): p is Extract<Primitive, { type: 'plane' }> => p.type === 'plane');
  // The part rests on a face with all of the part on one side of it. Prefer the largest such
  // face, its normal pointing out of the part; fall back to the largest face.
  let minC = Infinity, maxC = -Infinity;
  for (let i = 0; i < s.count * 3; i++) {
    minC = Math.min(minC, s.points[i]!);
    maxC = Math.max(maxC, s.points[i]!);
  }
  const slack = Math.max((maxC - minC) * 0.005, 1e-6);
  const outward = (p: Extract<Primitive, { type: 'plane' }>): Vec3 | undefined => {
    let above = 0, below = 0;
    for (let i = 0; i < s.count; i++) {
      const d = s.points[i * 3]! * p.normal[0] + s.points[i * 3 + 1]! * p.normal[1] + s.points[i * 3 + 2]! * p.normal[2] - p.offset;
      if (d > slack) above++;
      else if (d < -slack) below++;
    }
    if (above === 0) return p.normal;
    if (below === 0) return scale(p.normal, -1);
    return undefined;
  };
  const resting = all.map((p) => ({ p, n: outward(p) })).find((r) => r.n && r.p.points >= (all[0]?.points ?? 0) * 0.5);
  const planes = resting ? [{ ...resting.p, normal: resting.n! }, ...all.filter((p) => p !== resting.p)] : all;
  let z: Vec3, x: Vec3, why: string;
  const base = planes[0];
  const perp = base ? planes.find((p) => Math.abs(dot(p.normal, base.normal)) < 0.05) : undefined;
  const cyl = shapes.find((p): p is Extract<Primitive, { type: 'cylinder' }> => p.type === 'cylinder');
  if (base && perp) {
    z = scale(base.normal, -1);
    x = unit(sub(perp.normal, scale(z, dot(perp.normal, z))));
    why = `Z is the normal of the ${resting ? 'largest face the part can rest on' : 'largest flat face'} (that face sits on z = 0); X is normal to the largest face at right angles to it`;
  } else if (base) {
    z = scale(base.normal, -1);
    x = cyl && Math.abs(dot(cyl.axis, z)) < 0.9 ? unit(sub(cyl.axis, scale(z, dot(cyl.axis, z)))) : basis(z)[0];
    why = `Z is the normal of the ${resting ? 'largest face the part can rest on' : 'largest flat face'} (that face sits on z = 0); X is arbitrary in that face`;
  } else if (cyl) {
    z = cyl.axis;
    x = basis(z)[0];
    why = 'Z is the axis of the largest cylinder';
  } else {
    const pa = principalAxes(s.points, s.count);
    x = pa.axes[0];
    z = pa.axes[2];
    why = 'no dominant flat face or cylinder: principal axes (X longest)';
  }
  const y = cross(z, x);
  const r = [...x, ...y, ...z];
  const rot: Rigid = { r, t: [0, 0, 0] };
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  for (let i = 0; i < s.count; i++) {
    const p = applyRigid(rot, [s.points[i * 3]!, s.points[i * 3 + 1]!, s.points[i * 3 + 2]!]);
    for (let k = 0; k < 3; k++) lo[k] = Math.min(lo[k]!, p[k]!);
  }
  return { motion: { r, t: scale(lo, -1) }, why };
}

/** Express a primitive in another frame. */
export function movePrimitive(p: Primitive, m: Rigid): Primitive {
  if (p.type === 'plane') {
    const normal = rotate(m, p.normal);
    const centre = applyRigid(m, p.centre);
    return { ...p, normal, centre, offset: dot(normal, centre) };
  }
  if (p.type === 'cylinder') return { ...p, axis: rotate(m, p.axis), point: applyRigid(m, p.point) };
  return { ...p, centre: applyRigid(m, p.centre) };
}

export function transformSamples(s: Samples, m: Rigid): Samples {
  const points = new Float64Array(s.count * 3);
  const normals = new Float64Array(s.count * 3);
  for (let i = 0; i < s.count; i++) {
    points.set(applyRigid(m, [s.points[i * 3]!, s.points[i * 3 + 1]!, s.points[i * 3 + 2]!]), i * 3);
    normals.set(rotate(m, [s.normals[i * 3]!, s.normals[i * 3 + 1]!, s.normals[i * 3 + 2]!]), i * 3);
  }
  return { ...s, points, normals };
}

export function transformMesh(mesh: Mesh, m: Rigid): Mesh {
  const tris = new Float64Array(mesh.tris.length);
  for (let i = 0; i < mesh.tris.length; i += 3) tris.set(applyRigid(m, [mesh.tris[i]!, mesh.tris[i + 1]!, mesh.tris[i + 2]!]), i);
  return { tris, count: mesh.count };
}

/** Rotation as Z-Y-X Euler angles in degrees (apply X first, then Y, then Z), for scripts. */
export function eulerXYZ(m: Rigid): Vec3 {
  const r = m.r;
  const y = Math.asin(Math.max(-1, Math.min(1, -r[6]!)));
  const x = Math.atan2(r[7]!, r[8]!);
  const z = Math.atan2(r[3]!, r[0]!);
  return [x, y, z].map((a) => (a * 180) / Math.PI) as Vec3;
}

// ---------------------------------------------------------------------- feature diff

export interface FeatureChange {
  kind: 'resized' | 'moved' | 'missing-in-cad' | 'extra-in-cad' | 'face-offset';
  text: string;
  /** How much it matters, in mm: used to put the biggest change first. */
  size: number;
  /** For a resized feature: its diameter in the CAD and in the scan, to find the parameter behind it. */
  cadValue?: number;
  scanValue?: number;
}

function lineDistance(p: Vec3, a: Vec3, dir: Vec3): number {
  const v = sub(p, a);
  const t = dot(v, dir);
  return norm(sub(v, [dir[0] * t, dir[1] * t, dir[2] * t]));
}

/**
 * What changed between the features of a scan and of a CAD model in the same frame: holes and
 * bosses that are bigger, smaller, moved or absent, and faces that sit at another height.
 * Speaks in features ("boss ⌀18.0 in the scan, ⌀17.0 in the CAD"), so the fix is obvious.
 */
export function featureDiff(scan: Primitive[], cad: Primitive[], tol: number): FeatureChange[] {
  const out: FeatureChange[] = [];
  const f = (x: number) => String(Math.round(x * 100) / 100);
  const at = (p: Vec3) => `(${p.map((x) => f(Math.round(x * 10) / 10)).join(', ')})`;
  const axisName = (a: Vec3) => {
    const k = [0, 1, 2].find((i) => Math.abs(a[i]!) > 0.995);
    return k === undefined ? 'a slanted axis' : `${'xyz'[k]}`;
  };
  const sc = scan.filter((p): p is Extract<Primitive, { type: 'cylinder' }> => p.type === 'cylinder');
  const cc = cad.filter((p): p is Extract<Primitive, { type: 'cylinder' }> => p.type === 'cylinder');
  const used = new Set<number>();
  for (const s of sc) {
    let best = -1, bestD = Infinity;
    cc.forEach((c, j) => {
      if (used.has(j) || c.hole !== s.hole || Math.abs(dot(c.axis, s.axis)) < 0.99) return;
      const d = lineDistance(c.point, s.point, s.axis);
      if (d < Math.max(s.radius, c.radius) * 0.6 && d < bestD) {
        bestD = d;
        best = j;
      }
    });
    const what = s.hole ? 'hole' : 'boss';
    if (best < 0) {
      out.push({ kind: 'missing-in-cad', size: 2 * s.radius, text: `The scan has a ⌀${f(2 * s.radius)} ${what} along ${axisName(s.axis)} at ${at(s.point)} that the CAD does not.`, scanValue: 2 * s.radius });
      continue;
    }
    used.add(best);
    const c = cc[best]!;
    const dd = 2 * (s.radius - c.radius);
    if (Math.abs(dd) > tol) out.push({ kind: 'resized', size: Math.abs(dd), text: `${what[0]!.toUpperCase()}${what.slice(1)} at ${at(c.point)}: ⌀${f(2 * s.radius)} in the scan, ⌀${f(2 * c.radius)} in the CAD: the CAD's is ${f(Math.abs(dd))} mm too ${dd > 0 ? 'small' : 'large'}.`, cadValue: 2 * c.radius, scanValue: 2 * s.radius });
    if (bestD > tol) out.push({ kind: 'moved', size: bestD, text: `${what[0]!.toUpperCase()}${what.slice(1)} ⌀${f(2 * c.radius)}: the CAD has it ${f(bestD)} mm from where the scan has it (scan ${at(s.point)}, CAD ${at(c.point)}).` });
  }
  cc.forEach((c, j) => {
    if (!used.has(j)) out.push({ kind: 'extra-in-cad', size: 2 * c.radius, text: `The CAD has a ⌀${f(2 * c.radius)} ${c.hole ? 'hole' : 'boss'} along ${axisName(c.axis)} at ${at(c.point)} that the scan does not.` });
  });
  // Faces at another height: parallel planes facing the same way, near each other, offset more than tol.
  const sp = scan.filter((p): p is Extract<Primitive, { type: 'plane' }> => p.type === 'plane');
  const cp = cad.filter((p): p is Extract<Primitive, { type: 'plane' }> => p.type === 'plane');
  for (const c of cp) {
    let best: (typeof sp)[number] | undefined, bestD = Infinity;
    for (const s of sp) {
      if (dot(s.normal, c.normal) < 0.995) continue;
      const d = dot(sub(s.centre, c.centre), c.normal);
      // Same face only if its centre is close in the plane too.
      const lateral = norm(sub(sub(s.centre, c.centre), [c.normal[0] * d, c.normal[1] * d, c.normal[2] * d]));
      if (lateral > Math.max(...c.extent, 1) * 0.5) continue;
      if (Math.abs(d) < Math.abs(bestD)) {
        bestD = d;
        best = s;
      }
    }
    if (best && Math.abs(bestD) > tol && Math.abs(bestD) < Math.max(...c.extent, 1) * 0.25) {
      out.push({ kind: 'face-offset', size: Math.abs(bestD), text: `The face facing ${axisName(c.normal) === 'a slanted axis' ? 'a slanted direction' : `${c.normal[[0, 1, 2].find((i) => Math.abs(c.normal[i]!) > 0.995)!]! > 0 ? '+' : '-'}${axisName(c.normal)}`} at ${at(c.centre)} is ${f(Math.abs(bestD))} mm ${bestD > 0 ? 'further out' : 'further in'} on the scan.` });
    }
  }
  return out.sort((a, b) => b.size - a.size);
}
