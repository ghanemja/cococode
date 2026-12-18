/**
 * Built-in structural simulation: linear elastic, static, small-deflection finite elements on a
 * voxel model of a body. It answers "will it hold 5 kg?" well enough to compare design variants
 * and to catch parts that are clearly too weak or clearly overbuilt. It is design guidance, not
 * certification (see docs/fea-validation.md for the measured error against textbook solutions).
 *
 * How it works:
 * - The body's triangle mesh is voxelized on a regular grid: for every (x, y) column one ray is
 *   cast along z and the triangles it crosses are sorted, and the winding number fills the
 *   inside. Overlapping shells (an unmerged union) are filled once.
 * - Every voxel is the same cube, so there is one 24 x 24 element stiffness matrix. Plain
 *   trilinear hexahedra (hex8) lock in bending (a beam two elements thick is several times too
 *   stiff). We use Wilson-Taylor incompatible modes (hex8i): nine extra bubble modes condensed
 *   out of the element, which makes a cube element represent pure bending exactly.
 * - K u = f is solved matrix-free (no global matrix): the conjugate gradient method with a
 *   geometric multigrid V-cycle as preconditioner (coarse grids by 2 x 2 x 2 agglomeration with
 *   exact Galerkin element matrices, Chebyshev smoothing, dense Cholesky on the coarsest grid).
 * - Stresses are recovered at element corners (including the bubble modes, so bending stress at
 *   a surface is exact for a linear field) and averaged at the nodes.
 *
 * Units: mm, N, MPa (N/mm²), kg/m³ for density, kg for mass.
 */
import type { Vec3 } from './kernel.ts';
import type { Mesh } from './mesh.ts';

// ---------------------------------------------------------------------------------------------
// Materials

export interface Material {
  name: string;
  /** Young's modulus, MPa. */
  E: number;
  /** Poisson's ratio. */
  nu: number;
  /** Yield strength (metals) or tensile strength (plastics), MPa: the stress the safety factor divides. */
  yield: number;
  /** kg/m³. */
  density: number;
  /** Made by 3D printing: properties are approximate and depend on orientation, infill and process. */
  printed?: boolean;
  /** For printed parts: strength across layers as a fraction of in-plane strength. */
  layerFactor?: number;
  /** Where the numbers come from and what they assume. */
  source: string;
}

/**
 * Typical values. Metals: minimum or typical handbook values (ASM Handbook / MatWeb for the
 * aluminium alloys and 304, EN 10025-2 for S235 minimum yield). Printed plastics: approximate
 * values from filament makers' technical data sheets for 100% infill printed specimens
 * (ISO 527 / ASTM D638, loaded along the layers); real parts vary by ±30% or more with printer,
 * settings, infill, moisture and temperature. The layer factor is the typical ratio of
 * strength across layers (Z) to along layers (XY) reported in those data sheets and in the
 * literature for FDM; SLS nylon is nearly isotropic.
 */
export const MATERIALS: Record<string, Material> = {
  pla: { name: 'PLA (FDM, 100% infill)', E: 3000, nu: 0.35, yield: 45, density: 1240, printed: true, layerFactor: 0.6, source: 'approximate, filament TDS printed XY specimens' },
  petg: { name: 'PETG (FDM, 100% infill)', E: 2000, nu: 0.38, yield: 40, density: 1270, printed: true, layerFactor: 0.6, source: 'approximate, filament TDS printed XY specimens' },
  abs: { name: 'ABS (FDM, 100% infill)', E: 2000, nu: 0.35, yield: 33, density: 1040, printed: true, layerFactor: 0.5, source: 'approximate, filament TDS printed XY specimens' },
  asa: { name: 'ASA (FDM, 100% infill)', E: 2000, nu: 0.35, yield: 35, density: 1070, printed: true, layerFactor: 0.5, source: 'approximate, filament TDS printed XY specimens' },
  pa12: { name: 'Nylon PA12 (SLS)', E: 1700, nu: 0.39, yield: 45, density: 1000, printed: true, layerFactor: 0.85, source: 'approximate, SLS powder TDS (EOS/HP class)' },
  'pa6-cf': { name: 'PA6-CF (FDM, carbon-fibre filled)', E: 6000, nu: 0.35, yield: 75, density: 1200, printed: true, layerFactor: 0.4, source: 'approximate, filament TDS printed XY specimens; strongly anisotropic' },
  'al6061-t6': { name: 'Aluminium 6061-T6', E: 68900, nu: 0.33, yield: 276, density: 2700, source: 'ASM Handbook / MatWeb typical' },
  'al7075-t6': { name: 'Aluminium 7075-T6', E: 71700, nu: 0.33, yield: 503, density: 2810, source: 'ASM Handbook / MatWeb typical' },
  s235: { name: 'Steel S235', E: 210000, nu: 0.3, yield: 235, density: 7850, source: 'EN 10025-2 minimum yield (t ≤ 16 mm)' },
  ss304: { name: 'Stainless steel 304 (annealed)', E: 193000, nu: 0.29, yield: 215, density: 8000, source: 'ASM Handbook typical (ASTM A240 minimum 205)' },
};

/** Look up a material by name (case-insensitive, a few aliases), or build a custom one. */
export function materialFor(name: string, custom?: { E: number; nu?: number; yield: number; density?: number }): Material | string {
  const key = name.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (key === 'custom') {
    if (!custom || !(custom.E > 0) || !(custom.yield > 0)) return 'A custom material needs E (MPa) and yield (MPa), and optionally nu and density (kg/m³).';
    const nu = custom.nu ?? 0.3;
    if (!(nu > -1 && nu < 0.5)) return 'Poisson ratio must be between -1 and 0.5.';
    return { name: 'custom', E: custom.E, nu, yield: custom.yield, density: custom.density ?? 1000, source: 'given by the user' };
  }
  const aliases: Record<string, string> = {
    '6061': 'al6061-t6', '6061-t6': 'al6061-t6', 'al6061': 'al6061-t6', aluminium: 'al6061-t6', aluminum: 'al6061-t6',
    '7075': 'al7075-t6', '7075-t6': 'al7075-t6', al7075: 'al7075-t6',
    steel: 's235', 'mild-steel': 's235', '304': 'ss304', stainless: 'ss304', 'stainless-304': 'ss304',
    nylon: 'pa12', 'pa12-sls': 'pa12', pa6cf: 'pa6-cf', 'nylon-cf': 'pa6-cf',
  };
  const m = MATERIALS[aliases[key] ?? key];
  if (!m) return `Unknown material "${name}". Known: ${Object.keys(MATERIALS).join(', ')}, or custom with {E, nu, yield, density}.`;
  return m;
}

// ---------------------------------------------------------------------------------------------
// Element matrices

