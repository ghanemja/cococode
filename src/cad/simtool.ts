/**
 * CadSimulate: "will it hold?" for the last build. Runs the voxel finite-element analysis in
 * fea.ts on one body (or all of them, bonded) with a material, supports and loads, reports the
 * deflection, stress, safety factor and weakest region in words, and paints the von Mises stress
 * on the part in the live viewer.
 */
import type { Vec3 } from './kernel.ts';
import { mergeMeshes, type Mesh } from './mesh.ts';
import { paintField, type Overlay } from './overlay.ts';
import type { CadState } from './tools.ts';
import {
  analyze,
  describeSelection,
  distanceToNodes,
  materialFor,
  fieldAt,
  type FeaResult,
  type Load,
  type Material,
  type Selection,
} from './fea.ts';
import { errorResult, type Tool, type ToolResult } from '../tools/types.ts';

export interface CadSimulateInput {
  body?: string;
  material: string;
  custom?: { E: number; nu?: number; yield: number; density?: number };
  fixed: Selection[];
  loads: Load[];
  resolution?: 'draft' | 'normal' | 'fine';
  voxelSize?: number;
  targetSafetyFactor?: number;
  layerAxis?: 'x' | 'y' | 'z';
}

/** Target voxel count, and the cap the thin-wall refinement may grow to. */
const RESOLUTION = { draft: [20000, 50000], normal: [60000, 150000], fine: [200000, 250000] };

const fmt = (n: number, digits = 2): string => {
  if (!Number.isFinite(n)) return '∞';
  if (Math.abs(n) < 5e-10) return '0';
  const s = n.toFixed(digits);
  const t = s.includes('.') ? s.replace(/\.?0+$/, '') : s;
  return t === '-0' ? '0' : t;
};
const vec = (v: Vec3, digits = 1) => `(${v.map((c) => fmt(c, digits)).join(', ')})`;
const sig = (n: number) => (Math.abs(n) >= 100 ? fmt(n, 0) : Math.abs(n) >= 10 ? fmt(n, 1) : fmt(n, 2));

const vec3 = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const selectionProps = {
  face: { type: 'string', enum: ['x-', 'x+', 'y-', 'y+', 'z-', 'z+'], description: 'Outer face of the bounding box looking that way ("z-" = bottom).' },
  depth: { type: 'number', description: 'With face: include surface facing that way within this many mm of the extreme. Default: the outermost layer.' },
  box: { type: 'object', properties: { min: vec3, max: vec3 }, required: ['min', 'max'], additionalProperties: false, description: 'Surface inside this axis-aligned box (mm).' },
  point: { ...vec3, description: 'With radius: surface within radius of the point. With axis too: the wall of the hole around that axis (as MeshAnalyze or the script give holes).' },
  radius: { type: 'number' },
  axis: { ...vec3, description: 'Hole axis direction, with point and radius.' },
};

function locate(r: FeaResult, p: Vec3, lo: Vec3, hi: Vec3): string {
  const names = ['x', 'y', 'z'];
  const words: string[] = [];
  for (let k = 0; k < 3; k++) {
    const span = hi[k] - lo[k];
    if (span <= 0) continue;
    const t = (p[k] - lo[k]) / span;
    if (t < 0.1) words.push(`${names[k]}- side`);
    else if (t > 0.9) words.push(`${names[k]}+ side`);
  }
  const ds = distanceToNodes(r, r.held, p);
  const dl = distanceToNodes(r, r.loaded, p);
  const h = r.voxelSize;
  if (ds <= 2.5 * h) words.push('at a support');
  else if (ds < Infinity) words.push(`${fmt(ds, 1)} mm from the nearest support`);
  if (dl <= 2.5 * h) words.push('at a load');
  return words.join(', ') || 'inside the part';
}

function verdict(sf: number, target: number): string {
  if (sf >= target) return `PASS: meets the target of ${fmt(target, 1)}`;
  if (sf >= 1) return `MARGINAL: below the target of ${fmt(target, 1)} (it should not yield at this load, but there is too little margin for load, material and model uncertainty)`;
  return 'FAIL: predicted to yield or break at this load';
}

