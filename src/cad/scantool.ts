/**
 * MeshAnalyze: the measuring tool for mesh-to-CAD and scan work. It reads a mesh or point cloud
 * (STL, OBJ, PLY, XYZ), finds the planes, cylinders and spheres it is made of, cuts sections,
 * and compares a rebuilt CAD model against it.
 */
import { readFileSync } from 'node:fs';
import type { Vec3 } from './kernel.ts';
import { mergeMeshes, meshProperties, section, type Mesh } from './mesh.ts';
import {
  applyRigid,
  canonicalFrame,
  deviation,
  eulerXYZ,
  featureDiff,
  fitPrimitives,
  icp,
  IDENTITY,
  loadScan,
  movePrimitive,
  pcaStarts,
  sampleMesh,
  samplesOf,
  surfaceOf,
  transformMesh,
  transformSamples,
  TriangleGrid,
  type Deviation,
  type FeatureChange,
  type Loaded,
  type Primitive,
  type Rigid,
  type Samples,
  type Surface,
} from './scan.ts';
import { paintField } from './overlay.ts';
import { extractParams, languageOf } from './params.ts';
import { holeStandard } from './standards.ts';
import type { CadState } from './tools.ts';
import { resolvePath, shortPath } from '../tools/fsutil.ts';
import { errorResult, type Tool, type ToolResult } from '../tools/types.ts';

const fmt = (n: number, digits = 2): string => (Number.isFinite(n) ? (Math.abs(n) < 5e-10 ? '0' : n.toFixed(digits).replace(/\.?0+$/, '')) : '?');
const vec = (v: Vec3, digits = 2) => `(${v.map((c) => fmt(c, digits)).join(', ')})`;

/** A direction, named when it is close to an axis. */
function direction(v: Vec3): string {
  const names = ['x', 'y', 'z'];
  for (let k = 0; k < 3; k++) {
    if (Math.abs(v[k]!) > 0.9995) return `${v[k]! > 0 ? '+' : '-'}${names[k]}`;
  }
  return vec(v, 3);
}

interface MeshAnalyzeInput {
  what: 'features' | 'section' | 'compare';
  path: string;
  against?: string;
  frame?: 'file' | 'canonical';
  axis?: 'x' | 'y' | 'z';
  offset?: number;
  tolerance?: number;
  align?: boolean;
}

const SAMPLES = 20000;

