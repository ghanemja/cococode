/**
 * Structural simulation (src/cad/fea.ts, CadSimulate): element matrices, voxelization, and
 * validation against textbook solutions. The diagnostics printed by these tests are the tables
 * in docs/fea-validation.md: `node --test test/fea.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  analyze,
  elementMatrices,
  materialFor,
  MATERIALS,
  meshVolume,
  nodePosition,
  stressOnMesh,
  thinnestWall,
  voxelize,
  type FeaResult,
  type Material,
} from '../src/cad/fea.ts';
import type { Mesh } from '../src/cad/mesh.ts';
import type { Overlay } from '../src/cad/overlay.ts';
import { cadSimulateTool } from '../src/cad/simtool.ts';
import { CadState, type LastBuild } from '../src/cad/tools.ts';
import { builtinSkillsDir } from '../src/config/paths.ts';
import { loadSkills } from '../src/config/extensions.ts';
import { makeContext, tempProject } from './helpers.ts';

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number[] {
  const p = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7]];
  const out: number[] = [];
  for (const [a, b, c, d] of quads) out.push(...p[a], ...p[b], ...p[c], ...p[a], ...p[c], ...p[d]);
  return out;
}

function boxMesh(...b: [number, number, number, number, number, number][]): Mesh {
  const tris = b.flatMap((q) => box(...q));
  return { tris: Float64Array.from(tris), count: tris.length / 9 };
}

/** A plate Lx × W × t (z) with a through hole of radius a at its centre, outward-facing triangles. */
function plateWithHole(Lx: number, W: number, t: number, a: number, n = 96): Mesh {
  const hx = Lx / 2, hy = W / 2;
  const angs = new Set<number>();
  for (let i = 0; i < n; i++) angs.add((2 * Math.PI * i) / n);
  const c0 = Math.atan2(hy, hx);
  for (const c of [c0, Math.PI - c0, Math.PI + c0, 2 * Math.PI - c0]) angs.add(c);
  const th = [...angs].sort((p, q) => p - q);
  const inner = th.map((q) => [hx + a * Math.cos(q), hy + a * Math.sin(q)]);
  const outer = th.map((q) => {
    const c = Math.cos(q), s = Math.sin(q);
    const d = Math.min(Math.abs(c) > 1e-12 ? hx / Math.abs(c) : Infinity, Math.abs(s) > 1e-12 ? hy / Math.abs(s) : Infinity);
    return [hx + d * c, hy + d * s];
  });
  const out: number[] = [];
  const tri = (p: number[], q: number[], r: number[]) => out.push(...p, ...q, ...r);
  const T = (p: number[]) => [p[0], p[1], t], B = (p: number[]) => [p[0], p[1], 0];
  for (let i = 0; i < th.length; i++) {
    const j = (i + 1) % th.length;
    const [i0, i1, o0, o1] = [inner[i], inner[j], outer[i], outer[j]];
    tri(T(i0), T(o0), T(o1)); tri(T(i0), T(o1), T(i1));
    tri(B(i0), B(o1), B(o0)); tri(B(i0), B(i1), B(o1));
    tri(B(o0), B(o1), T(o1)); tri(B(o0), T(o1), T(o0));
    tri(B(i1), B(i0), T(i0)); tri(B(i1), T(i0), T(i1));
  }
  return { tris: Float64Array.from(out), count: out.length / 9 };
}

/** Steel-like test material with round numbers. */
const STEEL: Material = { name: 'test steel', E: 200000, nu: 0.3, yield: 250, density: 7850, source: 'test' };

const pct = (a: number, b: number) => ((a / b - 1) * 100).toFixed(2) + '%';

/** Mean of a displacement component over nodes where pick(position) holds. */
function meanDisp(r: FeaResult, comp: number, pick: (p: [number, number, number]) => boolean): number {
  let s = 0, c = 0;
  for (let n = 0; n < r.nodes; n++) if (pick(nodePosition(r, n))) {
    s += r.displacement[n * 3 + comp];
    c++;
  }
  return s / c;
}