export function cadSimulateTool(state: CadState): Tool<CadSimulateInput> {
  return {
    name: 'CadSimulate',
    description:
      'Structural check of the last CadRun build: linear static finite elements on a voxel model. Give a material, supports (fixed) and loads (N, MPa or g); ' +
      'returns max deflection, von Mises stress, safety factor against a target with a verdict, the weakest region, mass, and a reaction-balance self-check, ' +
      'and colours the stress on the part in the live viewer. Regions: a bounding-box face ("z-"), a box, a point+radius, or a hole (point+axis+radius). ' +
      'Loads: force (total N over the region), pressure, bearing (bolt/pin pushing on a hole), gravity (accel in g). Design guidance, not certification. Load the simulate-and-optimize skill first.',
    parameters: {
      type: 'object',
      properties: {
        body: { type: 'string', description: 'Body name or index from the build. Default: the only body, or all bodies bonded together.' },
        material: { type: 'string', description: 'pla, petg, abs, asa, pa12 (SLS), pa6-cf, al6061-t6, al7075-t6, s235, ss304, or custom.' },
        custom: {
          type: 'object',
          properties: { E: { type: 'number', description: 'MPa' }, nu: { type: 'number' }, yield: { type: 'number', description: 'Yield or tensile strength, MPa' }, density: { type: 'number', description: 'kg/m³' } },
          required: ['E', 'yield'],
          additionalProperties: false,
        },
        fixed: {
          type: 'array',
          description: 'Supports: where the part is held. Each region is fully held unless constrain lists the components held (e.g. "z" = resting on a surface).',
          items: { type: 'object', properties: { ...selectionProps, constrain: { type: 'string', description: 'Components held: any of x, y, z. Default "xyz".' } }, additionalProperties: false },
          minItems: 1,
        },
        loads: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['force', 'pressure', 'bearing', 'gravity'] },
              force: { ...vec3, description: 'N, total over the region (force, bearing). 1 kg ≈ 9.81 N.' },
              pressure: { type: 'number', description: 'MPa (N/mm²), positive pushes into the surface.' },
              accel: { ...vec3, description: 'For gravity: acceleration in g, e.g. [0, 0, -1] for own weight.' },
              ...selectionProps,
            },
            required: ['type'],
            additionalProperties: false,
          },
          minItems: 1,
        },
        resolution: { type: 'string', enum: ['draft', 'normal', 'fine'], description: 'Voxel count: draft 20k, normal 60k (default), fine 200k. Refined automatically so thin walls get 4 elements where possible.' },
        voxelSize: { type: 'number', description: 'Voxel edge in mm, instead of resolution.' },
        targetSafetyFactor: { type: 'number', description: 'Default 2.' },
        layerAxis: { type: 'string', enum: ['x', 'y', 'z'], description: 'Printed parts: the build direction (layers stack along it). Default z for printed materials.' },
      },
      required: ['material', 'fixed', 'loads'],
      additionalProperties: false,
    },
    isReadOnly: () => true,
    permission: () => null,
    label: (input) => `${input.material}, ${input.loads?.length ?? 0} load${input.loads?.length === 1 ? '' : 's'}`,
    async execute(input): Promise<ToolResult> {
      const last = state.last;
      if (!last || last.meshes.length === 0) return errorResult('Nothing to simulate: build the part with CadRun first.');
      const mat = materialFor(input.material, input.custom);
      if (typeof mat === 'string') return errorResult(mat);
      const names = last.report.bodies.map((b, i) => b?.name ?? `body ${i}`);
      let index = -1;
      let mesh: Mesh;
      let bodyName: string;
      if (input.body !== undefined && input.body !== '') {
        index = names.indexOf(input.body);
        if (index < 0 && /^\d+$/.test(input.body)) index = Number(input.body);
        if (index < 0 || index >= last.meshes.length) return errorResult(`No body "${input.body}". Bodies: ${names.join(', ')}.`);
        mesh = last.meshes[index];
        bodyName = names[index];
      } else if (last.meshes.length === 1) {
        index = 0;
        mesh = last.meshes[0];
        bodyName = names[0];
      } else {
        mesh = mergeMeshes(last.meshes);
        bodyName = `all ${last.meshes.length} bodies, bonded where they touch`;
      }
      const target = input.targetSafetyFactor && input.targetSafetyFactor > 0 ? input.targetSafetyFactor : 2;
      const layerAxis = input.layerAxis ?? (mat.printed ? 'z' : undefined);
      let r: FeaResult;
      try {
        await new Promise((resolve) => setImmediate(resolve));
        r = analyze(mesh, {
          material: mat,
          fixed: input.fixed ?? [],
          loads: input.loads ?? [],
          voxelSize: input.voxelSize,
          targetElements: (RESOLUTION[input.resolution ?? 'normal'] ?? RESOLUTION.normal)[0],
          maxElements: (RESOLUTION[input.resolution ?? 'normal'] ?? RESOLUTION.normal)[1],
          layerAxis,
        });
      } catch (e) {
        return errorResult(`CadSimulate: ${(e as Error).message}`);
      }
      const text = report(r, mat, { bodyName, target, layerAxis, layerDefaulted: !input.layerAxis && !!layerAxis, fixed: input.fixed, loads: input.loads });

      // paint the stress in the viewer
      // On a refined copy of each body's mesh, so a stress peak at a notch shows as a spot.
      const pt = new Float64Array(3);
      const painted = last.meshes.map((m, i) => (index < 0 || i === index ? paintField([m], (p) => {
        pt[0] = p[0]; pt[1] = p[1]; pt[2] = p[2];
        return fieldAt(r, r.nodeVM, pt)[0]!;
      }) : undefined));
      const values = painted.map((x) => x?.values[0]);
      const geometry = painted.map((x) => x?.geometry[0]);
      const allowable = mat.yield / target;
      const overlay: Overlay = {
        label: 'von Mises stress',
        unit: 'MPa',
        values,
        geometry,
        min: 0,
        max: Math.max(r.design.value, allowable) || 1,
        scale: 'sequential',
        limit: allowable,
        note: `safety factor ${fmt(r.safetyFactor, 2)} (strength ${fmt(mat.yield, 0)} MPa, target ${fmt(target, 1)}${r.governing === 'layer adhesion' ? ', governed by layer adhesion' : ''})`,
        forBuild: last.meshes,
      };
      state.setOverlay(overlay);
      const v = r.safetyFactor >= target ? 'PASS' : r.safetyFactor >= 1 ? 'MARGINAL' : 'FAIL';
      return { content: text, summary: `${v}: safety factor ${fmt(r.safetyFactor, 2)} (target ${fmt(target, 1)}), max deflection ${sig(r.maxDisplacement.value)} mm` };
    },
  };
}