/** Primitives as text, plus the relations a designer reads off: thicknesses, hole patterns, coaxial bores. */
export function describePrimitives(shapes: Primitive[], total: number): string[] {
  const lines: string[] = [];
  const planes = shapes.filter((p): p is Extract<Primitive, { type: 'plane' }> => p.type === 'plane');
  const cyls = shapes.filter((p): p is Extract<Primitive, { type: 'cylinder' }> => p.type === 'cylinder');
  const sphs = shapes.filter((p): p is Extract<Primitive, { type: 'sphere' }> => p.type === 'sphere');
  const share = (n: number) => `${fmt((100 * n) / total, 1)}%`;
  if (planes.length) {
    lines.push(`Flat faces (${planes.length}), largest first:`);
    planes.forEach((p, i) => {
      lines.push(`  P${i + 1}: normal ${direction(p.normal)}, at ${fmt(p.offset, 3)} along it; ${fmt(p.extent[0], 1)} x ${fmt(p.extent[1], 1)} across, centre ${vec(p.centre)}${p.area ? `, ~${fmt(p.area, 0)} mm²` : ''} (${share(p.points)} of surface)`);
    });
    // Opposite parallel faces: wall and plate thicknesses, slot widths.
    const pairs: string[] = [];
    for (let i = 0; i < planes.length; i++) {
      for (let j = i + 1; j < planes.length; j++) {
        const a = planes[i]!, b = planes[j]!;
        const c = a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1] + a.normal[2] * b.normal[2];
        if (c < -0.999) pairs.push(`P${i + 1}/P${j + 1} ${fmt(Math.abs(a.offset + b.offset), 3)}`);
      }
    }
    if (pairs.length) lines.push(`  Distances between opposite parallel faces (thicknesses, widths): ${pairs.slice(0, 16).join('; ')}`);
    const angles: string[] = [];
    for (let i = 0; i < Math.min(planes.length, 8); i++) {
      for (let j = i + 1; j < Math.min(planes.length, 8); j++) {
        const a = planes[i]!.normal, b = planes[j]!.normal;
        const deg = (Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180) / Math.PI;
        if (deg > 1 && deg < 179 && Math.abs(deg - 90) > 1) angles.push(`P${i + 1}/P${j + 1} ${fmt(deg, 1)}°`);
      }
    }
    if (angles.length) lines.push(`  Faces at angles other than 0/90/180°: ${angles.join('; ')}`);
  }
  if (cyls.length) {
    lines.push(`Cylinders (${cyls.length}):`);
    cyls.forEach((c, i) => {
      const d = 2 * c.radius;
      const std = c.hole ? holeStandard(d) : undefined;
      lines.push(
        `  C${i + 1}: ${c.hole ? 'hole/bore' : 'boss/shaft'} ⌀${fmt(d, 3)}, axis ${direction(c.axis)} through ${vec(c.point)}, length ${fmt(c.length, 2)}, fit error ${fmt(c.rmsError, 3)}${c.area ? `, ~${fmt(c.area, 0)} mm²` : ''}${std ? ` — ${std}` : ''}`,
      );
    });
    // Same diameter and parallel axes: a hole pattern. Report its spacing.
    const groups: number[][] = [];
    cyls.forEach((c, i) => {
      const g = groups.find((g) => {
        const o = cyls[g[0]!]!;
        const par = Math.abs(o.axis[0] * c.axis[0] + o.axis[1] * c.axis[1] + o.axis[2] * c.axis[2]) > 0.999;
        return par && o.hole === c.hole && Math.abs(o.radius - c.radius) < Math.max(0.05, 0.02 * c.radius);
      });
      if (g) g.push(i);
      else groups.push([i]);
    });
    for (const g of groups.filter((g) => g.length > 1)) {
      const c0 = cyls[g[0]!]!;
      const ax = c0.axis;
      // Positions projected across the axis, so the spacing is the true centre distance.
      const across = g.map((i) => {
        const p = cyls[i]!.point;
        const t = p[0] * ax[0] + p[1] * ax[1] + p[2] * ax[2];
        return [p[0] - t * ax[0], p[1] - t * ax[1], p[2] - t * ax[2]] as Vec3;
      });
      const dists: number[] = [];
      for (let i = 0; i < across.length; i++) for (let j = i + 1; j < across.length; j++) dists.push(Math.hypot(...([0, 1, 2].map((k) => across[i]![k]! - across[j]![k]!)) as [number, number, number]));
      const coaxial = dists.every((d) => d < 0.05);
      lines.push(
        coaxial
          ? `  ${g.map((i) => `C${i + 1}`).join(', ')} are coaxial, ⌀${fmt(2 * c0.radius, 3)} (one bore split by other features)`
          : `  Pattern: ${g.map((i) => `C${i + 1}`).join(', ')} — ${g.length}× ⌀${fmt(2 * c0.radius, 3)}, centre distances ${[...new Set(dists.map((d) => fmt(d, 2)))].slice(0, 8).join(', ')}`,
      );
    }
  }
  if (sphs.length) {
    lines.push(`Spheres (${sphs.length}):`);
    sphs.forEach((s, i) => lines.push(`  S${i + 1}: ${s.hole ? 'concave' : 'convex'} ⌀${fmt(2 * s.radius, 3)} at ${vec(s.centre)}, fit error ${fmt(s.rmsError, 3)}`));
  }
  return lines;
}

function deviationLines(label: string, d: Deviation): string[] {
  const lines = [
    `${label}: mean ${fmt(d.mean, 3)}, RMS ${fmt(d.rms, 3)}, 95% within ${fmt(d.p95, 3)}, max ${fmt(d.max, 3)} mm; ${fmt(d.within * 100, 1)}% of the surface within ±${fmt(d.tolerance, 3)} mm.`,
  ];
  // Only regions big enough to matter: a stray sample is noise.
  for (const w of d.worst.filter((w) => w.share >= 0.002)) {
    const size = w.size.map((x) => fmt(x, 1)).join(' x ');
    lines.push(`  - ${fmt(w.deviation, 2)} mm off (peak ${fmt(w.peak, 2)}) over a ${size} mm region centred at ${vec(w.at, 1)}: the CAD ${w.side === 'missing' ? 'is missing material the scan has' : 'has material the scan does not'} (${fmt(w.share * 100, 1)}% of the surface)`);
  }
  return lines;
}

function motionText(m: Rigid): string {
  const e = eulerXYZ(m);
  return `rotate x ${fmt(e[0], 2)}°, then y ${fmt(e[1], 2)}°, then z ${fmt(e[2], 2)}°, then move ${vec(m.t, 3)}`;
}