describe('element matrices', () => {
  for (const type of ['hex8i', 'hex8'] as const) {
    test(`${type}: symmetric, rigid-body modes are free`, () => {
      const { ke } = elementMatrices(0.3, type);
      for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) assert.ok(Math.abs(ke[i * 24 + j] - ke[j * 24 + i]) < 1e-12);
      const corners = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
      const modes: number[][] = [
        corners.flatMap(() => [1, 0, 0]),
        corners.flatMap(() => [0, 1, 0]),
        corners.flatMap(() => [0, 0, 1]),
        corners.flatMap(([x, y]) => [-y, x, 0]),
        corners.flatMap(([, y, z]) => [0, -z, y]),
        corners.flatMap(([x, , z]) => [z, 0, -x]),
      ];
      for (const m of modes) for (let i = 0; i < 24; i++) {
        let s = 0;
        for (let j = 0; j < 24; j++) s += ke[i * 24 + j] * m[j];
        assert.ok(Math.abs(s) < 1e-10, `rigid mode force ${s}`);
      }
      for (let i = 0; i < 24; i++) assert.ok(ke[i * 25] > 0);
    });
  }
});

describe('voxelize', () => {
  test('a box fills exactly, an overlapping union fills once', () => {
    const v = voxelize(boxMesh([0, 0, 0, 10, 4, 2]), 0.5);
    assert.deepEqual([v.nx, v.ny, v.nz], [20, 8, 4]);
    assert.equal(v.count, 20 * 8 * 4);
    assert.equal(thinnestWall(v), 4);
    const u = voxelize(boxMesh([0, 0, 0, 10, 10, 2], [5, 0, 0, 15, 10, 2]), 1);
    assert.equal(u.count, 15 * 10 * 2);
  });

  test('a plate with a hole keeps its volume', () => {
    const m = plateWithHole(60, 30, 4, 5);
    const v = voxelize(m, 0.5);
    const exact = 60 * 30 * 4 - Math.PI * 25 * 4;
    assert.ok(Math.abs(meshVolume(m) / exact - 1) < 0.01);
    assert.ok(Math.abs((v.count * 0.125) / exact - 1) < 0.02, `voxel volume ${v.count * 0.125} vs ${exact}`);
  });
});

describe('materials', () => {
  test('lookup, aliases and custom', () => {
    assert.equal((materialFor('PETG') as Material).E, MATERIALS.petg.E);
    assert.equal((materialFor('6061') as Material).yield, 276);
    assert.match(materialFor('unobtainium') as string, /Unknown material/);
    assert.equal((materialFor('custom', { E: 1000, yield: 20 }) as Material).nu, 0.3);
    assert.equal(typeof materialFor('custom'), 'string');
  });
});