function report(r: FeaResult, mat: Material, o: { bodyName: string; target: number; layerAxis?: string; layerDefaulted: boolean; fixed: Selection[]; loads: Load[] }): string {
  const lines: string[] = [];
  // the solid's extent, for words like "x- side"
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  const v = r.model.vox;
  for (let n = 0; n < r.nodes; n++) {
    const g = r.model.nodeGrid[n];
    const p: Vec3 = [g % (v.nx + 1), Math.floor(g / (v.nx + 1)) % (v.ny + 1), Math.floor(g / ((v.nx + 1) * (v.ny + 1)))];
    for (let k = 0; k < 3; k++) {
      const c = v.origin[k] + p[k] * v.h;
      lo[k] = Math.min(lo[k], c);
      hi[k] = Math.max(hi[k], c);
    }
  }
  lines.push(`CadSimulate of ${o.bodyName}: ${mat.name}, E ${fmt(mat.E, 0)} MPa, ν ${mat.nu}, strength ${fmt(mat.yield, 0)} MPa${mat.printed ? ` (approximate printed values; layers ${fmt((mat.layerFactor ?? 1) * 100, 0)}% as strong across)` : ''}, ${fmt(mat.density, 0)} kg/m³ [${mat.source}].`);
  lines.push(`Model: ${r.elements.toLocaleString('en-US')} voxel elements of ${fmt(r.voxelSize, 3)} mm (hex8 with incompatible modes), ~${r.wallElements} through the thinnest wall; ${r.dofs.toLocaleString('en-US')} unknowns. Voxel volume ${fmt(r.volume / 1000, 2)} cm³${r.meshVolume > 0 ? ` vs mesh ${fmt(r.meshVolume / 1000, 2)} cm³` : ''}.`);
  lines.push(`Supports: ${o.fixed.map((s) => `${describeSelection(s)}${s.constrain && s.constrain !== 'xyz' ? ` (holds ${s.constrain})` : ''}`).join('; ')}.`);
  lines.push(`Loads: ${o.loads.map((l) => (l.type === 'gravity' ? `gravity ${vec(l.accel ?? [0, 0, -1], 2)} g` : l.type === 'pressure' ? `pressure ${l.pressure} MPa on ${describeSelection(l)}` : `${l.type} ${vec(l.force ?? [0, 0, 0], 1)} N on ${describeSelection(l)}`)).join('; ')}. Total applied ${vec(r.applied, 2)} N.`);
  const d = r.maxDisplacement;
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  lines.push(`Max deflection: ${sig(d.value)} mm at ${vec(d.at)} (${locate(r, d.at, lo, hi)}), moving ${vec(d.vector.map((c) => c / (d.value || 1)) as Vec3, 2)}.`);
  const ds = r.design;
  const spike = r.surroundings < 0.7 * ds.value;
  lines.push(
    `Stress (von Mises): design value ${sig(ds.value)} MPa at ${vec(ds.at)} (${locate(r, ds.at, lo, hi)}): ${r.dominant}.` +
      (spike ? ` It is a local spike (the surface around it is at ${sig(r.surroundings)} MPa): a sharp inner corner or a voxel step. Round the corner, or re-run finer to see if it holds.` : ''),
  );
  if (r.peak.value > ds.value * 1.05) lines.push(`Highest raw value ${sig(r.peak.value)} MPa at ${vec(r.peak.at)} is at the edge of a support or load patch: an artefact of the idealized rigid support or patch load (it grows as the mesh is refined), not counted.`);
  if (r.layerTension && o.layerAxis) {
    const kd = mat.layerFactor ?? 1;
    lines.push(`Across layers (${o.layerAxis}${o.layerDefaulted ? ', assumed: printed with z up' : ''}): tension ${sig(r.layerTension.value)} MPa at ${vec(r.layerTension.at)} vs layer strength ${sig(mat.yield * kd)} MPa.`);
  }
  const sf = r.safetyFactor;
  lines.push(`Safety factor: ${fmt(sf, 2)} (${r.governing === 'layer adhesion' ? 'layer strength / tension across layers' : 'strength / design stress'}) → ${verdict(sf, o.target)}.`);
  const [a, b] = r.hotRegion;
  lines.push(`Weakest region: x ${fmt(a[0], 1)}–${fmt(b[0], 1)}, y ${fmt(a[1], 1)}–${fmt(b[1], 1)}, z ${fmt(a[2], 1)}–${fmt(b[2], 1)} mm (stress ≥ 80% of the design value), ${locate(r, ds.at, lo, hi)}. Strengthen there first: more section depth in the bending direction, a rib, or a fillet at an inner corner.`);
  if (sf > o.target * 3) lines.push(`Overbuilt for this load (safety factor ${fmt(sf, 1)} vs ${fmt(o.target, 1)}): you can remove material (thinner walls, pockets, lower infill) and re-check.`);
  lines.push(`Mass: ${r.mass >= 1 ? `${fmt(r.mass, 3)} kg` : `${fmt(r.mass * 1000, 1)} g`} (solid${mat.printed ? '; less with infill under 100%' : ''}).`);
  const imb = r.imbalance * 100;
  lines.push(`Self-check: the supports carry ${vec(r.reaction, 2)} N, equal to the applied load within ${imb < 0.01 ? '<0.01' : fmt(imb, 2)}%; solver ${r.converged ? 'converged' : 'did NOT converge'} in ${r.iterations} iterations (residual ${r.residual.toExponential(1)}), ${fmt(r.timeMs.total / 1000, 1)} s.${r.loadOnSupport > 0.05 ? ` ${fmt(r.loadOnSupport * 100, 0)}% of the load sits on held nodes and goes straight into the support: move the load or the support apart.` : ''}`);
  if (d.value > 0.02 * size) lines.push(`Warning: the deflection is ${fmt((d.value / size) * 100, 1)}% of the part size. Linear analysis assumes small deflection; the result is approximate and the part is probably too flexible anyway.`);
  for (const w of r.warnings) lines.push(`Warning: ${w}`);
  lines.push(
    'Limits: linear elastic, static, small deflection, isotropic material, bonded bodies, idealized rigid supports; no buckling, contact, fatigue, creep or impact. ' +
      'Voxel stresses are about ±15% at curved notches; re-run with resolution "fine" before trusting a number near the target. ' +
      (mat.printed ? 'Printed parts: strength depends on orientation, layer adhesion, infill, walls and moisture; plastics creep under sustained load (derate ~2× for loads held for months). ' : '') +
      'Design guidance, not certification: for anything safety-critical (people, overhead loads, pressure), get a professional analysis and a physical test.',
  );
  return lines.join('\n');
}
