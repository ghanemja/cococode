/**
 * Triangle-mesh analysis, the same for every kernel: whatever builds the part, it can write STL,
 * and these checks read it. Exact kernels report their own measurements too; these are the
 * common ground (and the only measurements for mesh kernels such as OpenSCAD).
 */
import type { Vec3 } from './kernel.ts';

export interface Mesh {
  /** xyz triples, 9 numbers per triangle (unindexed, as STL stores them). */
  tris: Float64Array;
  count: number;
}

export function meshFromStl(buf: Buffer): Mesh {
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) {
      const tris = new Float64Array(n * 9);
      for (let i = 0; i < n; i++) {
        const off = 84 + i * 50 + 12;
        for (let k = 0; k < 9; k++) tris[i * 9 + k] = buf.readFloatLE(off + k * 4);
      }
      return { tris, count: n };
    }
  }
  const text = buf.toString('latin1');
  if (!/^\s*solid/.test(text)) throw new Error('not an STL file');
  const values: number[] = [];
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) values.push(Number(m[1]), Number(m[2]), Number(m[3]));
  const count = Math.floor(values.length / 9);
  return { tris: Float64Array.from(values.slice(0, count * 9)), count };
}

/** Join several meshes into one. */
export function mergeMeshes(meshes: Mesh[]): Mesh {
  const count = meshes.reduce((s, m) => s + m.count, 0);
  const tris = new Float64Array(count * 9);
  let at = 0;
  for (const m of meshes) {
    tris.set(m.tris, at);
    at += m.tris.length;
  }
  return { tris, count };
}

export interface MeshProperties {
  triangles: number;
  bbox: [Vec3, Vec3];
  size: Vec3;
  volume: number;
  area: number;
  /** Every edge is shared by exactly two triangles. */
  watertight: boolean;
  /** Edges used by one triangle (holes in the surface). */
  openEdges: number;
  /** Edges used by more than two triangles. */
  nonManifoldEdges: number;
  /** Separate connected pieces of surface. */
  shells: number;
}

function key(x: number, y: number, z: number, q: number): string {
  return `${Math.round(x / q)},${Math.round(y / q)},${Math.round(z / q)}`;
}

/** Weld vertices that are within tolerance of each other and return per-triangle vertex ids. */
function weld(mesh: Mesh, q: number): { ids: Uint32Array; vertexCount: number } {
  const map = new Map<string, number>();
  const ids = new Uint32Array(mesh.count * 3);
  for (let v = 0; v < mesh.count * 3; v++) {
    const k = key(mesh.tris[v * 3]!, mesh.tris[v * 3 + 1]!, mesh.tris[v * 3 + 2]!, q);
    let id = map.get(k);
    if (id === undefined) {
      id = map.size;
      map.set(k, id);
    }
    ids[v] = id;
  }
  return { ids, vertexCount: map.size };
}

export function bboxOf(mesh: Mesh): [Vec3, Vec3] {
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.tris.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = mesh.tris[i + k]!;
      if (v < lo[k]!) lo[k] = v;
      if (v > hi[k]!) hi[k] = v;
    }
  }
  if (mesh.count === 0) return [[0, 0, 0], [0, 0, 0]];
  return [lo, hi];
}

export function meshProperties(mesh: Mesh): MeshProperties {
  const bbox = bboxOf(mesh);
  const size: Vec3 = [bbox[1][0] - bbox[0][0], bbox[1][1] - bbox[0][1], bbox[1][2] - bbox[0][2]];
  const diag = Math.hypot(...size) || 1;
  let volume = 0;
  let area = 0;
  const t = mesh.tris;
  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const ax = t[o]!, ay = t[o + 1]!, az = t[o + 2]!;
    const bx = t[o + 3]!, by = t[o + 4]!, bz = t[o + 5]!;
    const cx = t[o + 6]!, cy = t[o + 7]!, cz = t[o + 8]!;
    volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  const { ids, vertexCount } = weld(mesh, diag * 1e-7);
  const edges = new Map<number, number>();
  const parent = new Int32Array(vertexCount).map((_, i) => i);
  const find = (a: number): number => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]!]!;
    return a;
  };
  for (let i = 0; i < mesh.count; i++) {
    const v = [ids[i * 3]!, ids[i * 3 + 1]!, ids[i * 3 + 2]!];
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue; // degenerate
    for (let k = 0; k < 3; k++) {
      const a = v[k]!, b = v[(k + 1) % 3]!;
      const e = a < b ? a * vertexCount + b : b * vertexCount + a;
      edges.set(e, (edges.get(e) ?? 0) + 1);
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    }
  }
  let openEdges = 0;
  let nonManifoldEdges = 0;
  for (const n of edges.values()) {
    if (n === 1) openEdges++;
    else if (n > 2) nonManifoldEdges++;
  }
  const roots = new Set<number>();
  for (let i = 0; i < mesh.count * 3; i++) roots.add(find(ids[i]!));
  return {
    triangles: mesh.count,
    bbox,
    size,
    volume: Math.abs(volume),
    area,
    watertight: openEdges === 0 && nonManifoldEdges === 0 && mesh.count > 0,
    openEdges,
    nonManifoldEdges,
    shells: roots.size,
  };
}