describe('validation against textbook solutions', () => {
  test('cantilever, tip load: Euler-Bernoulli deflection and bending stress converge, hex8 locks', (t) => {
    const L = 200, b = 10, h = 10, F = 100;
    const mesh = boxMesh([0, 0, 0, L, b, h]);
    const I = (b * h ** 3) / 12;
    const eb = (F * L ** 3) / (3 * STEEL.E * I);
    const G = STEEL.E / (2 * (1 + STEEL.nu));
    const timo = eb + (F * L) / ((5 / 6) * G * b * h);
    const sMid = (6 * F * (L / 2)) / (b * h * h);
    const sRoot = (6 * F * L) / (b * h * h);
    t.diagnostic(`cantilever ${L}×${b}×${h} mm, E ${STEEL.E}, ν ${STEEL.nu}, F ${F} N: δ Euler-Bernoulli ${eb.toFixed(4)} mm, Timoshenko ${timo.toFixed(4)} mm, σ mid-span ${sMid} MPa, σ root ${sRoot} MPa`);
    t.diagnostic('element | through thickness | elements | δ tip (mm) | δ error vs EB | σxx mid-span (MPa) | σ error | design σ (MPa) vs root | iterations | time (s)');
    for (const type of ['hex8i', 'hex8'] as const) for (const n of [2, 4, 6, 8]) {
      const r = analyze(mesh, { material: STEEL, element: type, voxelSize: h / n, fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [0, 0, -F] }] });
      const tip = -meanDisp(r, 2, (p) => Math.abs(p[0] - L) < 1e-6);
      let mid = 0;
      for (let k = 0; k < r.nodes; k++) {
        const p = nodePosition(r, k);
        if (Math.abs(p[0] - L / 2) < 1e-6 && Math.abs(p[2] - h) < 1e-6) mid = Math.max(mid, r.nodeStress[k * 6]);
      }
      t.diagnostic(`${type} | ${n} | ${r.elements} | ${tip.toFixed(4)} | ${pct(tip, eb)} | ${mid.toFixed(2)} | ${pct(mid, sMid)} | ${r.design.value.toFixed(1)} (${pct(r.design.value, sRoot)}) | ${r.iterations} | ${(r.timeMs.total / 1000).toFixed(2)}`);
      assert.ok(r.imbalance < 1e-4, `reaction imbalance ${r.imbalance}`);
      assert.ok(r.converged);
      if (type === 'hex8i') {
        assert.ok(Math.abs(tip / eb - 1) < 0.02, `hex8i n=${n}: ${pct(tip, eb)}`);
        assert.ok(Math.abs(mid / sMid - 1) < 0.02, `hex8i n=${n} mid stress ${pct(mid, sMid)}`);
        if (n >= 4) assert.ok(Math.abs(r.design.value / sRoot - 1) < 0.1, `design stress ${r.design.value} vs root ${sRoot}`);
      } else if (n === 2) assert.ok(tip / eb < 0.92, 'plain hex8 two elements thick should lock (too stiff)');
    }
  });

  test('axial bar: exact elongation and stress', (t) => {
    const L = 100, a = 10, F = 1000;
    const r = analyze(boxMesh([0, 0, 0, L, a, a]), {
      material: STEEL,
      voxelSize: 2,
      // hold x on the end face only (free to contract), plus two points against rigid motion
      fixed: [{ face: 'x-', constrain: 'x' }, { point: [0, 0, 0], constrain: 'yz' }, { point: [0, a, 0], constrain: 'z' }],
      loads: [{ type: 'force', face: 'x+', force: [F, 0, 0] }],
    });
    const exact = (F * L) / (STEEL.E * a * a);
    const end = meanDisp(r, 0, (p) => Math.abs(p[0] - L) < 1e-6);
    t.diagnostic(`axial bar ${L}×${a}×${a}, F ${F} N: δ ${end.toExponential(5)} mm vs FL/EA ${exact.toExponential(5)} (${pct(end, exact)}); σ ${r.design.value.toFixed(3)} vs F/A ${F / a / a} MPa`);
    assert.ok(Math.abs(end / exact - 1) < 1e-3);
    assert.ok(Math.abs(r.design.value / (F / a / a) - 1) < 0.01);
    assert.ok(r.imbalance < 1e-4);
  });

  test('plate with a hole in tension: stress concentration near Kt 3.14 (Heywood, d/W = 0.2)', (t) => {
    const Lx = 120, W = 40, th = 2, d = 8, s0 = 10;
    const ktn = 2 + (1 - d / W) ** 3; // Heywood, on net section
    const expected = s0 * (W / (W - d)) * ktn;
    const m = plateWithHole(Lx, W, th, d / 2);
    t.diagnostic(`plate ${Lx}×${W}×${th}, hole ⌀${d}, σ nominal ${s0} MPa: expected peak ${expected.toFixed(2)} MPa (Kt gross ${(expected / s0).toFixed(3)})`);
    t.diagnostic('voxel | hole ⌀ in voxels | elements | design σ (Kt) | error | surroundings | 99th percentile | iterations | time (s)');
    for (const h of [1, 0.5]) {
      const r = analyze(m, {
        material: STEEL,
        voxelSize: h,
        fixed: [{ face: 'x-', constrain: 'x' }, { point: [0, 0, 0], constrain: 'yz' }, { point: [0, W, 0], constrain: 'z' }],
        loads: [{ type: 'force', face: 'x+', force: [s0 * W * th, 0, 0] }],
      });
      t.diagnostic(`${h} | ${d / h} | ${r.elements} | ${r.design.value.toFixed(2)} (${(r.design.value / s0).toFixed(2)}) | ${pct(r.design.value, expected)} | ${r.surroundings.toFixed(2)} | ${r.percentile99.toFixed(2)} | ${r.iterations} | ${(r.timeMs.total / 1000).toFixed(2)}`);
      assert.ok(r.imbalance < 1e-4);
      // the peak is at the hole, on its sides facing ±y
      assert.ok(Math.abs(r.design.at[0] - Lx / 2) < d / 2 + h && Math.abs(Math.abs(r.design.at[1] - W / 2) - d / 2) < 1.5 * h, `peak at ${r.design.at}`);
      if (h === 0.5) assert.ok(Math.abs(r.design.value / expected - 1) < 0.15, `Kt error ${pct(r.design.value, expected)}`);
    }
  });

  test('own weight: cantilever under gravity, w L⁴ / 8 E I', (t) => {
    const L = 300, b = 20, h = 20;
    const r = analyze(boxMesh([0, 0, 0, L, b, h]), { material: STEEL, voxelSize: 5, fixed: [{ face: 'x-' }], loads: [{ type: 'gravity', accel: [0, 0, -1] }] });
    const w = STEEL.density * 1e-9 * b * h * 9.80665; // N/mm
    const exact = (w * L ** 4) / (8 * STEEL.E * ((b * h ** 3) / 12));
    const tip = -meanDisp(r, 2, (p) => Math.abs(p[0] - L) < 1e-6);
    t.diagnostic(`gravity cantilever: δ ${tip.toExponential(4)} vs ${exact.toExponential(4)} (${pct(tip, exact)}); mass ${r.mass.toFixed(4)} kg; applied ${r.applied[2].toFixed(3)} N`);
    assert.ok(Math.abs(tip / exact - 1) < 0.03);
    assert.ok(Math.abs(r.mass - STEEL.density * L * b * h * 1e-9) < 1e-9);
    assert.ok(Math.abs(-r.applied[2] - r.mass * 9.80665) < 1e-9);
    assert.ok(r.imbalance < 1e-4);
  });
});