/** Corner signs of the 8 nodes, in the order used everywhere (bottom face counter-clockwise, then top). */
const CORNERS: Vec3[] = [
  [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
  [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
];

function dMatrix(nu: number): Float64Array {
  const lam = nu / ((1 + nu) * (1 - 2 * nu));
  const mu = 1 / (2 * (1 + nu));
  const d = new Float64Array(36);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) d[i * 6 + j] = lam + (i === j ? 2 * mu : 0);
  for (let i = 3; i < 6; i++) d[i * 6 + i] = mu;
  return d;
}

/**
 * Strain-displacement matrix at natural point (a, b, c) of a unit cube (side 1), for the 8 corner
 * nodes and, with incompatible modes, three bubble "nodes" (1 - ξ²), (1 - η²), (1 - ζ²).
 */
function bMatrix(a: number, b: number, c: number, bubbles: boolean): Float64Array {
  const nn = bubbles ? 11 : 8;
  const B = new Float64Array(6 * 3 * nn);
  const cols = 3 * nn;
  const put = (n: number, dx: number, dy: number, dz: number) => {
    const o = 3 * n;
    B[0 * cols + o] = dx;
    B[1 * cols + o + 1] = dy;
    B[2 * cols + o + 2] = dz;
    B[3 * cols + o] = dy;
    B[3 * cols + o + 1] = dx;
    B[4 * cols + o + 1] = dz;
    B[4 * cols + o + 2] = dy;
    B[5 * cols + o] = dz;
    B[5 * cols + o + 2] = dx;
  };
  // d/dx = 2 d/dξ for a unit cube (x = (ξ + 1) / 2)
  for (let n = 0; n < 8; n++) {
    const [sa, sb, sc] = CORNERS[n];
    put(n, 2 * 0.125 * sa * (1 + b * sb) * (1 + c * sc), 2 * 0.125 * sb * (1 + a * sa) * (1 + c * sc), 2 * 0.125 * sc * (1 + a * sa) * (1 + b * sb));
  }
  if (bubbles) {
    put(8, 2 * -2 * a, 0, 0);
    put(9, 0, 2 * -2 * b, 0);
    put(10, 0, 0, 2 * -2 * c);
  }
  return B;
}

function solveDense(A: Float64Array, n: number, B: Float64Array, m: number): Float64Array {
  // Gaussian elimination with partial pivoting: returns A^-1 B (B is n x m).
  const a = Float64Array.from(A);
  const x = Float64Array.from(B);
  for (let k = 0; k < n; k++) {
    let p = k;
    for (let i = k + 1; i < n; i++) if (Math.abs(a[i * n + k]) > Math.abs(a[p * n + k])) p = i;
    if (p !== k) {
      for (let j = 0; j < n; j++) [a[k * n + j], a[p * n + j]] = [a[p * n + j], a[k * n + j]];
      for (let j = 0; j < m; j++) [x[k * m + j], x[p * m + j]] = [x[p * m + j], x[k * m + j]];
    }
    const piv = a[k * n + k];
    for (let i = k + 1; i < n; i++) {
      const f = a[i * n + k] / piv;
      if (f === 0) continue;
      for (let j = k; j < n; j++) a[i * n + j] -= f * a[k * n + j];
      for (let j = 0; j < m; j++) x[i * m + j] -= f * x[k * m + j];
    }
  }
  for (let k = n - 1; k >= 0; k--) {
    const piv = a[k * n + k];
    for (let j = 0; j < m; j++) {
      let s = x[k * m + j];
      for (let i = k + 1; i < n; i++) s -= a[k * n + i] * x[i * m + j];
      x[k * m + j] = s / piv;
    }
  }
  return x;
}

export type ElementType = 'hex8i' | 'hex8';

export interface ElementMatrices {
  /** 24 x 24 stiffness of a cube of side 1 with E = 1 (scale by E * h). */
  ke: Float64Array;
  /** Per corner c (node order), 6 x 24: stress at the corner for E = 1, h = 1 (scale by E / h). */
  corner: Float64Array;
}

/** The stiffness and stress-recovery matrices of one cube element. */
export function elementMatrices(nu: number, type: ElementType = 'hex8i'): ElementMatrices {
  const bubbles = type === 'hex8i';
  const n = bubbles ? 33 : 24;
  const D = dMatrix(nu);
  const K = new Float64Array(n * n);
  const g = 1 / Math.sqrt(3);
  const DB = new Float64Array(6 * n);
  for (const [a, b, c] of CORNERS) {
    const B = bMatrix(a * g, b * g, c * g, bubbles);
    DB.fill(0);
    for (let i = 0; i < 6; i++) for (let k = 0; k < 6; k++) {
      const d = D[i * 6 + k];
      if (d === 0) continue;
      for (let j = 0; j < n; j++) DB[i * n + j] += d * B[k * n + j];
    }
    // weight 1 per Gauss point, det J = (1/2)³
    for (let i = 0; i < n; i++) for (let k = 0; k < 6; k++) {
      const bki = B[k * n + i];
      if (bki === 0) continue;
      for (let j = 0; j < n; j++) K[i * n + j] += 0.125 * bki * DB[k * n + j];
    }
  }
  const ke = new Float64Array(576);
  let S: Float64Array | undefined; // 9 x 24: bubble amplitudes per unit nodal displacement
  if (bubbles) {
    const Kaa = new Float64Array(81);
    const Kau = new Float64Array(9 * 24);
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 9; j++) Kaa[i * 9 + j] = K[(24 + i) * n + 24 + j];
      for (let j = 0; j < 24; j++) Kau[i * 24 + j] = K[(24 + i) * n + j];
    }
    S = solveDense(Kaa, 9, Kau, 24);
    for (let i = 0; i < 216; i++) S[i] = -S[i];
    for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) {
      let s = K[i * n + j];
      for (let k = 0; k < 9; k++) s += K[i * n + 24 + k] * S[k * 24 + j];
      ke[i * 24 + j] = s;
    }
    // symmetrize round-off
    for (let i = 0; i < 24; i++) for (let j = i + 1; j < 24; j++) {
      const v = 0.5 * (ke[i * 24 + j] + ke[j * 24 + i]);
      ke[i * 24 + j] = v;
      ke[j * 24 + i] = v;
    }
  } else {
    ke.set(K);
  }
  const corner = new Float64Array(8 * 6 * 24);
  const strain = new Float64Array(6 * 24);
  for (let c = 0; c < 8; c++) {
    const [a, b, cc] = CORNERS[c];
    const B = bMatrix(a, b, cc, bubbles);
    strain.fill(0);
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) {
      let s = B[i * n + j];
      if (S) for (let k = 0; k < 9; k++) s += B[i * n + 24 + k] * S[k * 24 + j];
      strain[i * 24 + j] = s;
    }
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) {
      let s = 0;
      for (let k = 0; k < 6; k++) s += D[i * 6 + k] * strain[k * 24 + j];
      corner[c * 144 + i * 24 + j] = s;
    }
  }
  return { ke, corner };
}

// ---------------------------------------------------------------------------------------------
// Voxelization

export interface Voxels {
  nx: number;
  ny: number;
  nz: number;
  /** Voxel edge, mm. */
  h: number;
  /** Corner of voxel (0, 0, 0). */
  origin: Vec3;
  /** 1 where the voxel centre is inside the body; index i + nx * (j + ny * k). */
  solid: Uint8Array;
  count: number;
}

function meshBox(mesh: Mesh): [Vec3, Vec3] {
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  const t = mesh.tris;
  for (let i = 0; i < mesh.count * 9; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = t[i + k];
      if (v < lo[k]) lo[k] = v;
      if (v > hi[k]) hi[k] = v;
    }
  }
  return [lo, hi];
}

/** Absolute enclosed volume of a closed mesh, mm³. */
export function meshVolume(mesh: Mesh): number {
  let v = 0;
  const t = mesh.tris;
  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const ax = t[o], ay = t[o + 1], az = t[o + 2], bx = t[o + 3], by = t[o + 4], bz = t[o + 5], cx = t[o + 6], cy = t[o + 7], cz = t[o + 8];
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return Math.abs(v / 6);
}

/**
 * Fill a grid of cubes of side h with the inside of a closed mesh. A voxel is solid when its
 * centre is inside (non-zero winding number along a +z ray through the column).
 */
export function voxelize(mesh: Mesh, h: number): Voxels {
  const [lo, hi] = meshBox(mesh);
  // round, not ceil: n centres spread over the extent, so a wall of thickness t gets about t / h layers
  const dims = [0, 1, 2].map((k) => Math.max(1, Math.round((hi[k] - lo[k]) / h)));
  const [nx, ny, nz] = dims;
  const origin = [0, 1, 2].map((k) => lo[k] - (dims[k] * h - (hi[k] - lo[k])) / 2) as Vec3;
  const solid = new Uint8Array(nx * ny * nz);
  // tiny irrational offsets keep rays off triangle edges shared by two triangles
  const ex = h * 1.2345679e-5, ey = h * 2.7182818e-5;
  const cx = (i: number) => origin[0] + (i + 0.5) * h + ex;
  const cy = (j: number) => origin[1] + (j + 0.5) * h + ey;
  const t = mesh.tris;
  const cols = nx * ny;
  const counts = new Int32Array(cols + 1);
  const ranges = new Int32Array(mesh.count * 4);
  for (let f = 0; f < mesh.count; f++) {
    const o = f * 9;
    const x0 = Math.min(t[o], t[o + 3], t[o + 6]), x1 = Math.max(t[o], t[o + 3], t[o + 6]);
    const y0 = Math.min(t[o + 1], t[o + 4], t[o + 7]), y1 = Math.max(t[o + 1], t[o + 4], t[o + 7]);
    const i0 = Math.max(0, Math.ceil((x0 - origin[0] - ex) / h - 0.5)), i1 = Math.min(nx - 1, Math.floor((x1 - origin[0] - ex) / h - 0.5));
    const j0 = Math.max(0, Math.ceil((y0 - origin[1] - ey) / h - 0.5)), j1 = Math.min(ny - 1, Math.floor((y1 - origin[1] - ey) / h - 0.5));
    ranges[f * 4] = i0; ranges[f * 4 + 1] = i1; ranges[f * 4 + 2] = j0; ranges[f * 4 + 3] = j1;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) counts[j * nx + i + 1]++;
  }
  for (let c = 0; c < cols; c++) counts[c + 1] += counts[c];
  const zs = new Float64Array(counts[cols]);
  const sg = new Int8Array(counts[cols]);
  const fill = Int32Array.from(counts.subarray(0, cols));
  for (let f = 0; f < mesh.count; f++) {
    const o = f * 9;
    const ax = t[o], ay = t[o + 1], az = t[o + 2], bx = t[o + 3], by = t[o + 4], bz = t[o + 5], qx = t[o + 6], qy = t[o + 7], qz = t[o + 8];
    const det = (bx - ax) * (qy - ay) - (qx - ax) * (by - ay);
    if (det === 0) continue;
    for (let j = ranges[f * 4 + 2]; j <= ranges[f * 4 + 3]; j++) {
      const py = cy(j);
      for (let i = ranges[f * 4]; i <= ranges[f * 4 + 1]; i++) {
        const px = cx(i);
        const l1 = ((px - ax) * (qy - ay) - (qx - ax) * (py - ay)) / det;
        const l2 = ((bx - ax) * (py - ay) - (px - ax) * (by - ay)) / det;
        if (l1 < 0 || l2 < 0 || l1 + l2 > 1) continue;
        const c = j * nx + i;
        zs[fill[c]] = az + l1 * (bz - az) + l2 * (qz - az);
        // normal z > 0 (counter-clockwise seen from above): the ray leaves the solid there
        sg[fill[c]] = det > 0 ? -1 : 1;
        fill[c]++;
      }
    }
  }
  const idx: number[] = [];
  let count = 0;
  for (let c = 0; c < cols; c++) {
    const a = counts[c], b = fill[c];
    if (b === a) continue;
    idx.length = 0;
    for (let q = a; q < b; q++) idx.push(q);
    idx.sort((p, q) => zs[p] - zs[q]);
    let w = 0;
    let k = 0;
    const base = c;
    for (let q = 0; q < idx.length; q++) {
      const z = zs[idx[q]];
      const kEnd = Math.min(nz, Math.max(0, Math.ceil((z - origin[2]) / h - 0.5)));
      if (w !== 0) for (; k < kEnd; k++) {
        solid[base + cols * k] = 1;
        count++;
      }
      else k = Math.max(k, kEnd);
      w += sg[idx[q]];
    }
  }
  return { nx, ny, nz, h, origin, solid, count };
}