function loadedSize(l: Loaded): { lo: Vec3; hi: Vec3 } {
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  const pts = l.kind === 'mesh' ? l.mesh.tris : l.cloud.points;
  for (let i = 0; i < pts.length; i += 3) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k]!, pts[i + k]!);
    hi[k] = Math.max(hi[k]!, pts[i + k]!);
  }
  return { lo, hi };
}

export function meshAnalyzeTool(state: CadState): Tool<MeshAnalyzeInput> {
  return {
    name: 'MeshAnalyze',
    description:
      'Measure a mesh or 3D scan (STL, OBJ, PLY, XYZ point cloud) for mesh-to-CAD and reverse engineering. ' +
      'what: "features" finds its flat faces, cylinders (holes, bosses) and spheres with sizes, positions, thicknesses between opposite faces and hole patterns, in a canonical frame (largest face on z = 0) unless frame is "file"; ' +
      '"section" cuts it with a plane (axis, offset, in the chosen frame) and lists outlines and holes; ' +
      '"compare" measures how far the last CadRun build (or the file in `against`) is from it, both ways, after aligning them (ICP) unless align is false.',
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['features', 'section', 'compare'] },
        path: { type: 'string', description: 'The mesh or scan file.' },
        against: { type: 'string', description: 'For compare: another mesh file instead of the last build.' },
        frame: { type: 'string', enum: ['canonical', 'file'], description: 'Coordinates to report in. Default canonical: Z along the largest flat face, origin at the bounding-box corner.' },
        axis: { type: 'string', enum: ['x', 'y', 'z'], description: 'For section: the axis the plane is perpendicular to. Default z.' },
        offset: { type: 'number', description: 'For section: where along the axis, mm. Default: the middle.' },
        tolerance: { type: 'number', description: 'mm. For features: how far a point may be from a face and belong to it (default 0.5% of the size; raise it for noisy scans). For compare: the band reported as within tolerance (default 0.1).' },
        align: { type: 'boolean', description: 'For compare: align the two before measuring. Default true.' },
      },
      required: ['what', 'path'],
      additionalProperties: false,
    },
    isReadOnly: () => true,
    label: (input, ctx) => `${input.what} ${shortPath(ctx, resolvePath(ctx, input.path))}`,
    permission: (input, ctx) => {
      const file = resolvePath(ctx, input.path);
      return { tool: 'MeshAnalyze', kind: 'read', target: file, description: `Read ${shortPath(ctx, file)}` };
    },
    async execute(input, ctx): Promise<ToolResult> {
      const file = resolvePath(ctx, input.path);
      let scan: Loaded;
      try {
        scan = loadScan(file);
      } catch (e) {
        return errorResult(`Could not read ${shortPath(ctx, file)}: ${(e as Error).message}`);
      }
      const name = shortPath(ctx, file);
      const what = input.what;
      const samples = samplesOf(scan, SAMPLES);
      const { lo, hi } = loadedSize(scan);
      const size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] as Vec3;
      const head: string[] = [];
      head.push(
        scan.kind === 'mesh'
          ? `${name}: mesh of ${scan.mesh.count} triangles, ${fmt(size[0])} x ${fmt(size[1])} x ${fmt(size[2])} in file coordinates, from ${vec(lo)}.`
          : `${name}: point cloud of ${scan.cloud.count} points (no faces; normals estimated from neighbours), ${fmt(size[0])} x ${fmt(size[1])} x ${fmt(size[2])} in file coordinates.`,
      );
      if (scan.kind === 'mesh') {
        const p = meshProperties(scan.mesh);
        head.push(
          p.watertight
            ? `Closed surface, volume ${fmt(p.volume, 1)} mm³, area ${fmt(p.area, 1)} mm², ${p.shells} piece${p.shells === 1 ? '' : 's'}.`
            : `Open surface (${p.openEdges} open edges${p.nonManifoldEdges ? `, ${p.nonManifoldEdges} non-manifold` : ''}): volume is not meaningful; area ${fmt(p.area, 1)} mm².`,
        );
        if (Math.max(...size) < 5) head.push('The whole part is under 5 units across: the file may be in metres or inches rather than millimetres. Ask, or scale by 1000 (m) or 25.4 (in).');
      }

      if (what === 'features' || what === 'section') {
        const fit = fitPrimitives(samples, { tolerance: what === 'features' ? input.tolerance : undefined });
        const canonical = (input.frame ?? 'canonical') === 'canonical';
        const frame = canonical ? canonicalFrame(samples, fit.shapes) : { motion: IDENTITY, why: 'file coordinates' };
        if (what === 'section') {
          if (scan.kind !== 'mesh') return errorResult('Sections need a mesh with faces; this file is a point cloud. Use what: "features" instead.');
          const mesh = transformMesh(scan.mesh, frame.motion);
          const axis = input.axis ?? 'z';
          const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
          const p = meshProperties(mesh);
          const at = input.offset ?? (p.bbox[0][k]! + p.bbox[1][k]!) / 2;
          const cut = section(mesh, axis, at);
          const lines = [...head, `Frame: ${canonical ? `canonical (${frame.why})` : 'file'}; the part spans ${vec(p.bbox[0])} to ${vec(p.bbox[1])}.`];
          if (!cut.loops.length) {
            lines.push(`The plane ${axis} = ${fmt(at, 3)} does not cut the part.`);
            return { content: lines.join('\n') };
          }
          const plane = axis === 'z' ? '(x, y)' : axis === 'x' ? '(y, z)' : '(z, x)';
          lines.push(`Section at ${axis} = ${fmt(at, 3)}: material ${fmt(cut.area, 2)} mm². Loops, coordinates ${plane}:`);
          for (const l of cut.loops) {
            const kind = l.area > 0 ? 'outline' : 'hole';
            lines.push(`- ${kind}${l.circleDiameter ? ` (round, ⌀${fmt(l.circleDiameter, 3)})` : ''}: ${fmt(l.bbox[1][0] - l.bbox[0][0], 3)} x ${fmt(l.bbox[1][1] - l.bbox[0][1], 3)}, from (${l.bbox[0].map((c) => fmt(c, 3)).join(', ')}), centre (${l.centre.map((c) => fmt(c, 3)).join(', ')}), area ${fmt(Math.abs(l.area), 2)} mm²`);
          }
          return { content: lines.join('\n'), summary: `${cut.loops.length} loops at ${axis}=${fmt(at, 2)}` };
        }
        const moved = transformSamples(samples, frame.motion);
        const shapes = fit.shapes.map((s) => planeExtent(movePrimitive(s, frame.motion), moved, fit.tolerance));
        const mlo: Vec3 = [Infinity, Infinity, Infinity], mhi: Vec3 = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < moved.count; i++) for (let k = 0; k < 3; k++) {
          mlo[k] = Math.min(mlo[k]!, moved.points[i * 3 + k]!);
          mhi[k] = Math.max(mhi[k]!, moved.points[i * 3 + k]!);
        }
        const lines = [
          ...head,
          canonical
            ? `Canonical frame: ${frame.why}. In it the part is ${fmt(mhi[0] - mlo[0])} x ${fmt(mhi[1] - mlo[1])} x ${fmt(mhi[2] - mlo[2])}, from ${vec(mlo)}. File → canonical: ${motionText(frame.motion)}. All positions below are canonical.`
            : 'Positions below are in file coordinates.',
          `${fit.shapes.length} primitives explain ${fmt(fit.explained * 100, 1)}% of the surface (tolerance ${fmt(fit.tolerance, 3)} mm). ${fit.explained < 0.85 ? 'The rest is freeform, fillets, chamfers or noise: look at a section there.' : ''}`.trim(),
          ...describePrimitives(shapes, samples.count),
        ];
        return { content: lines.join('\n'), summary: `${fit.shapes.length} primitives, ${fmt(fit.explained * 100, 0)}% explained` };
      }

      // compare
      let other: Mesh;
      let otherName: string;
      if (input.against) {
        const f = resolvePath(ctx, input.against);
        try {
          const l = loadScan(f);
          if (l.kind !== 'mesh') return errorResult('`against` must be a mesh with faces (the CAD model), not a point cloud.');
          other = l.mesh;
        } catch (e) {
          return errorResult(`Could not read ${shortPath(ctx, f)}: ${(e as Error).message}`);
        }
        otherName = shortPath(ctx, f);
      } else {
        const last = state.last;
        if (!last || last.meshes.length === 0) return errorResult('Nothing to compare with: build the CAD model with CadRun first, or name a mesh in `against`.');
        other = mergeMeshes(last.meshes);
        otherName = `the last build (${shortPath(ctx, last.script)})`;
      }
      const tol = input.tolerance ?? 0.1;
      const cad = new TriangleGrid(other);
      const cadSamples: Samples = sampleMesh(other, SAMPLES, 3);
      let motion: Rigid = IDENTITY;
      const lines = [...head];
      if (input.align ?? true) {
        // Move the scan onto the CAD: the CAD's frame is the one the user designed in.
        const probe: Vec3[] = [];
        const step = Math.max(1, Math.floor(samples.count / 1500));
        for (let i = 0; i < samples.count; i += step) probe.push([samples.points[i * 3]!, samples.points[i * 3 + 1]!, samples.points[i * 3 + 2]!]);
        // Compare starting poses by the error over every point: the trimmed error can look perfect
        // for a flipped pose when the feature that tells them apart is in the trimmed tenth.
        let best = icp(probe, cad, IDENTITY, 30);
        const fromIdentity = best.fullRms;
        for (const start of pcaStarts(samples, cadSamples).slice(1)) {
          if (best.fullRms < tol / 2) break;
          const r = icp(probe, cad, start, 30);
          if (r.fullRms < best.fullRms * 0.98) best = r;
        }
        best = icp(probe, cad, best.motion, 60);
        motion = best.motion;
        const moved = norm3(motion.t) > 1e-6 || Math.abs(motion.r[0]! - 1) + Math.abs(motion.r[4]! - 1) + Math.abs(motion.r[8]! - 1) > 1e-6;
        lines.push(
          moved
            ? `Aligned the scan to the CAD (trimmed ICP, RMS ${fmt(best.fullRms, 3)} mm${fromIdentity > best.fullRms * 1.5 ? `; it was ${fmt(fromIdentity, 3)} before` : ''}). Scan → CAD: ${motionText(motion)}.`
            : 'The scan and the CAD already line up.',
        );
      }
      const scanSurface = surfaceOf(scan, scan.kind === 'cloud' ? samples : undefined);
      const fromScan = deviation(samples, cad, tol, motion);
      // CAD samples measured to the scan: move them into the scan's frame with the inverse motion.
      const inv = invert(motion);
      const fromCad = deviation(cadSamples, scanSurface, tol, inv);
      // Report CAD-side positions in the CAD frame.
      fromCad.worst = fromCad.worst.map((w) => ({ ...w, at: applyRigid(motion, w.at), side: w.side === 'missing' ? 'extra' : 'missing' }));
      lines.push(`Compared with ${otherName}, positions in the CAD's frame:`);
      lines.push(...deviationLines('Scan → CAD (is every part of the scan modelled?)', fromScan));
      lines.push(...deviationLines('CAD → scan (does the CAD add anything the scan lacks?)', fromCad));
      // Name the changes as features, so the fix is a parameter, not a region.
      const scanFit = fitPrimitives(transformSamples(samples, motion), { tolerance: input.tolerance });
      const cadFit = fitPrimitives(cadSamples, { tolerance: input.tolerance });
      const changes = featureDiff(scanFit.shapes, cadFit.shapes, tol).slice(0, 8);
      if (changes.length) {
        lines.push('Feature differences (scan vs CAD, from fitted holes, bosses and faces):');
        const params = scriptParams(state);
        for (const c of changes) lines.push(`  - ${c.text}${paramHint(c, params)}`);
      }
      const verdict = Math.max(fromScan.p95, fromCad.p95) <= tol ? `Within ±${fmt(tol, 3)} mm on 95% of both surfaces.` : `Not yet within ±${fmt(tol, 3)} mm: fix the largest regions first.`;
      lines.push(verdict);
      // Paint the deviation on the build in the live viewer: red where the CAD lacks material, blue where it has extra.
      if (!input.against && state.last) {
        const field = deviationField(state.last.meshes, scanSurface, inv);
        const span = Math.max(tol * 3, Math.min(Math.max(fromCad.p95, fromScan.p95) * 1.5, fromCad.max, fromScan.max));
        state.setOverlay({
          label: 'deviation from the scan',
          unit: 'mm',
          values: field.values,
          geometry: field.geometry,
          min: -span,
          max: span,
          scale: 'diverging',
          limit: tol,
          note: `red: the scan has material the CAD lacks; blue: the CAD has extra. ±${fmt(tol, 3)} mm is within tolerance.`,
          forBuild: state.last.meshes,
        });
        lines.push('The deviation is shown in colour on the part in the live view (/view).');
      }
      return { content: lines.join('\n'), summary: `p95 ${fmt(Math.max(fromScan.p95, fromCad.p95), 3)} mm` };
    },
  };
}