describe('loads and supports', () => {
  test('bearing load goes on the half of the hole facing the force; reactions balance', () => {
    const m = plateWithHole(60, 30, 4, 3);
    const r = analyze(m, {
      material: MATERIALS['al6061-t6'],
      voxelSize: 0.5,
      fixed: [{ face: 'x-' }],
      loads: [{ type: 'bearing', point: [30, 15, 0], axis: [0, 0, 1], radius: 3, force: [500, 0, 0] }],
    });
    assert.deepEqual(r.applied.map((v) => Math.round(v)), [500, 0, 0]);
    for (let n = 0; n < r.nodes; n++) if (r.loaded[n]) assert.ok(nodePosition(r, n)[0] >= 30 - 1e-9, 'loaded node on the far side of the hole');
    assert.ok(r.imbalance < 1e-4);
  });

  test('printed post pulled along z: layer adhesion governs', () => {
    const r = analyze(boxMesh([0, 0, 0, 10, 10, 50]), {
      material: MATERIALS.pla,
      voxelSize: 1,
      layerAxis: 'z',
      fixed: [{ face: 'z-' }],
      loads: [{ type: 'force', face: 'z+', force: [0, 0, 400] }],
    });
    // 400 N on 10 × 10 mm = 4 MPa across the layers: SF 45 × 0.6 / 4 = 6.75 (von Mises alone would give 11.25);
    // a little lower next to the held base, where the clamp restrains the Poisson contraction
    assert.equal(r.governing, 'layer adhesion');
    assert.ok(r.safetyFactor > 6 && r.safetyFactor <= 6.8, `SF ${r.safetyFactor}`);
  });

  test('bad input is explained', () => {
    const m = boxMesh([0, 0, 0, 10, 10, 10]);
    assert.throws(() => analyze(m, { material: STEEL, fixed: [], loads: [{ type: 'force', face: 'x+', force: [1, 0, 0] }] }), /No supports/);
    assert.throws(() => analyze(m, { material: STEEL, fixed: [{ box: { min: [50, 50, 50], max: [60, 60, 60] } }], loads: [{ type: 'force', face: 'x+', force: [1, 0, 0] }] }), /touches no surface/);
    assert.throws(() => analyze(m, { material: STEEL, fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [0, 0, 0] }] }), /zero/);
  });

  test('pieces not connected to a support are left out with a warning', () => {
    const r = analyze(boxMesh([0, 0, 0, 20, 5, 5], [40, 0, 0, 50, 5, 5]), { material: STEEL, voxelSize: 1, fixed: [{ face: 'x-' }], loads: [{ type: 'force', box: { min: [20, 0, 0], max: [20, 5, 5] }, force: [0, 0, -10] }] });
    assert.ok(r.warnings.some((w) => /not connected/.test(w)));
    assert.equal(r.elements, 20 * 5 * 5);
  });
});