/** For each solid voxel, the shortest of the three solid runs through it (in voxels). Returns a low percentile: the thinnest wall. */
export function thinnestWall(v: Voxels, percentile = 0.03): number {
  const { nx, ny, nz, solid } = v;
  const run = new Float32Array(nx * ny * nz).fill(Infinity);
  const strides = [1, nx, nx * ny];
  const dims = [nx, ny, nz];
  for (let ax = 0; ax < 3; ax++) {
    const s = strides[ax], n = dims[ax];
    const o1 = (ax + 1) % 3, o2 = (ax + 2) % 3;
    for (let a = 0; a < dims[o1]; a++) for (let b = 0; b < dims[o2]; b++) {
      const base = a * strides[o1] + b * strides[o2];
      let start = -1;
      for (let i = 0; i <= n; i++) {
        const on = i < n && solid[base + i * s] === 1;
        if (on && start < 0) start = i;
        if (!on && start >= 0) {
          const len = i - start;
          for (let q = start; q < i; q++) if (len < run[base + q * s]) run[base + q * s] = len;
          start = -1;
        }
      }
    }
  }
  const vals: number[] = [];
  for (let e = 0; e < run.length; e++) if (solid[e]) vals.push(run[e]);
  if (!vals.length) return 0;
  vals.sort((a, b) => a - b);
  return vals[Math.min(vals.length - 1, Math.floor(vals.length * percentile))];
}

// ---------------------------------------------------------------------------------------------
// Boundary conditions

export type FaceName = 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+';

/**
 * A region of the surface. Fields combine (all given conditions must hold):
 * - face: the outer faces of the bounding box looking that way ("z-" = the bottom), within
 *   `depth` mm of the extreme (default: the outermost layer only);
 * - box: surface inside an axis-aligned box;
 * - point + radius: surface within radius of a point;
 * - point + radius + axis: the wall of a hole (or boss) of that radius around the axis line,
 *   as MeshAnalyze reports holes.
 */
export interface Selection {
  face?: FaceName;
  depth?: number;
  box?: { min: Vec3; max: Vec3 };
  point?: Vec3;
  radius?: number;
  axis?: Vec3;
  /** For supports: which displacement components are held, e.g. "z" for resting on a table. Default "xyz". */
  constrain?: string;
}

export interface Load extends Selection {
  /**
   * force: total force vector (N) spread over the region by area; pressure: MPa normal to the
   * surface (positive pushes in); bearing: a bolt or pin in a hole pushing with `force`, carried
   * by the half of the hole wall facing the force (cosine distribution); gravity: acceleration
   * `accel` in g on the whole body (its own weight, or a shock load).
   */
  type: 'force' | 'pressure' | 'bearing' | 'gravity';
  force?: Vec3;
  pressure?: number;
  accel?: Vec3;
}

export function describeSelection(s: Selection): string {
  const parts: string[] = [];
  if (s.face) parts.push(`face ${s.face}${s.depth ? ` (within ${s.depth} mm)` : ''}`);
  if (s.box) parts.push(`box (${s.box.min.join(', ')})–(${s.box.max.join(', ')})`);
  if (s.point && s.axis) parts.push(`hole wall r ${s.radius ?? '?'} around (${s.point.join(', ')}) along (${s.axis.join(', ')})`);
  else if (s.point) parts.push(`within ${s.radius ?? 0} of (${s.point.join(', ')})`);
  return parts.join(' and ') || 'everything';
}

// ---------------------------------------------------------------------------------------------
// The model: voxels -> elements, nodes, exposed faces

interface Model {
  vox: Voxels;
  /** Active elements: grid index. */
  elemGrid: Int32Array;
  /** 24 dof indices per element. */
  edof: Int32Array;
  /** grid node -> active node, or -1. */
  nodeIndex: Int32Array;
  /** active node -> grid node. */
  nodeGrid: Int32Array;
  nn: number;
  /** Exposed faces: element (active index), direction 0..5 (x-, x+, y-, y+, z-, z+). */
  faceElem: Int32Array;
  faceDir: Uint8Array;
}

const LOCAL = CORNERS.map((c) => c.map((s) => (s + 1) / 2) as Vec3);
/** Local node ids on each face direction. */
const FACE_NODES: number[][] = [0, 1, 2, 3, 4, 5].map((d) => {
  const ax = d >> 1, side = d & 1;
  return LOCAL.map((l, n) => (l[ax] === side ? n : -1)).filter((n) => n >= 0);
});
const DIRS: Vec3[] = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];

function gridNode(v: Voxels, i: number, j: number, k: number): number {
  return i + (v.nx + 1) * (j + (v.ny + 1) * k);
}

function buildModel(vox: Voxels): Model {
  const { nx, ny, nz, solid } = vox;
  let ne = 0;
  for (let e = 0; e < solid.length; e++) if (solid[e]) ne++;
  const elemGrid = new Int32Array(ne);
  const nodeIndex = new Int32Array((nx + 1) * (ny + 1) * (nz + 1)).fill(-1);
  const nodes: number[] = [];
  let at = 0;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const e = i + nx * (j + ny * k);
    if (!solid[e]) continue;
    elemGrid[at++] = e;
  }
  const edof = new Int32Array(ne * 24);
  for (let a = 0; a < ne; a++) {
    const e = elemGrid[a];
    const i = e % nx, j = Math.floor(e / nx) % ny, k = Math.floor(e / (nx * ny));
    for (let c = 0; c < 8; c++) {
      const l = LOCAL[c];
      const g = gridNode(vox, i + l[0], j + l[1], k + l[2]);
      let id = nodeIndex[g];
      if (id < 0) {
        id = nodes.length;
        nodeIndex[g] = id;
        nodes.push(g);
      }
      edof[a * 24 + c * 3] = id * 3;
      edof[a * 24 + c * 3 + 1] = id * 3 + 1;
      edof[a * 24 + c * 3 + 2] = id * 3 + 2;
    }
  }
  const fe: number[] = [], fd: number[] = [];
  for (let a = 0; a < ne; a++) {
    const e = elemGrid[a];
    const i = e % nx, j = Math.floor(e / nx) % ny, k = Math.floor(e / (nx * ny));
    const nb = [i > 0 && solid[e - 1], i < nx - 1 && solid[e + 1], j > 0 && solid[e - nx], j < ny - 1 && solid[e + nx], k > 0 && solid[e - nx * ny], k < nz - 1 && solid[e + nx * ny]];
    for (let d = 0; d < 6; d++) if (!nb[d]) {
      fe.push(a);
      fd.push(d);
    }
  }
  return { vox, elemGrid, edof, nodeIndex, nodeGrid: Int32Array.from(nodes), nn: nodes.length, faceElem: Int32Array.from(fe), faceDir: Uint8Array.from(fd) };
}

function nodePos(m: Model, id: number): Vec3 {
  const v = m.vox;
  const g = m.nodeGrid[id];
  const i = g % (v.nx + 1), j = Math.floor(g / (v.nx + 1)) % (v.ny + 1), k = Math.floor(g / ((v.nx + 1) * (v.ny + 1)));
  return [v.origin[0] + i * v.h, v.origin[1] + j * v.h, v.origin[2] + k * v.h];
}

function elemCentre(m: Model, a: number): Vec3 {
  const v = m.vox;
  const e = m.elemGrid[a];
  const i = e % v.nx, j = Math.floor(e / v.nx) % v.ny, k = Math.floor(e / (v.nx * v.ny));
  return [v.origin[0] + (i + 0.5) * v.h, v.origin[1] + (j + 0.5) * v.h, v.origin[2] + (k + 0.5) * v.h];
}

function faceCentre(m: Model, f: number): Vec3 {
  const c = elemCentre(m, m.faceElem[f]);
  const d = DIRS[m.faceDir[f]];
  const h = m.vox.h / 2;
  return [c[0] + d[0] * h, c[1] + d[1] * h, c[2] + d[2] * h];
}

function faceNodeIds(m: Model, f: number): number[] {
  const a = m.faceElem[f];
  return FACE_NODES[m.faceDir[f]].map((c) => m.edof[a * 24 + c * 3] / 3);
}

const norm = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Exposed faces in a selection, plus a node fallback for point selections smaller than a voxel. */
function selectFaces(m: Model, s: Selection): { faces: number[]; nodes: number[] } {
  const h = m.vox.h;
  const faces: number[] = [];
  let ext = 0, faceAx = -1, faceDir = -1;
  if (s.face) {
    faceAx = 'xyz'.indexOf(s.face[0]);
    const plus = s.face[1] === '+';
    faceDir = faceAx * 2 + (plus ? 1 : 0);
    ext = plus ? -Infinity : Infinity;
    for (let f = 0; f < m.faceDir.length; f++) {
      if (m.faceDir[f] !== faceDir) continue;
      const c = faceCentre(m, f)[faceAx];
      ext = plus ? Math.max(ext, c) : Math.min(ext, c);
    }
  }
  const axis = s.axis ? norm(s.axis) : undefined;
  const depth = Math.max(s.depth ?? 0, 0.5 * h);
  for (let f = 0; f < m.faceDir.length; f++) {
    const c = faceCentre(m, f);
    if (s.face && (m.faceDir[f] !== faceDir || Math.abs(c[faceAx] - ext) > depth)) continue;
    if (s.box) {
      const t = 0.5 * h;
      if (c[0] < s.box.min[0] - t || c[1] < s.box.min[1] - t || c[2] < s.box.min[2] - t || c[0] > s.box.max[0] + t || c[1] > s.box.max[1] + t || c[2] > s.box.max[2] + t) continue;
    }
    if (s.point) {
      const d: Vec3 = [c[0] - s.point[0], c[1] - s.point[1], c[2] - s.point[2]];
      const r = s.radius ?? 0;
      if (axis) {
        if (Math.abs(dot(DIRS[m.faceDir[f]], axis)) > 0.5) continue; // hole wall only
        const along = dot(d, axis);
        const radial = Math.hypot(d[0] - along * axis[0], d[1] - along * axis[1], d[2] - along * axis[2]);
        if (radial > r + 0.75 * h) continue;
      } else if (Math.hypot(d[0], d[1], d[2]) > r + 0.5 * h) continue;
    }
    faces.push(f);
  }
  const nodes = new Set<number>();
  for (const f of faces) for (const n of faceNodeIds(m, f)) nodes.add(n);
  if (!faces.length && s.point && !s.axis && !s.face && !s.box) {
    // a point smaller than a voxel: the nearest surface node
    let best = -1, bd = Infinity;
    for (let f = 0; f < m.faceDir.length; f++) for (const n of faceNodeIds(m, f)) {
      const p = nodePos(m, n);
      const d = Math.hypot(p[0] - s.point[0], p[1] - s.point[1], p[2] - s.point[2]);
      if (d < bd) {
        bd = d;
        best = n;
      }
    }
    if (best >= 0) nodes.add(best);
  }
  return { faces, nodes: [...nodes] };
}