function norm3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function invert(m: Rigid): Rigid {
  const r = m.r;
  const rt = [r[0]!, r[3]!, r[6]!, r[1]!, r[4]!, r[7]!, r[2]!, r[5]!, r[8]!];
  const t = m.t;
  return { r: rt, t: [-(rt[0]! * t[0] + rt[1]! * t[1] + rt[2]! * t[2]), -(rt[3]! * t[0] + rt[4]! * t[1] + rt[5]! * t[2]), -(rt[6]! * t[0] + rt[7]! * t[1] + rt[8]! * t[2])] };
}

/**
 * A plane's size measured along the frame's axes (when it faces along one), from the samples
 * that lie on it: "40 x 60", not the size along arbitrary in-plane directions.
 */
function planeExtent(p: Primitive, s: Samples, tol: number): Primitive {
  if (p.type !== 'plane') return p;
  const k = [0, 1, 2].find((i) => Math.abs(p.normal[i]!) > 0.9995);
  if (k === undefined) return p;
  const [a, b] = k === 0 ? [1, 2] : k === 1 ? [0, 2] : [0, 1];
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  for (let i = 0; i < s.count; i++) {
    const n = s.normals[i * 3 + k]!;
    const d = s.points[i * 3]! * p.normal[0] + s.points[i * 3 + 1]! * p.normal[1] + s.points[i * 3 + 2]! * p.normal[2] - p.offset;
    if (Math.abs(d) > tol || Math.abs(n) < 0.95) continue;
    for (const [j, axis] of [a, b].entries()) {
      lo[j] = Math.min(lo[j]!, s.points[i * 3 + axis]!);
      hi[j] = Math.max(hi[j]!, s.points[i * 3 + axis]!);
    }
  }
  if (!Number.isFinite(lo[0]!)) return p;
  return { ...p, extent: [hi[0]! - lo[0]!, hi[1]! - lo[1]!] };
}

