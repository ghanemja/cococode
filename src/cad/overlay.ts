/**
 * A scalar field painted on the last build in the live viewer: stress from CadSimulate,
 * deviation from MeshAnalyze compare, interference from an assembly check. One value per
 * triangle corner of each body's mesh (the meshes in LastBuild, in the same order), so the
 * viewer can colour the surface without remeshing.
 */
export interface Overlay {
  /** What is shown, e.g. "von Mises stress" or "deviation from scan". */
  label: string;
  /** Unit of the values, e.g. "MPa" or "mm". */
  unit: string;
  /**
   * Per body: values for each triangle corner, or undefined to leave it plain. They follow
   * `geometry[i]` when that is given, else the triangles of the body's mesh (mesh.count * 3).
   */
  values: (Float32Array | undefined)[];
  /**
   * Per body: finer triangles (9 floats each) to paint on instead of the body's own mesh. CAD
   * tessellations are long slivers (a plate top is two triangles), and colours interpolated
   * across them smear into streaks; `paintField` refines them so a hole or a ring shows up.
   */
  geometry?: (Float32Array | undefined)[];
  /** Colour scale ends. Values outside are clamped. */
  min: number;
  max: number;
  /** "sequential": low = blue, high = red. "diverging": negative = blue, zero = white, positive = red. */
  scale: 'sequential' | 'diverging';
  /** Optional threshold drawn as a band on the legend, e.g. the allowable stress. */
  limit?: number;
  /** Draw the positive values through other surfaces (collisions hidden inside the parts). */
  xray?: boolean;
  /** One line for the legend, e.g. "safety factor 2.4 (yield 40 MPa)". */
  note?: string;
  /** The build sequence it belongs to: dropped when the part is rebuilt. */
  forBuild: LastBuildRef;
}

/** Identifies the build an overlay was computed for (the meshes array of that build). */
export type LastBuildRef = object;

/**
 * Split triangles at the middle of their longest edge until no edge is longer than maxEdge.
 * The limit grows when the result would pass maxTris, so a big part stays light in a browser.
 */
export function refineTriangles(tris: Float32Array | Float64Array, maxEdge: number, maxTris = 300_000): Float32Array {
  let limit = maxEdge;
  for (;;) {
    const out: number[] = [];
    let over = false;
    const stack: number[][] = [];
    for (let t = 0; t < tris.length / 9 && !over; t++) {
      stack.push(Array.from(tris.subarray(t * 9, t * 9 + 9)));
      while (stack.length) {
        const v = stack.pop()!;
        const e = [0, 1, 2].map((k) => {
          const a = k * 3, b = ((k + 1) % 3) * 3;
          return Math.hypot(v[a]! - v[b]!, v[a + 1]! - v[b + 1]!, v[a + 2]! - v[b + 2]!);
        });
        const k = e[0]! >= e[1]! && e[0]! >= e[2]! ? 0 : e[1]! >= e[2]! ? 1 : 2;
        if (e[k]! <= limit) {
          out.push(...v);
          if (out.length / 9 > maxTris) {
            over = true;
            break;
          }
          continue;
        }
        const a = k * 3, b = ((k + 1) % 3) * 3, c = ((k + 2) % 3) * 3;
        const m = [(v[a]! + v[b]!) / 2, (v[a + 1]! + v[b + 1]!) / 2, (v[a + 2]! + v[b + 2]!) / 2];
        const P = (i: number) => [v[i]!, v[i + 1]!, v[i + 2]!];
        // Keep the winding: (a, m, c) and (m, b, c).
        stack.push([...P(a), ...m, ...P(c)], [...m, ...P(b), ...P(c)]);
      }
    }
    if (!over) return Float32Array.from(out);
    limit *= 1.5;
  }
}

/**
 * Evaluate a field on refined copies of the meshes: the geometry and values for an Overlay.
 * Each distinct point is measured once. maxEdge defaults to 1/60 of the largest body's diagonal.
 */
export function paintField(
  meshes: { tris: Float32Array | Float64Array }[],
  field: (p: [number, number, number], body: number) => number,
  maxEdge?: number,
): { geometry: Float32Array[]; values: Float32Array[] } {
  let diag = 0;
  for (const m of meshes) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < m.tris.length; i += 3) for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, m.tris[i + k]!);
      hi[k] = Math.max(hi[k]!, m.tris[i + k]!);
    }
    diag = Math.max(diag, Math.hypot(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!));
  }
  const edge = maxEdge ?? Math.max(diag / 60, 1e-6);
  const geometry = meshes.map((m) => refineTriangles(m.tris, edge, Math.max(20_000, Math.floor(300_000 / meshes.length))));
  const values = geometry.map((g, body) => {
    const out = new Float32Array(g.length / 3);
    const seen = new Map<string, number>();
    for (let i = 0; i < out.length; i++) {
      const p: [number, number, number] = [g[i * 3]!, g[i * 3 + 1]!, g[i * 3 + 2]!];
      const key = `${p[0].toFixed(4)},${p[1].toFixed(4)},${p[2].toFixed(4)}`;
      let v = seen.get(key);
      if (v === undefined) {
        v = field(p, body);
        seen.set(key, v);
      }
      out[i] = v;
    }
    return out;
  });
  return { geometry, values };
}