// ---------------------------------------------------------------------------------------------
// Multigrid levels and the solver

interface Level {
  ne: number;
  nn: number;
  /** dof indices, 24 per element */
  edof: Int32Array;
  /** Finest level: element stiffness multiplier E * h (the matrix is ke for every element). */
  w: Float64Array;
  /** Coarser levels: the distinct element matrices (Galerkin products), and which one each element uses. */
  mats: Float64Array[];
  mid: Int32Array;
  fixed: Uint8Array;
  invDiag: Float64Array;
  // grid
  gx: number;
  gy: number;
  gz: number;
  elemGrid: Int32Array;
  nodeIndex: Int32Array;
  nodeGrid: Int32Array;
  /** Prolongation from the next coarser level: 8 (coarse node, weight) per node of this level. */
  pIdx?: Int32Array;
  pW?: Float64Array;
  /** Dense Cholesky factor (coarsest level). */
  chol?: Float64Array;
  // work vectors
  x: Float64Array;
  b: Float64Array;
  r: Float64Array;
  t: Float64Array;
  d: Float64Array;
  /** Estimated largest eigenvalue of D^-1 A. */
  lambda: number;
}

type Kernel = (x: Float64Array, y: Float64Array, edof: Int32Array, w: Float64Array, ne: number) => void;
const kernels = new WeakMap<Float64Array, Kernel>();

/**
 * y = sum over elements of w_e Ke u_e. The 24 x 24 matrix is the same for every element, so the
 * loop is generated once per analysis with the matrix entries as constants: about twice as fast
 * in V8 as the loop over a matrix array.
 */
function kernelFor(ke: Float64Array): Kernel {
  let k = kernels.get(ke);
  if (k) return k;
  let body = 'y.fill(0);\nfor (let e = 0; e < ne; e++) {\nconst o = e * 24; const s = w[e];\n';
  for (let j = 0; j < 24; j++) body += `const u${j} = x[edof[o + ${j}]];\n`;
  for (let i = 0; i < 24; i++) {
    const terms: string[] = [];
    for (let j = 0; j < 24; j++) {
      const v = ke[i * 24 + j];
      if (Math.abs(v) > 1e-15) terms.push(`${v.toPrecision(17)} * u${j}`);
    }
    body += `y[edof[o + ${i}]] += s * (${terms.join(' + ') || '0'});\n`;
  }
  body += '}';
  k = new Function('x', 'y', 'edof', 'w', 'ne', body) as Kernel;
  kernels.set(ke, k);
  return k;
}

function matvec(L: Level, ke: Float64Array, x: Float64Array, y: Float64Array): void {
  if (L.mats.length === 0) kernelFor(ke)(x, y, L.edof, L.w, L.ne);
  else {
    y.fill(0);
    const ue = new Float64Array(24);
    const { edof, mats, mid, ne } = L;
    for (let e = 0; e < ne; e++) {
      const o = e * 24;
      const M = mats[mid[e]];
      for (let i = 0; i < 24; i++) ue[i] = x[edof[o + i]];
      for (let i = 0; i < 24; i++) {
        let acc = 0;
        const r = i * 24;
        for (let j = 0; j < 24; j++) acc += M[r + j] * ue[j];
        y[edof[o + i]] += acc;
      }
    }
  }
  const f = L.fixed;
  for (let i = 0; i < f.length; i++) if (f[i]) y[i] = 0;
}

/** Element e's stiffness entry (i, j) on a level. */
function entry(L: Level, ke: Float64Array, e: number, i: number, j: number): number {
  return L.mats.length ? L.mats[L.mid[e]][i * 24 + j] : L.w[e] * ke[i * 24 + j];
}

function diagonal(L: Level, ke: Float64Array): void {
  const d = new Float64Array(L.nn * 3);
  for (let e = 0; e < L.ne; e++) for (let i = 0; i < 24; i++) d[L.edof[e * 24 + i]] += entry(L, ke, e, i, i);
  L.invDiag = new Float64Array(L.nn * 3);
  for (let i = 0; i < d.length; i++) L.invDiag[i] = L.fixed[i] || d[i] <= 0 ? 0 : 1 / d[i];
}

/** Trilinear weights from a coarse element's 8 corners to the 8 nodes of each of its 8 children: [child][child node][corner]. */
const OCTANT_Q: number[][][] = LOCAL.map((oct) =>
  LOCAL.map((a) => {
    const t = [0, 1, 2].map((k) => (oct[k] + a[k]) / 2);
    return LOCAL.map((b) => (b[0] ? t[0] : 1 - t[0]) * (b[1] ? t[1] : 1 - t[1]) * (b[2] ? t[2] : 1 - t[2]));
  }),
);

function makeLevel(gx: number, gy: number, gz: number, elemGrid: Int32Array, w: Float64Array): Level {
  const ne = elemGrid.length;
  const nodeIndex = new Int32Array((gx + 1) * (gy + 1) * (gz + 1)).fill(-1);
  const nodes: number[] = [];
  const edof = new Int32Array(ne * 24);
  for (let a = 0; a < ne; a++) {
    const e = elemGrid[a];
    const i = e % gx, j = Math.floor(e / gx) % gy, k = Math.floor(e / (gx * gy));
    for (let c = 0; c < 8; c++) {
      const l = LOCAL[c];
      const g = i + l[0] + (gx + 1) * (j + l[1] + (gy + 1) * (k + l[2]));
      let id = nodeIndex[g];
      if (id < 0) {
        id = nodes.length;
        nodeIndex[g] = id;
        nodes.push(g);
      }
      for (let q = 0; q < 3; q++) edof[a * 24 + c * 3 + q] = id * 3 + q;
    }
  }
  const nn = nodes.length;
  return {
    ne, nn, edof, w, mats: [], mid: new Int32Array(0), fixed: new Uint8Array(nn * 3), invDiag: new Float64Array(0), gx, gy, gz, elemGrid, nodeIndex, nodeGrid: Int32Array.from(nodes),
    x: new Float64Array(nn * 3), b: new Float64Array(nn * 3), r: new Float64Array(nn * 3), t: new Float64Array(nn * 3), d: new Float64Array(nn * 3), lambda: 2,
  };
}

/**
 * The next coarser level: 2 x 2 x 2 blocks of elements. Its element matrices are Galerkin
 * products (the sum over the solid children of Qᵀ K_child Q, with Q the trilinear interpolation
 * and held fine dofs removed), so the coarse grid is exactly Pᵀ A P: thin walls and plates keep
 * their true bending stiffness on every level, which keeps the iteration count low.
 */