// ----------------------------------------------------------------------- overhangs

export interface OverhangReport {
  /** Downward-facing area steeper than the limit, not counting the faces resting on the bed. */
  area: number;
  /** Share of the total surface. */
  fraction: number;
  /** Lowest z of an overhanging face, to help locate it. */
  regions: { z: number; area: number }[];
}

/**
 * Faces that point down more steeply than `maxAngleDeg` from vertical need support when printed
 * with z up. Faces at the bottom of the part (on the bed) are excluded.
 */
export function overhangs(mesh: Mesh, maxAngleDeg = 45): OverhangReport {
  const [lo] = bboxOf(mesh);
  const t = mesh.tris;
  const limit = Math.cos(((90 - maxAngleDeg) * Math.PI) / 180); // normal z below -limit overhangs
  const bedTol = 1e-3 + 1e-6 * Math.abs(lo[2]);
  let area = 0;
  let total = 0;
  const byZ = new Map<number, number>();
  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const ux = t[o + 3]! - t[o]!, uy = t[o + 4]! - t[o + 1]!, uz = t[o + 5]! - t[o + 2]!;
    const vx = t[o + 6]! - t[o]!, vy = t[o + 7]! - t[o + 1]!, vz = t[o + 8]! - t[o + 2]!;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len === 0) continue;
    const a = len / 2;
    total += a;
    const zmin = Math.min(t[o + 2]!, t[o + 5]!, t[o + 8]!);
    const zmax = Math.max(t[o + 2]!, t[o + 5]!, t[o + 8]!);
    if (nz / len < -limit && !(zmax - lo[2] < bedTol)) {
      area += a;
      const bucket = Math.round(zmin * 10) / 10;
      byZ.set(bucket, (byZ.get(bucket) ?? 0) + a);
    }
  }
  const regions = [...byZ.entries()]
    .map(([z, a]) => ({ z, area: a }))
    .sort((x, y) => y.area - x.area)
    .slice(0, 5);
  return { area, fraction: total ? area / total : 0, regions };
}

// ----------------------------------------------------------------------- wall thickness

class TriangleGrid {
  readonly cell: number;
  readonly lo: Vec3;
  readonly dims: Vec3;
  private readonly cells = new Map<number, number[]>();
  readonly mesh: Mesh;

  constructor(mesh: Mesh) {
    this.mesh = mesh;
    const [lo, hi] = bboxOf(mesh);
    this.lo = lo;
    const size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    const target = Math.max(8, Math.cbrt(mesh.count) * 2);
    this.cell = Math.max(Math.max(...size) / target, 1e-6);
    this.dims = [Math.max(1, Math.ceil(size[0]! / this.cell)), Math.max(1, Math.ceil(size[1]! / this.cell)), Math.max(1, Math.ceil(size[2]! / this.cell))];
    const t = mesh.tris;
    for (let i = 0; i < mesh.count; i++) {
      const o = i * 9;
      const mn = [Infinity, Infinity, Infinity];
      const mx = [-Infinity, -Infinity, -Infinity];
      for (let v = 0; v < 3; v++) {
        for (let k = 0; k < 3; k++) {
          const c = t[o + v * 3 + k]!;
          if (c < mn[k]!) mn[k] = c;
          if (c > mx[k]!) mx[k] = c;
        }
      }
      const a = mn.map((c, k) => this.index(c, k));
      const b = mx.map((c, k) => this.index(c, k));
      for (let x = a[0]!; x <= b[0]!; x++)
        for (let y = a[1]!; y <= b[1]!; y++)
          for (let z = a[2]!; z <= b[2]!; z++) {
            const id = (x * this.dims[1] + y) * this.dims[2] + z;
            let list = this.cells.get(id);
            if (!list) this.cells.set(id, (list = []));
            list.push(i);
          }
    }
  }

  index(c: number, k: number): number {
    return Math.min(this.dims[k]! - 1, Math.max(0, Math.floor((c - this.lo[k]!) / this.cell)));
  }