describe('performance', () => {
  test('about 60k voxels solve in a few seconds', (t) => {
    const r = analyze(boxMesh([0, 0, 0, 300, 20, 20]), { material: MATERIALS.petg, targetElements: 60000, fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [0, 0, -50] }] });
    t.diagnostic(`beam 300×20×20: ${r.elements} elements, ${r.dofs} unknowns, ${r.iterations} iterations; voxelize ${r.timeMs.voxelize.toFixed(0)} ms, setup ${r.timeMs.setup.toFixed(0)} ms, solve ${r.timeMs.solve.toFixed(0)} ms, total ${r.timeMs.total.toFixed(0)} ms`);
    assert.ok(r.elements > 50000 && r.elements < 75000);
    assert.ok(r.timeMs.total < 30000, 'well under the 10 s target on a normal machine; generous for slow CI');
  });
});

describe('CadSimulate tool', () => {
  function stateWith(meshes: Mesh[], names: string[]): CadState {
    const state = new CadState(() => ({}));
    state.last = {
      script: 'part.py',
      kernel: {} as LastBuild['kernel'],
      report: { ok: true, kernel: 'test', bodies: names.map((name) => ({ name, files: {} })), warnings: [], output: '', elapsedMs: 0 },
      meshes,
      outDir: tempProject(),
      formats: [],
    };
    return state;
  }

  test('reports a verdict and paints the stress', async () => {
    const mesh = boxMesh([0, 0, 0, 100, 20, 6]);
    const state = stateWith([mesh], ['shelf bracket']);
    let painted: Overlay | undefined;
    state.onOverlay((o) => (painted = o));
    const tool = cadSimulateTool(state);
    assert.equal(tool.isReadOnly({} as never), true);
    assert.equal(tool.permission?.({} as never, makeContext(tempProject())), null);
    const res = await tool.execute(
      { material: 'petg', fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [0, 0, -49] }], resolution: 'draft' },
      makeContext(tempProject()),
    );
    assert.ok(!res.isError, res.content);
    assert.match(res.content, /Safety factor: [\d.]+ .*→ (PASS|MARGINAL|FAIL)/);
    assert.match(res.content, /Self-check: the supports carry/);
    assert.match(res.content, /Across layers \(z, assumed/);
    assert.match(res.content, /Limits:/);
    // hand calc: σ = 6 F L / (b h²) = 6·49·100 / (20·36) = 40.8 MPa ≈ PETG strength: should not pass a target of 2
    assert.match(res.summary ?? '', /MARGINAL|FAIL/);
    assert.ok(painted);
    assert.equal(painted!.values[0]!.length * 3, painted!.geometry![0]!.length, "values follow the refined geometry");
    assert.ok(painted!.values[0]!.length >= mesh.count * 3);
    assert.equal(painted!.forBuild, state.last!.meshes);
    assert.equal(painted!.limit, MATERIALS.petg.yield / 2);
  });

  test('errors without a build, with an unknown body or material', async () => {
    const ctx = makeContext(tempProject());
    const empty = cadSimulateTool(new CadState(() => ({})));
    assert.ok((await empty.execute({ material: 'pla', fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [1, 0, 0] }] }, ctx)).isError);
    const tool = cadSimulateTool(stateWith([boxMesh([0, 0, 0, 10, 10, 10])], ['a']));
    assert.match((await tool.execute({ body: 'b', material: 'pla', fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [1, 0, 0] }] }, ctx)).content, /No body "b"/);
    assert.match((await tool.execute({ material: 'wood', fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [1, 0, 0] }] }, ctx)).content, /Unknown material/);
  });

  test('stress maps onto the surface of the part', () => {
    const mesh = boxMesh([0, 0, 0, 100, 10, 10]);
    const r = analyze(mesh, { material: STEEL, voxelSize: 2.5, fixed: [{ face: 'x-' }], loads: [{ type: 'force', face: 'x+', force: [0, 0, -100] }] });
    const v = stressOnMesh(r, mesh);
    assert.equal(v.length, mesh.count * 3);
    for (const x of v) assert.ok(Number.isFinite(x) && x >= 0);
  });
});

describe('simulate-and-optimize skill', () => {
  test('ships with a description and covers loads, supports and the iterate loop', () => {
    const skill = loadSkills(tempProject(), false, [builtinSkillsDir()]).find((s) => s.name === 'simulate-and-optimize');
    assert.ok(skill, 'skill is listed');
    assert.ok(skill.description.length > 40);
    for (const word of ['49 N', 'bearing', 'constrain', 'Singularities', 'fine', 'rib', '6 F L / (b h²)', 'layers']) assert.ok(skill.body.includes(word), `mentions ${word}`);
  });
});