function coarsen(fine: Level, ke: Float64Array): Level {
  const gx = Math.ceil(fine.gx / 2), gy = Math.ceil(fine.gy / 2), gz = Math.ceil(fine.gz / 2);
  const fineAt = new Int32Array(fine.gx * fine.gy * fine.gz).fill(-1);
  for (let a = 0; a < fine.ne; a++) fineAt[fine.elemGrid[a]] = a;
  const has = new Uint8Array(gx * gy * gz);
  for (let a = 0; a < fine.ne; a++) {
    const e = fine.elemGrid[a];
    const i = e % fine.gx, j = Math.floor(e / fine.gx) % fine.gy, k = Math.floor(e / (fine.gx * fine.gy));
    has[(i >> 1) + gx * ((j >> 1) + gy * (k >> 1))] = 1;
  }
  const list: number[] = [];
  for (let e = 0; e < has.length; e++) if (has[e]) list.push(e);
  const elemGrid = Int32Array.from(list);
  const c = makeLevel(gx, gy, gz, elemGrid, new Float64Array(0));
  const mats: Float64Array[] = [];
  const mid = new Int32Array(c.ne);
  const cache = new Map<string, number>();
  const T = new Float64Array(576);
  const fineMat = (a: number): Float64Array => {
    if (fine.mats.length) return fine.mats[fine.mid[a]];
    const m = new Float64Array(576);
    for (let q = 0; q < 576; q++) m[q] = fine.w[a] * ke[q];
    return m;
  };
  const fineKey = (a: number) => (fine.mats.length ? fine.mid[a] : fine.w[a]);
  const kids: number[] = new Array(8);
  for (let ce = 0; ce < c.ne; ce++) {
    const e = elemGrid[ce];
    const I = e % gx, J = Math.floor(e / gx) % gy, K = Math.floor(e / (gx * gy));
    let held = false;
    for (let oc = 0; oc < 8; oc++) {
      const o = LOCAL[oc];
      const fi = 2 * I + o[0], fj = 2 * J + o[1], fk = 2 * K + o[2];
      const a = fi < fine.gx && fj < fine.gy && fk < fine.gz ? fineAt[fi + fine.gx * (fj + fine.gy * fk)] : -1;
      kids[oc] = a;
      if (a >= 0 && !held) for (let q = 0; q < 24; q++) if (fine.fixed[fine.edof[a * 24 + q]]) {
        held = true;
        break;
      }
    }
    const key = held ? '' : kids.map((a) => (a < 0 ? '-' : fineKey(a))).join(',');
    const hit = held ? undefined : cache.get(key);
    if (hit !== undefined) {
      mid[ce] = hit;
      continue;
    }
    const R = new Float64Array(576);
    for (let oc = 0; oc < 8; oc++) {
      const a = kids[oc];
      if (a < 0) continue;
      const M = fineMat(a);
      const Q = OCTANT_Q[oc];
      const z = (n: number, comp: number) => (fine.fixed[fine.edof[a * 24 + n * 3 + comp]] ? 0 : 1);
      // T = M (Q ⊗ I) with held child dofs removed
      T.fill(0);
      for (let r = 0; r < 24; r++) for (let cn = 0; cn < 8; cn++) for (let j = 0; j < 3; j++) {
        if (!z(cn, j)) continue;
        const m = M[r * 24 + cn * 3 + j];
        if (m === 0) continue;
        for (let bn = 0; bn < 8; bn++) T[r * 24 + bn * 3 + j] += m * Q[cn][bn];
      }
      // R += (Q ⊗ I)ᵀ T
      for (let an = 0; an < 8; an++) for (let i = 0; i < 3; i++) {
        if (!z(an, i)) continue;
        const row = (an * 3 + i) * 24;
        for (let bn = 0; bn < 8; bn++) {
          const q = Q[an][bn];
          if (q === 0) continue;
          const out = (bn * 3 + i) * 24;
          for (let col = 0; col < 24; col++) R[out + col] += q * T[row + col];
        }
      }
    }
    mid[ce] = mats.length;
    mats.push(R);
    if (!held) cache.set(key, mid[ce]);
  }
  c.mats = mats;
  c.mid = mid;
  // prolongation: trilinear from coarse nodes to each fine node
  const pIdx = new Int32Array(fine.nn * 8).fill(-1);
  const pW = new Float64Array(fine.nn * 8);
  const fx = fine.gx + 1, fy = fine.gy + 1;
  for (let n = 0; n < fine.nn; n++) {
    const g = fine.nodeGrid[n];
    const I = g % fx, J = Math.floor(g / fx) % fy, K = Math.floor(g / (fx * fy));
    const ax = I & 1 ? [[(I - 1) >> 1, 0.5], [(I + 1) >> 1, 0.5]] : [[I >> 1, 1]];
    const ay = J & 1 ? [[(J - 1) >> 1, 0.5], [(J + 1) >> 1, 0.5]] : [[J >> 1, 1]];
    const az = K & 1 ? [[(K - 1) >> 1, 0.5], [(K + 1) >> 1, 0.5]] : [[K >> 1, 1]];
    let q = 0;
    for (const [ci, wi] of ax) for (const [cj, wj] of ay) for (const [ck, wk] of az) {
      const id = c.nodeIndex[ci + (gx + 1) * (cj + (gy + 1) * ck)];
      if (id < 0) continue;
      pIdx[n * 8 + q] = id;
      pW[n * 8 + q] = wi * wj * wk;
      q++;
    }
  }
  fine.pIdx = pIdx;
  fine.pW = pW;
  // a coarse dof is held if it interpolates onto any held fine dof
  for (let n = 0; n < fine.nn; n++) for (let d = 0; d < 3; d++) {
    if (!fine.fixed[n * 3 + d]) continue;
    for (let q = 0; q < 8; q++) {
      const id = pIdx[n * 8 + q];
      if (id >= 0) c.fixed[id * 3 + d] = 1;
    }
  }
  return c;
}

function factorCoarsest(L: Level, ke: Float64Array): void {
  const n = L.nn * 3;
  const A = new Float64Array(n * n);
  for (let e = 0; e < L.ne; e++) {
    const o = e * 24;
    for (let i = 0; i < 24; i++) {
      const di = L.edof[o + i];
      if (L.fixed[di]) continue;
      for (let j = 0; j < 24; j++) {
        const dj = L.edof[o + j];
        if (L.fixed[dj]) continue;
        A[di * n + dj] += entry(L, ke, e, i, j);
      }
    }
  }
  let maxd = 0;
  for (let i = 0; i < n; i++) maxd = Math.max(maxd, A[i * n + i]);
  for (let i = 0; i < n; i++) if (L.fixed[i]) A[i * n + i] = 1;
  // Cholesky (lower), in place; a pivot that vanishes (a free rigid-body mode) is regularized
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k];
    if (!(d > maxd * 1e-10)) d = maxd * 1e-6;
    const ljj = Math.sqrt(d);
    A[j * n + j] = ljj;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      const ri = i * n, rj = j * n;
      for (let k = 0; k < j; k++) s -= A[ri + k] * A[rj + k];
      A[i * n + j] = s / ljj;
    }
  }
  L.chol = A;
}

function cholSolve(L: Level, b: Float64Array, x: Float64Array): void {
  const A = L.chol!;
  const n = L.nn * 3;
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= A[i * n + k] * x[k];
    x[i] = s / A[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = x[i];
    for (let k = i + 1; k < n; k++) s -= A[k * n + i] * x[k];
    x[i] = s / A[i * n + i];
  }
  for (let i = 0; i < n; i++) if (L.fixed[i]) x[i] = 0;
}

/** Smoother settings (exported for benchmarking): Chebyshev degree and the low end of its range as a fraction of the top. */
export const solverTuning = { degree: 2, ratio: 0.2, safety: 1.25 };

/** Largest eigenvalue of D^-1 A on a level, by power iteration (a little over, to be safe). */
function estimateLambda(L: Level, ke: Float64Array): void {
  const n = L.nn * 3;
  const v = L.x, w = L.t;
  for (let i = 0; i < n; i++) v[i] = L.fixed[i] ? 0 : 1 + 0.37 * Math.sin(i * 1.7);
  let lam = 1;
  for (let k = 0; k < 10; k++) {
    matvec(L, ke, v, w);
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) {
      w[i] *= L.invDiag[i];
      num += w[i] * w[i];
      den += w[i] * v[i];
    }
    lam = den > 0 ? num / den : lam;
    const s = 1 / Math.sqrt(num || 1);
    for (let i = 0; i < n; i++) v[i] = w[i] * s;
  }
  L.lambda = lam * solverTuning.safety;
  v.fill(0);
  w.fill(0);
}

/**
 * Chebyshev smoothing of A x = b on a level, from the current x (zero when `zero`). The same
 * polynomial before and after the coarse correction keeps the V-cycle symmetric, as CG needs.
 */
function smooth(L: Level, ke: Float64Array, b: Float64Array, x: Float64Array, zero: boolean): void {
  const n = L.nn * 3;
  const r = L.r, d = L.d, t = L.t, inv = L.invDiag;
  const hi = L.lambda, lo = hi * solverTuning.ratio;
  const theta = (hi + lo) / 2, delta = (hi - lo) / 2, sigma = theta / delta;
  let rho = 1 / sigma;
  if (zero) r.set(b);
  else {
    matvec(L, ke, x, t);
    for (let i = 0; i < n; i++) r[i] = b[i] - t[i];
  }
  for (let i = 0; i < n; i++) d[i] = (inv[i] * r[i]) / theta;
  const deg = solverTuning.degree;
  for (let k = 1; k <= deg; k++) {
    for (let i = 0; i < n; i++) x[i] = (zero && k === 1 ? 0 : x[i]) + d[i];
    if (k === deg) break;
    matvec(L, ke, d, t);
    const rn = 1 / (2 * sigma - rho);
    for (let i = 0; i < n; i++) {
      r[i] -= t[i];
      d[i] = rn * rho * d[i] + ((2 * rn) / delta) * inv[i] * r[i];
    }
    rho = rn;
  }
}

/** One symmetric V-cycle: x = M^-1 b on level l. */
function vcycle(levels: Level[], l: number, ke: Float64Array, b: Float64Array, x: Float64Array): void {
  const L = levels[l];
  if (L.chol) {
    cholSolve(L, b, x);
    return;
  }
  const n = L.nn * 3;
  const r = L.r, t = L.t;
  smooth(L, ke, b, x, true);
  matvec(L, ke, x, t);
  for (let i = 0; i < n; i++) r[i] = b[i] - t[i];
  const C = levels[l + 1];
  const pIdx = L.pIdx!, pW = L.pW!;
  C.b.fill(0);
  for (let nd = 0; nd < L.nn; nd++) for (let q = 0; q < 8; q++) {
    const id = pIdx[nd * 8 + q];
    if (id < 0) break;
    const w = pW[nd * 8 + q];
    C.b[id * 3] += w * r[nd * 3];
    C.b[id * 3 + 1] += w * r[nd * 3 + 1];
    C.b[id * 3 + 2] += w * r[nd * 3 + 2];
  }
  for (let i = 0; i < C.nn * 3; i++) if (C.fixed[i]) C.b[i] = 0;
  vcycle(levels, l + 1, ke, C.b, C.x);
  for (let nd = 0; nd < L.nn; nd++) for (let q = 0; q < 8; q++) {
    const id = pIdx[nd * 8 + q];
    if (id < 0) break;
    const w = pW[nd * 8 + q];
    x[nd * 3] += w * C.x[id * 3];
    x[nd * 3 + 1] += w * C.x[id * 3 + 1];
    x[nd * 3 + 2] += w * C.x[id * 3 + 2];
  }
  for (let i = 0; i < n; i++) if (L.fixed[i]) x[i] = 0;
  smooth(L, ke, b, x, false);
}

// ---------------------------------------------------------------------------------------------
// Running an analysis

/** CadSimulate's resolutions: target voxel count, and the cap the thin-wall refinement may grow to. */
export const RESOLUTION = { draft: [20000, 50000], normal: [60000, 150000], fine: [200000, 250000] } as const;

export interface FeaOptions {
  material: Material;
  fixed: Selection[];
  loads: Load[];
  /** Voxel edge in mm; chosen from targetElements when absent. */
  voxelSize?: number;
  /** Default 60 000. */
  targetElements?: number;
  /** Default 250 000. */
  maxElements?: number;
  /** Refine (within maxElements) until this many elements span the thinnest wall. Default 4. */
  minWallElements?: number;
  element?: ElementType;
  /** Relative residual. Default 1e-6. */
  tolerance?: number;
  maxIterations?: number;
  /** Build (layer stacking) direction of a printed part: stress across layers is checked against strength × layerFactor. */
  layerAxis?: 'x' | 'y' | 'z';
}