  /** Distance along the ray to the nearest triangle other than `skip`, up to maxDist. */
  cast(origin: Vec3, dir: Vec3, maxDist: number, skip: number): number {
    const step = this.cell * 0.5;
    const seen = new Set<number>();
    let best = Infinity;
    for (let d = 0; d <= maxDist + this.cell && d < best + this.cell; d += step) {
      const p = [origin[0] + dir[0] * d, origin[1] + dir[1] * d, origin[2] + dir[2] * d];
      if (p.some((c, k) => c < this.lo[k]! - this.cell || c > this.lo[k]! + this.dims[k]! * this.cell + this.cell)) break;
      const id = (this.index(p[0]!, 0) * this.dims[1] + this.index(p[1]!, 1)) * this.dims[2] + this.index(p[2]!, 2);
      for (const tri of this.cells.get(id) ?? []) {
        if (tri === skip || seen.has(tri)) continue;
        seen.add(tri);
        const hit = rayTriangle(origin, dir, this.mesh.tris, tri * 9);
        if (hit > 1e-6 && hit < best) best = hit;
      }
    }
    return best <= maxDist ? best : Infinity;
  }
}

function rayTriangle(o: Vec3, d: Vec3, t: Float64Array, off: number): number {
  const e1x = t[off + 3]! - t[off]!, e1y = t[off + 4]! - t[off + 1]!, e1z = t[off + 5]! - t[off + 2]!;
  const e2x = t[off + 6]! - t[off]!, e2y = t[off + 7]! - t[off + 1]!, e2z = t[off + 8]! - t[off + 2]!;
  const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-12) return -1;
  const inv = 1 / det;
  const sx = o[0] - t[off]!, sy = o[1] - t[off + 1]!, sz = o[2] - t[off + 2]!;
  const u = (sx * px + sy * py + sz * pz) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return -1;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return -1;
  return (e2x * qx + e2y * qy + e2z * qz) * inv;
}

export interface ThicknessReport {
  /** Thinnest wall measured, in mm. */
  min: number;
  /** Where it was measured. */
  at: Vec3;
  /** Share of samples thinner than the threshold, when one was given. */
  thinFraction?: number;
  samples: number;
}

/**
 * Wall thickness by casting a ray inward from sample points on the surface (a point on each
 * triangle, area-weighted) to the opposite wall. Assumes outward-facing normals, as STL requires.
 */
export function wallThickness(mesh: Mesh, opts: { samples?: number; threshold?: number } = {}): ThicknessReport {
  const grid = new TriangleGrid(mesh);
  const [lo, hi] = bboxOf(mesh);
  const maxDist = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const t = mesh.tris;
  const wanted = Math.min(opts.samples ?? 3000, mesh.count);
  const stride = Math.max(1, Math.floor(mesh.count / wanted));
  let min = Infinity;
  let at: Vec3 = [0, 0, 0];
  let thin = 0;
  let samples = 0;
  for (let i = 0; i < mesh.count; i += stride) {
    const o = i * 9;
    const ux = t[o + 3]! - t[o]!, uy = t[o + 4]! - t[o + 1]!, uz = t[o + 5]! - t[o + 2]!;
    const vx = t[o + 6]! - t[o]!, vy = t[o + 7]! - t[o + 1]!, vz = t[o + 8]! - t[o + 2]!;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12) continue;
    const c: Vec3 = [(t[o]! + t[o + 3]! + t[o + 6]!) / 3, (t[o + 1]! + t[o + 4]! + t[o + 7]!) / 3, (t[o + 2]! + t[o + 5]! + t[o + 8]!) / 3];
    const dir: Vec3 = [-nx / len, -ny / len, -nz / len];
    const d = grid.cast(c, dir, maxDist, i);
    if (!Number.isFinite(d)) continue;
    samples++;
    if (d < min) {
      min = d;
      at = c;
    }
    if (opts.threshold !== undefined && d < opts.threshold) thin++;
  }
  return { min: Number.isFinite(min) ? min : 0, at, samples, ...(opts.threshold !== undefined ? { thinFraction: samples ? thin / samples : 0 } : {}) };
}

// ----------------------------------------------------------------------- sections

export interface SectionLoop {
  /** Signed area: positive for outer boundaries, negative for holes (seen from +axis). */
  area: number;
  perimeter: number;
  centre: [number, number];
  bbox: [[number, number], [number, number]];
  /** When the loop is close to a circle: its diameter. */
  circleDiameter?: number;
}

export interface Section {
  axis: 'x' | 'y' | 'z';
  offset: number;
  loops: SectionLoop[];
  /** Material area of the section. */
  area: number;
}