/**
 * Signed distance from the CAD surface to the scan, on refined copies of the CAD meshes:
 * positive where the scan lies outside the CAD (material missing from the CAD).
 */
function deviationField(meshes: Mesh[], scan: Surface, toScan: Rigid): { geometry: Float32Array[]; values: Float32Array[] } {
  return paintField(meshes, (p) => {
    const q = applyRigid(toScan, p);
    const near = scan.nearest(q);
    // A CAD point inside the scan surface means the CAD lacks material there (positive, red).
    const d = (q[0] - near.point[0]) * near.normal[0] + (q[1] - near.point[1]) * near.normal[1] + (q[2] - near.point[2]) * near.normal[2];
    return d < 0 ? near.distance : -near.distance;
  });
}

/** The numeric parameters of the last build's script, with the values it was built with. */
function scriptParams(state: CadState): { name: string; value: number }[] {
  const last = state.last;
  if (!last) return [];
  try {
    const text = readFileSync(last.script, 'utf8');
    return extractParams(text, languageOf(last.script)).map((p) => {
      const v = last.params?.[p.name];
      return { name: p.name, value: typeof v === 'number' ? v : p.value };
    });
  } catch {
    return [];
  }
}

/**
 * Name the script parameter that most likely sets a resized feature: one whose value is the
 * CAD's diameter or radius (rounding of the tessellation allowed), with the value to set it to.
 */
function paramHint(c: FeatureChange, params: { name: string; value: number }[]): string {
  if (c.kind === 'missing-in-cad' && c.scanValue !== undefined && c.text.includes(' hole ')) {
    const std = holeStandard(c.scanValue);
    return std ? ` It ${std}.` : '';
  }
  if (c.cadValue === undefined || c.scanValue === undefined) return '';
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.03, b * 0.004);
  for (const p of params) {
    for (const [k, word] of [[1, 'diameter'], [0.5, 'radius']] as const) {
      if (!close(c.cadValue * k, p.value)) continue;
      // Round to what a designer would type: 0.1 mm for a fit-free size, 0.01 when close to a tenth.
      const want = c.scanValue * k;
      const nice = Math.abs(want - Math.round(want * 10) / 10) < 0.03 ? Math.round(want * 10) / 10 : Math.round(want * 100) / 100;
      return ` Likely the ${word} parameter ${p.name} = ${fmt(p.value, 3)}; try ${p.name} = ${fmt(nice, 3)}.`;
    }
  }
  return '';
}