export interface Located {
  value: number;
  at: Vec3;
}

export interface FeaResult {
  material: Material;
  element: ElementType;
  voxelSize: number;
  elements: number;
  nodes: number;
  dofs: number;
  /** Elements through the thinnest wall (a low percentile of the shortest solid run through each voxel). */
  wallElements: number;
  /** mm³ of the voxel model, and of the mesh, for comparison. */
  volume: number;
  meshVolume: number;
  /** kg */
  mass: number;
  maxDisplacement: Located & { vector: Vec3 };
  /** Highest nodal von Mises stress anywhere (includes singular points at support edges and sharp inner corners). */
  peak: Located;
  /**
   * The design stress: the highest nodal von Mises stress away from the edges of supports and
   * load patches (where a rigid support or a patch load makes the stress singular). Used for the
   * safety factor. Measured accuracy: exact for a beam surface in bending; about ±15% at a
   * curved notch such as a hole, because the voxel staircase alternates high corners and
   * shielded flats (docs/fea-validation.md).
   */
  design: Located;
  /**
   * The level that at least three neighbouring surface nodes of the design-stress spot also
   * reach. Much lower than the design stress means the peak is a one-voxel spike (a sharp inner
   * corner, a staircase step): refine, or round the corner.
   */
  surroundings: number;
  /** 99th percentile of nodal von Mises away from support and load edges (for reference: it misses local concentrations). */
  percentile99: number;
  /** For printed parts with a layer axis: highest tension across layers (away from support edges). */
  layerTension?: Located;
  /** The governing safety factor (the lower of strength / design stress and, if checked, layer strength / layer tension). */
  safetyFactor: number;
  /** Strength / raw peak (including support edges): a pessimistic bound, not a design value. */
  safetyFactorPeak: number;
  governing: 'von Mises' | 'layer adhesion';
  /** Largest stress component at the weakest spot, e.g. "tension along x". */
  dominant: string;
  /** Region where stress is ≥ 80% of the design stress, near its location. */
  hotRegion: [Vec3, Vec3];
  applied: Vec3;
  /** Load carried by the supports (N): equals the applied load when the solve is in equilibrium. */
  reaction: Vec3;
  /** |applied − reaction| / |applied|: should be tiny. */
  imbalance: number;
  /** Share of the applied load put on held nodes (it goes straight into the support). */
  loadOnSupport: number;
  iterations: number;
  residual: number;
  converged: boolean;
  timeMs: { voxelize: number; setup: number; solve: number; total: number };
  warnings: string[];
  /** Per node: von Mises (MPa). */
  nodeVM: Float64Array;
  /** Per node: 6 stress components xx yy zz xy yz zx. */
  nodeStress: Float64Array;
  /** Per node: displacement. */
  displacement: Float64Array;
  /** Per node: 1 where any component is held. */
  held: Uint8Array;
  /** Per node: 1 where a surface load (force, pressure, bearing) acts. */
  loaded: Uint8Array;
  /** Internal: for mapping values onto the surface. */
  model: Model;
}

/** Pick the voxel edge: from the target element count, then finer if the thinnest wall is under minWall elements (within the cap). */
export function chooseVoxels(mesh: Mesh, opts: { voxelSize?: number; targetElements?: number; maxElements?: number; minWallElements?: number }): { vox: Voxels; wall: number; warnings: string[] } {
  const warnings: string[] = [];
  const target = opts.targetElements ?? 60000;
  const cap = Math.max(target, opts.maxElements ?? 250000);
  const minWall = opts.minWallElements ?? 4;
  const [lo, hi] = meshBox(mesh);
  const size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const box = Math.max(size[0], 1e-9) * Math.max(size[1], 1e-9) * Math.max(size[2], 1e-9);
  // the grid itself (one byte per cell, an int per node) must stay a sensible size
  const gridCap = 16e6;
  const minH = Math.cbrt(box / gridCap);
  if (opts.voxelSize) {
    const h = Math.max(opts.voxelSize, minH);
    if (h > opts.voxelSize) warnings.push(`Voxel size raised to ${h.toFixed(3)} mm to keep the grid under ${gridCap / 1e6} M cells.`);
    const vox = voxelize(mesh, h);
    return { vox, wall: thinnestWall(vox), warnings };
  }
  const vol = meshVolume(mesh) || box;
  let h = Math.max(minH, Math.cbrt(vol / target));
  let vox = voxelize(mesh, h);
  if (vox.count > 0 && Math.abs(vox.count / target - 1) > 0.25) {
    h = Math.max(minH, h * Math.cbrt(vox.count / target));
    vox = voxelize(mesh, h);
  }
  let wall = thinnestWall(vox);
  if (wall < minWall && vox.count > 0) {
    const want = h * (wall / minWall);
    const est = vox.count * (h / want) ** 3;
    const h2 = Math.max(minH, est <= cap ? want : h * Math.cbrt(vox.count / cap));
    if (h2 < h * 0.97) {
      h = h2;
      vox = voxelize(mesh, h);
      wall = thinnestWall(vox);
    }
  }
  if (wall < minWall) warnings.push(`Only ${wall} element${wall === 1 ? '' : 's'} through the thinnest wall (at the ${(cap / 1000).toFixed(0)}k element cap): stresses in thin walls are less accurate; check with a finer voxelSize on the critical region or a hand calculation.`);
  return { vox, wall, warnings };
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = Float64Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
}

function vonMises(s: Float64Array, o: number): number {
  const a = s[o], b = s[o + 1], c = s[o + 2];
  return Math.sqrt(0.5 * ((a - b) ** 2 + (b - c) ** 2 + (c - a) ** 2) + 3 * (s[o + 3] ** 2 + s[o + 4] ** 2 + s[o + 5] ** 2));
}

/** Keep only the voxels face-connected to a support. Returns how many were dropped. */
function keepSupported(vox: Voxels, held: (e: number) => boolean): number {
  const { nx, ny, nz, solid } = vox;
  const label = new Int32Array(solid.length).fill(-1);
  const stack: number[] = [];
  let dropped = 0;
  let comp = 0;
  const comps: { cells: number[]; held: boolean }[] = [];
  for (let s = 0; s < solid.length; s++) {
    if (!solid[s] || label[s] >= 0) continue;
    const cells: number[] = [];
    let isHeld = false;
    label[s] = comp;
    stack.push(s);
    while (stack.length) {
      const e = stack.pop()!;
      cells.push(e);
      if (!isHeld && held(e)) isHeld = true;
      const i = e % nx, j = Math.floor(e / nx) % ny, k = Math.floor(e / (nx * ny));
      const nb = [i > 0 ? e - 1 : -1, i < nx - 1 ? e + 1 : -1, j > 0 ? e - nx : -1, j < ny - 1 ? e + nx : -1, k > 0 ? e - nx * ny : -1, k < nz - 1 ? e + nx * ny : -1];
      for (const q of nb) if (q >= 0 && solid[q] && label[q] < 0) {
        label[q] = comp;
        stack.push(q);
      }
    }
    comps.push({ cells, held: isHeld });
    comp++;
  }
  for (const c of comps) if (!c.held) {
    for (const e of c.cells) solid[e] = 0;
    dropped += c.cells.length;
    vox.count -= c.cells.length;
  }
  return dropped;
}