/** Cut the mesh with the plane axis = offset and describe the closed loops of the cut. */
export function section(mesh: Mesh, axis: 'x' | 'y' | 'z', offset: number): Section {
  const a = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  // In-plane coordinates, chosen so loops seen from +axis are counter-clockwise for outer boundaries.
  const [u, v] = a === 0 ? [1, 2] : a === 1 ? [2, 0] : [0, 1];
  const t = mesh.tris;
  const segs: [number, number, number, number][] = [];
  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const pts: [number, number][] = [];
    for (let k = 0; k < 3; k++) {
      const p = o + k * 3, q = o + ((k + 1) % 3) * 3;
      const dp = t[p + a]! - offset, dq = t[q + a]! - offset;
      if ((dp < 0 && dq >= 0) || (dp >= 0 && dq < 0)) {
        const s = dp / (dp - dq);
        pts.push([t[p + u]! + s * (t[q + u]! - t[p + u]!), t[p + v]! + s * (t[q + v]! - t[p + v]!)]);
      }
    }
    if (pts.length === 2) {
      // Orient the segment so material is on its left: use the triangle normal.
      const ux = t[o + 3]! - t[o]!, uy = t[o + 4]! - t[o + 1]!, uz = t[o + 5]! - t[o + 2]!;
      const vx = t[o + 6]! - t[o]!, vy = t[o + 7]! - t[o + 1]!, vz = t[o + 8]! - t[o + 2]!;
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const [p0, p1] = pts as [[number, number], [number, number]];
      const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
      // Outward normal projected into the plane is (n[u], n[v]); for CCW outer loops it points right of travel.
      const right = dy * n[u]! - dx * n[v]!;
      segs.push(right >= 0 ? [p0[0], p0[1], p1[0], p1[1]] : [p1[0], p1[1], p0[0], p0[1]]);
    }
  }
  const loops = chainLoops(segs);
  return { axis, offset, loops, area: loops.reduce((s, l) => s + l.area, 0) };
}

function chainLoops(segs: [number, number, number, number][]): SectionLoop[] {
  if (segs.length === 0) return [];
  let scale = 0;
  for (const s of segs) scale = Math.max(scale, Math.abs(s[0]), Math.abs(s[1]), Math.abs(s[2]), Math.abs(s[3]));
  const q = Math.max(scale, 1) * 1e-6;
  const k = (x: number, y: number) => `${Math.round(x / q)},${Math.round(y / q)}`;
  const from = new Map<string, number[]>();
  segs.forEach((s, i) => {
    const key = k(s[0], s[1]);
    const list = from.get(key);
    if (list) list.push(i);
    else from.set(key, [i]);
  });
  const used = new Uint8Array(segs.length);
  const loops: SectionLoop[] = [];
  for (let start = 0; start < segs.length; start++) {
    if (used[start]) continue;
    const poly: [number, number][] = [];
    let cur = start;
    let closed = false;
    for (let guard = 0; guard < segs.length + 1; guard++) {
      used[cur] = 1;
      const s = segs[cur]!;
      poly.push([s[0], s[1]]);
      if (k(s[2], s[3]) === k(segs[start]![0], segs[start]![1]) && poly.length > 2) {
        closed = true;
        break;
      }
      const next = (from.get(k(s[2], s[3])) ?? []).find((j) => !used[j]);
      if (next === undefined) break;
      cur = next;
    }
    if (closed) loops.push(describeLoop(poly));
  }
  return loops.sort((x, y) => Math.abs(y.area) - Math.abs(x.area));
}

function describeLoop(poly: [number, number][]): SectionLoop {
  let area = 0;
  let perimeter = 0;
  let cx = 0;
  let cy = 0;
  const lo: [number, number] = [Infinity, Infinity];
  const hi: [number, number] = [-Infinity, -Infinity];
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % poly.length]!;
    const cross = x0 * y1 - x1 * y0;
    area += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
    perimeter += Math.hypot(x1 - x0, y1 - y0);
    lo[0] = Math.min(lo[0], x0);
    lo[1] = Math.min(lo[1], y0);
    hi[0] = Math.max(hi[0], x0);
    hi[1] = Math.max(hi[1], y0);
  }
  area /= 2;
  const centre: [number, number] = area !== 0 ? [cx / (6 * area), cy / (6 * area)] : [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
  const loop: SectionLoop = { area, perimeter, centre, bbox: [lo, hi] };
  // Circle test: every vertex about the same distance from the centre.
  if (poly.length >= 8) {
    const radii = poly.map(([x, y]) => Math.hypot(x - centre[0], y - centre[1]));
    const mean = radii.reduce((s, r) => s + r, 0) / radii.length;
    const spread = Math.max(...radii) - Math.min(...radii);
    if (mean > 0 && spread / mean < 0.03) loop.circleDiameter = 2 * Math.sqrt(Math.abs(area) / Math.PI);
  }
  return loop;
}