/** Run a linear static analysis of a closed mesh. Throws Error with a readable message on bad input. */
export function analyze(mesh: Mesh, opts: FeaOptions): FeaResult {
  const t0 = performance.now();
  const mat = opts.material;
  const warnings: string[] = [];
  const chosen = chooseVoxels(mesh, opts);
  warnings.push(...chosen.warnings);
  const vox = chosen.vox;
  if (vox.count === 0) throw new Error('The body voxelized to nothing: is the mesh closed, and is the voxel size smaller than the part?');
  const t1 = performance.now();
  const h = vox.h;

  // supports, on the full voxel model
  let model = buildModel(vox);
  const fixedSel = opts.fixed.map((s) => selectFaces(model, s));
  if (!opts.fixed.length) throw new Error('No supports: give at least one fixed region (a face, a box, a hole) or the part is free to fly away.');
  fixedSel.forEach((sel, i) => {
    if (!sel.nodes.length) throw new Error(`Support ${i + 1} (${describeSelection(opts.fixed[i])}) touches no surface of the part. Check the coordinates against the part's bounding box.`);
  });
  const heldGrid = new Set<number>();
  for (const sel of fixedSel) for (const n of sel.nodes) heldGrid.add(model.nodeGrid[n]);
  const dropped = keepSupported(vox, (e) => {
    const i = e % vox.nx, j = Math.floor(e / vox.nx) % vox.ny, k = Math.floor(e / (vox.nx * vox.ny));
    for (const l of LOCAL) if (heldGrid.has(gridNode(vox, i + l[0], j + l[1], k + l[2]))) return true;
    return false;
  });
  if (dropped) {
    warnings.push(`${dropped} voxels (${((dropped / (dropped + vox.count)) * 100).toFixed(1)}%) are in pieces not connected to any support and were left out.`);
    model = buildModel(vox);
  }
  const ne = model.elemGrid.length;
  const nn = model.nn;
  const ndof = nn * 3;

  // held dofs
  const fixed = new Uint8Array(ndof);
  opts.fixed.forEach((s) => {
    const sel = selectFaces(model, s);
    const comps = (s.constrain ?? 'xyz').toLowerCase();
    for (const n of sel.nodes) for (let d = 0; d < 3; d++) if (comps.includes('xyz'[d])) fixed[n * 3 + d] = 1;
  });
  let heldCount = 0;
  for (let i = 0; i < ndof; i++) heldCount += fixed[i];
  if (heldCount < 6) warnings.push('Very few held nodes: the part may be free to slide or rotate (a mechanism). Hold a face or a hole, not a point.');

  // loads
  const f = new Float64Array(ndof);
  const applied: Vec3 = [0, 0, 0];
  const surfaceLoaded = new Uint8Array(nn);
  const add = (n: number, v: Vec3, s: number) => {
    f[n * 3] += v[0] * s;
    f[n * 3 + 1] += v[1] * s;
    f[n * 3 + 2] += v[2] * s;
  };
  const elemVol = h * h * h;
  opts.loads.forEach((ld, li) => {
    const name = `Load ${li + 1} (${ld.type}${ld.type === 'gravity' ? '' : ` on ${describeSelection(ld)}`})`;
    if (ld.type === 'gravity') {
      const a = ld.accel ?? [0, 0, -1];
      const per = (mat.density * 1e-9 * elemVol * 9.80665) / 8;
      for (let e = 0; e < ne; e++) for (let c = 0; c < 8; c++) add(model.edof[e * 24 + c * 3] / 3, a, per);
      const tot = per * 8 * ne;
      for (let k = 0; k < 3; k++) applied[k] += a[k] * tot;
      return;
    }
    const sel = selectFaces(model, ld);
    if (!sel.nodes.length) throw new Error(`${name} touches no surface of the part.`);
    if (ld.type === 'pressure') {
      const p = ld.pressure ?? 0;
      if (!sel.faces.length) throw new Error(`${name} selects no faces.`);
      for (const fc of sel.faces) {
        const d = DIRS[model.faceDir[fc]];
        const v: Vec3 = [-d[0] * p * h * h, -d[1] * p * h * h, -d[2] * p * h * h];
        for (const n of faceNodeIds(model, fc)) {
          add(n, v, 0.25);
          surfaceLoaded[n] = 1;
        }
        for (let k = 0; k < 3; k++) applied[k] += v[k];
      }
      return;
    }
    const F = ld.force;
    if (!F) throw new Error(`${name} needs a force vector in N.`);
    const weights = new Map<number, number>();
    if (ld.type === 'bearing') {
      if (!ld.point || !ld.axis || !ld.radius) throw new Error(`${name}: a bearing load needs the hole: point, axis and radius.`);
      const ax = norm(ld.axis);
      const along = dot(F, ax);
      const fp: Vec3 = norm([F[0] - along * ax[0], F[1] - along * ax[1], F[2] - along * ax[2]]);
      for (const fc of sel.faces) {
        const c = faceCentre(model, fc);
        const d: Vec3 = [c[0] - ld.point[0], c[1] - ld.point[1], c[2] - ld.point[2]];
        const al = dot(d, ax);
        const rad = norm([d[0] - al * ax[0], d[1] - al * ax[1], d[2] - al * ax[2]]);
        const wgt = dot(rad, fp);
        if (wgt <= 0) continue;
        for (const n of faceNodeIds(model, fc)) weights.set(n, (weights.get(n) ?? 0) + wgt);
      }
      if (!weights.size) throw new Error(`${name}: no hole wall faces the force; check the hole position and radius.`);
    } else if (sel.faces.length) {
      for (const fc of sel.faces) for (const n of faceNodeIds(model, fc)) weights.set(n, (weights.get(n) ?? 0) + 1);
    } else {
      for (const n of sel.nodes) weights.set(n, 1);
    }
    let sum = 0;
    for (const v of weights.values()) sum += v;
    for (const [n, v] of weights) {
      add(n, F, v / sum);
      surfaceLoaded[n] = 1;
    }
    for (let k = 0; k < 3; k++) applied[k] += F[k];
  });
  const appliedMag = Math.hypot(...applied);
  if (!(appliedMag > 0)) throw new Error('The loads add up to zero force: nothing to analyse.');
  let onSupport = 0, fTot = 0;
  for (let i = 0; i < ndof; i++) {
    fTot += Math.abs(f[i]);
    if (fixed[i]) onSupport += Math.abs(f[i]);
  }
  const fFree = Float64Array.from(f, (v, i) => (fixed[i] ? 0 : v));

  // levels
  const type = opts.element ?? 'hex8i';
  const em = elementMatrices(mat.nu, type);
  const fine = makeLevel(vox.nx, vox.ny, vox.nz, model.elemGrid, new Float64Array(ne).fill(mat.E * h));
  // makeLevel numbers nodes in element order exactly as buildModel does, so dofs agree
  fine.fixed = fixed;
  diagonal(fine, em.ke);
  estimateLambda(fine, em.ke);
  const levels: Level[] = [fine];
  while (levels[levels.length - 1].nn * 3 > 1200 && levels.length < 10) {
    const top = levels[levels.length - 1];
    if (top.gx === 1 && top.gy === 1 && top.gz === 1) break;
    const c = coarsen(top, em.ke);
    diagonal(c, em.ke);
    estimateLambda(c, em.ke);
    levels.push(c);
  }
  factorCoarsest(levels[levels.length - 1], em.ke);
  const t2 = performance.now();

  // preconditioned conjugate gradients
  const tol = opts.tolerance ?? 1e-6;
  const maxIt = opts.maxIterations ?? 400;
  const u = new Float64Array(ndof);
  const r = Float64Array.from(fFree);
  const z = new Float64Array(ndof);
  const q = new Float64Array(ndof);
  const bnorm = Math.sqrt(r.reduce((s, v) => s + v * v, 0)) || 1;
  vcycle(levels, 0, em.ke, r, z);
  const p = Float64Array.from(z);
  let rz = 0;
  for (let i = 0; i < ndof; i++) rz += r[i] * z[i];
  let it = 0, res = 1;
  for (; it < maxIt; it++) {
    matvec(fine, em.ke, p, q);
    let pq = 0;
    for (let i = 0; i < ndof; i++) pq += p[i] * q[i];
    if (!(pq > 0)) break;
    const alpha = rz / pq;
    let rr = 0;
    for (let i = 0; i < ndof; i++) {
      u[i] += alpha * p[i];
      r[i] -= alpha * q[i];
      rr += r[i] * r[i];
    }
    res = Math.sqrt(rr) / bnorm;
    if (res < tol) {
      it++;
      break;
    }
    vcycle(levels, 0, em.ke, r, z);
    let rz2 = 0;
    for (let i = 0; i < ndof; i++) rz2 += r[i] * z[i];
    const beta = rz2 / rz;
    rz = rz2;
    for (let i = 0; i < ndof; i++) p[i] = z[i] + beta * p[i];
  }
  const converged = res < tol * 10;
  if (!converged) warnings.push(`The solver did not converge (residual ${res.toExponential(1)} after ${it} iterations): the supports probably leave the part free to move or rotate. Hold more of it.`);
  const t3 = performance.now();

  // reactions: K u - f on held dofs (unmasked matvec)
  const Ku = new Float64Array(ndof);
  kernelFor(em.ke)(u, Ku, fine.edof, fine.w, fine.ne);
  const reaction: Vec3 = [0, 0, 0];
  for (let i = 0; i < ndof; i++) if (fixed[i]) reaction[i % 3] -= Ku[i] - f[i];
  // the reaction on the part equals minus the applied load: imbalance = |applied + (-reaction on support)|
  const imbalance = Math.hypot(applied[0] - reaction[0], applied[1] - reaction[1], applied[2] - reaction[2]) / appliedMag;

  // stresses at corners, averaged at nodes
  const nodeStress = new Float64Array(nn * 6);
  const cnt = new Float64Array(nn);
  {
    const ue = new Float64Array(24);
    const sc = mat.E / h;
    for (let e = 0; e < ne; e++) {
      const o = e * 24;
      for (let i = 0; i < 24; i++) ue[i] = u[model.edof[o + i]];
      for (let c = 0; c < 8; c++) {
        const nd = model.edof[o + c * 3] / 3;
        const base = c * 144;
        for (let s = 0; s < 6; s++) {
          let acc = 0;
          for (let j = 0; j < 24; j++) acc += em.corner[base + s * 24 + j] * ue[j];
          nodeStress[nd * 6 + s] += sc * acc;
        }
        cnt[nd]++;
      }
    }
  }
  const nodeVM = new Float64Array(nn);
  for (let n = 0; n < nn; n++) {
    for (let s = 0; s < 6; s++) nodeStress[n * 6 + s] /= cnt[n];
    nodeVM[n] = vonMises(nodeStress, n * 6);
  }

  // singular zones: nodes near the edge of a support or a load region (held/loaded nodes next to free surface)
  const isSurface = new Uint8Array(nn);
  for (let fc = 0; fc < model.faceDir.length; fc++) for (const n of faceNodeIds(model, fc)) isSurface[n] = 1;
  // edge of a region: a node in it that shares an element with a free surface node outside it
  const edges = (inside: (n: number) => boolean, mark: Uint8Array) => {
    for (let e = 0; e < ne; e++) {
      let any = false, free = false;
      for (let c = 0; c < 8; c++) {
        const nd = model.edof[e * 24 + c * 3] / 3;
        if (inside(nd)) any = true;
        else if (isSurface[nd]) free = true;
      }
      if (any && free) for (let c = 0; c < 8; c++) {
        const nd = model.edof[e * 24 + c * 3] / 3;
        if (inside(nd)) mark[nd] = 1;
      }
    }
  };
  const edge = new Uint8Array(nn);
  edges((n) => fixed[n * 3] + fixed[n * 3 + 1] + fixed[n * 3 + 2] > 0, edge);
  edges((n) => surfaceLoaded[n] === 1, edge);
  const excluded = new Uint8Array(nn);
  for (let e = 0; e < ne; e++) {
    let touch = false;
    for (let c = 0; c < 8 && !touch; c++) if (edge[model.edof[e * 24 + c * 3] / 3]) touch = true;
    if (touch) for (let c = 0; c < 8; c++) excluded[model.edof[e * 24 + c * 3] / 3] = 1;
  }
  // Supported field: on the surface, a node's value counts only up to the level that at least
  // SUPPORT of its surface neighbours (within one voxel) also reach. A single-node spike or a
  // one-voxel line of them (a voxel staircase corner, a sharp inner corner) is cut down to its
  // surroundings; a real concentration spread over a few voxels (a hole, a fillet, the surface
  // of a beam in bending) keeps its value. Interior nodes are used as they are.
  const NX = vox.nx + 1, NY = vox.ny + 1;
  const SUPPORT = 3;
  const smoothed = (field: (n: number) => number): Float64Array => {
    const out = new Float64Array(nn);
    const top = [0, 0, 0];
    for (let n = 0; n < nn; n++) {
      const own = field(n);
      if (!isSurface[n]) {
        out[n] = own;
        continue;
      }
      const g = model.nodeGrid[n];
      const I = g % NX, J = Math.floor(g / NX) % NY, K = Math.floor(g / (NX * NY));
      top[0] = top[1] = top[2] = -Infinity;
      for (let dk = -1; dk <= 1; dk++) for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj && !dk) continue;
        const i = I + di, j = J + dj, k = K + dk;
        if (i < 0 || j < 0 || k < 0 || i >= NX || j >= NY || k > vox.nz) continue;
        const id = model.nodeIndex[i + NX * (j + NY * k)];
        if (id < 0 || !isSurface[id]) continue;
        const v = field(id);
        if (v > top[0]) {
          top[2] = top[1];
          top[1] = top[0];
          top[0] = v;
        } else if (v > top[1]) {
          top[2] = top[1];
          top[1] = v;
        } else if (v > top[2]) top[2] = v;
      }
      let cap = top[SUPPORT - 1];
      if (cap === -Infinity) cap = top[1] === -Infinity ? (top[0] === -Infinity ? own : top[0]) : top[1];
      out[n] = Math.min(own, cap);
    }
    return out;
  };
  const vmS = smoothed((n) => nodeVM[n]);
  let peakN = 0, awayN = -1, maxU = 0, maxUN = 0;
  const away: number[] = [];
  for (let n = 0; n < nn; n++) {
    if (nodeVM[n] > nodeVM[peakN]) peakN = n;
    const du = Math.hypot(u[n * 3], u[n * 3 + 1], u[n * 3 + 2]);
    if (du > maxU) {
      maxU = du;
      maxUN = n;
    }
    if (excluded[n]) continue;
    away.push(nodeVM[n]);
    if (awayN < 0 || nodeVM[n] > nodeVM[awayN]) awayN = n;
  }
  if (awayN < 0) {
    awayN = peakN;
    away.push(nodeVM[peakN]);
  }
  const robustN = awayN;
  const robustVal = nodeVM[awayN];
  const p99 = percentile(away, 0.99);
  const lax = opts.layerAxis ? 'xyz'.indexOf(opts.layerAxis) : -1;
  const at = (n: number) => nodePos(model, n);
  const sfVM = robustVal > 0 ? mat.yield / robustVal : Infinity;
  let sf = sfVM;
  let governing: FeaResult['governing'] = 'von Mises';
  let layerTension: Located | undefined;
  if (lax >= 0) {
    // tension across layers (negative = compression, which layers carry well), smoothed like von Mises
    const lt = smoothed((n) => Math.max(0, nodeStress[n * 6 + lax]));
    let layerN = -1;
    for (let n = 0; n < nn; n++) if (!excluded[n] && (layerN < 0 || lt[n] > lt[layerN])) layerN = n;
    if (layerN < 0) layerN = 0;
    layerTension = { value: lt[layerN], at: at(layerN) };
    const kd = mat.layerFactor ?? 1;
    const sfL = lt[layerN] > 0 ? (mat.yield * kd) / lt[layerN] : Infinity;
    if (sfL < sf) {
      sf = sfL;
      governing = 'layer adhesion';
    }
  }

  // dominant component at the design-stress spot
  const sN = robustN;
  const comps = ['x', 'y', 'z'];
  let dk = 0;
  for (let k = 1; k < 3; k++) if (Math.abs(nodeStress[sN * 6 + k]) > Math.abs(nodeStress[sN * 6 + dk])) dk = k;
  let sk = 3;
  for (let k = 4; k < 6; k++) if (Math.abs(nodeStress[sN * 6 + k]) > Math.abs(nodeStress[sN * 6 + sk])) sk = k;
  const normalV = nodeStress[sN * 6 + dk], shearV = nodeStress[sN * 6 + sk];
  const shearNames = ['xy', 'yz', 'zx'];
  const dominant = Math.abs(shearV) > Math.abs(normalV)
    ? `shear in ${shearNames[sk - 3]} (${shearV.toFixed(1)} MPa)`
    : `${normalV >= 0 ? 'tension' : 'compression'} along ${comps[dk]} (${normalV.toFixed(1)} MPa)`;

  // hot region: nodes ≥ 80% of the design stress within 6 voxels of it
  const pr = at(robustN);
  const hlo: Vec3 = [...pr], hhi: Vec3 = [...pr];
  for (let n = 0; n < nn; n++) {
    if (nodeVM[n] < 0.8 * robustVal) continue;
    const pp = at(n);
    if (Math.hypot(pp[0] - pr[0], pp[1] - pr[1], pp[2] - pr[2]) > 6 * h) continue;
    for (let k = 0; k < 3; k++) {
      hlo[k] = Math.min(hlo[k], pp[k]);
      hhi[k] = Math.max(hhi[k], pp[k]);
    }
  }

  const volume = ne * elemVol;
  const mVol = meshVolume(mesh);
  if (mVol > 0 && Math.abs(volume / mVol - 1) > 0.1) warnings.push(`The voxel model's volume differs from the mesh's by ${((volume / mVol - 1) * 100).toFixed(0)}%: the part has features smaller than a voxel (${h.toFixed(2)} mm). Use a smaller voxelSize.`);
  const t4 = performance.now();
  return {
    material: mat,
    element: type,
    voxelSize: h,
    elements: ne,
    nodes: nn,
    dofs: ndof,
    wallElements: chosen.wall,
    volume,
    meshVolume: mVol,
    mass: mat.density * volume * 1e-9,
    maxDisplacement: { value: maxU, at: at(maxUN), vector: [u[maxUN * 3], u[maxUN * 3 + 1], u[maxUN * 3 + 2]] },
    peak: { value: nodeVM[peakN], at: at(peakN) },
    design: { value: robustVal, at: at(robustN) },
    surroundings: vmS[awayN],
    percentile99: p99,
    layerTension,
    safetyFactor: sf,
    safetyFactorPeak: nodeVM[peakN] > 0 ? mat.yield / nodeVM[peakN] : Infinity,
    governing,
    dominant,
    hotRegion: [hlo, hhi],
    applied,
    reaction,
    imbalance,
    loadOnSupport: fTot > 0 ? onSupport / fTot : 0,
    iterations: it,
    residual: res,
    converged,
    timeMs: { voxelize: t1 - t0, setup: t2 - t1, solve: t3 - t2, total: t4 - t0 },
    warnings,
    nodeVM,
    nodeStress,
    displacement: u,
    held: Uint8Array.from({ length: nn }, (_, n) => (fixed[n * 3] || fixed[n * 3 + 1] || fixed[n * 3 + 2] ? 1 : 0)),
    loaded: surfaceLoaded,
    model,
  };
}

/** Position of node n of a result. */
export function nodePosition(result: FeaResult, n: number): Vec3 {
  return nodePos(result.model, n);
}

/** Distance from p to the nearest node with mask[n] set (Infinity when none). */
export function distanceToNodes(result: FeaResult, mask: Uint8Array, p: Vec3): number {
  let best = Infinity;
  for (let n = 0; n < mask.length; n++) {
    if (!mask[n]) continue;
    const q = nodePos(result.model, n);
    const d = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    if (d < best) best = d;
  }
  return best;
}

/** Interpolate a nodal field (one value per node) at points: trilinear within the voxel cell, nearest active nodes otherwise. */
export function fieldAt(result: FeaResult, field: Float64Array, points: Float64Array): Float32Array {
  const m = result.model;
  const v = m.vox;
  const out = new Float32Array(points.length / 3);
  const NX = v.nx + 1, NY = v.ny + 1, NZ = v.nz + 1;
  for (let p = 0; p < out.length; p++) {
    const fx = (points[p * 3] - v.origin[0]) / v.h, fy = (points[p * 3 + 1] - v.origin[1]) / v.h, fz = (points[p * 3 + 2] - v.origin[2]) / v.h;
    let value = NaN;
    for (let reach = 0; reach <= 3 && Number.isNaN(value); reach++) {
      const i0 = Math.floor(fx) - reach, j0 = Math.floor(fy) - reach, k0 = Math.floor(fz) - reach;
      let sw = 0, sv = 0;
      for (let k = k0; k <= k0 + 1 + 2 * reach; k++) for (let j = j0; j <= j0 + 1 + 2 * reach; j++) for (let i = i0; i <= i0 + 1 + 2 * reach; i++) {
        if (i < 0 || j < 0 || k < 0 || i >= NX || j >= NY || k >= NZ) continue;
        const id = m.nodeIndex[i + NX * (j + NY * k)];
        if (id < 0) continue;
        const w = reach === 0 ? Math.max(1e-6, (1 - Math.abs(fx - i)) * (1 - Math.abs(fy - j)) * (1 - Math.abs(fz - k))) : 1 / (1e-6 + (fx - i) ** 2 + (fy - j) ** 2 + (fz - k) ** 2);
        sw += w;
        sv += w * field[id];
      }
      if (sw > 0) value = sv / sw;
    }
    out[p] = Number.isNaN(value) ? 0 : value;
  }
  return out;
}

/** Von Mises stress at every triangle corner of a mesh (for the viewer overlay). */
export function stressOnMesh(result: FeaResult, mesh: Mesh): Float32Array {
  return fieldAt(result, result.nodeVM, mesh.tris.subarray(0, mesh.count * 9));
}
