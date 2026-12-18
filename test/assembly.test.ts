/**
 * Assembly checks (src/cad/assembly.ts, CadAssembly): interference, clearance, motion sweeps,
 * mass properties and BOM grouping, against hand-computed answers.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { Mesh } from '../src/cad/mesh.ts';
import type { Vec3 } from '../src/cad/kernel.ts';
import {
  checkInterference,
  groupBodies,
  interferenceField,
  massProperties,
  minGap,
  motionAt,
  overlapVolume,
  prepareBody,
  principalMoments,
  Solid,
  sweep,
  wingPlanform,
} from '../src/cad/assembly.ts';
import { cadAssemblyTool } from '../src/cad/assemblytool.ts';
import { transformMesh } from '../src/cad/scan.ts';
import { CadState, type LastBuild } from '../src/cad/tools.ts';
import { makeContext, tempProject } from './helpers.ts';

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Mesh {
  const p = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7]];
  const out: number[] = [];
  for (const [a, b, c, d] of quads) out.push(...p[a!]!, ...p[b!]!, ...p[c!]!, ...p[a!]!, ...p[c!]!, ...p[d!]!);
  return { tris: Float64Array.from(out), count: out.length / 9 };
}

function cylinder(cx: number, cy: number, r: number, z0: number, z1: number, n = 256): Mesh {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n, b = (2 * Math.PI * (i + 1)) / n;
    const p0 = [cx + r * Math.cos(a), cy + r * Math.sin(a)], p1 = [cx + r * Math.cos(b), cy + r * Math.sin(b)];
    out.push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z0, p1[0]!, p1[1]!, z1);
    out.push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z1, p0[0]!, p0[1]!, z1);
    out.push(cx, cy, z1, p0[0]!, p0[1]!, z1, p1[0]!, p1[1]!, z1);
    out.push(cx, cy, z0, p1[0]!, p1[1]!, z0, p0[0]!, p0[1]!, z0);
  }
  return { tris: Float64Array.from(out), count: out.length / 9 };
}

const near = (a: number, b: number, tol: number, msg?: string) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b} (±${tol})`);

function fakeBuild(dir: string, meshes: Mesh[], names: string[]): LastBuild {
  const script = path.join(dir, 'asm.py');
  fs.writeFileSync(script, '# assembly\n');
  return {
    script,
    kernel: { name: 'fake' } as unknown as LastBuild['kernel'],
    report: { ok: true, kernel: 'fake', bodies: names.map((name) => ({ name, files: {} })), warnings: [], output: '', elapsedMs: 0 },
    meshes,
    outDir: path.join(dir, 'out'),
    formats: ['stl'],
  };
}

describe('inside tests and overlap', () => {
  test('a point is inside a box and a cylinder', () => {
    const s = new Solid(box(0, 0, 0, 10, 10, 10));
    assert.equal(s.inside(5, 5, 5), true);
    assert.equal(s.inside(5, 5, 11), false);
    assert.equal(s.inside(-1, 5, 5), false);
    const c = new Solid(cylinder(0, 0, 5, 0, 10));
    assert.equal(c.inside(0, 0, 5), true);
    assert.equal(c.inside(4.9, 0, 5), true);
    assert.equal(c.inside(4, 4, 5), false);
  });

  test('two overlapping boxes: exact overlap volume and location', () => {
    const a = new Solid(box(0, 0, 0, 10, 10, 10));
    const b = new Solid(box(6, 7, -2, 16, 12, 4));
    const o = overlapVolume(a, b)!;
    near(o.volume, 4 * 3 * 4, 48 * 0.02);
    near(o.centre[0], 8, 0.05);
    near(o.centre[1], 8.5, 0.05);
    near(o.centre[2], 2, 0.05);
  });

  test('box against a cylinder: overlap within a few percent', () => {
    // Cylinder r 3 centred on the box edge x = 10: half of it is inside the box.
    const a = new Solid(box(0, 0, 0, 10, 10, 10));
    const c = new Solid(cylinder(10, 5, 3, 2, 8));
    const o = overlapVolume(a, c)!;
    const exact = (Math.PI * 9 * 6) / 2;
    near(o.volume, exact, exact * 0.03);
  });

  test('faces that only touch have no overlap', () => {
    assert.equal(overlapVolume(new Solid(box(0, 0, 0, 10, 10, 10)), new Solid(box(0, 0, 10, 10, 10, 20)), 0.01), undefined);
    assert.equal(overlapVolume(new Solid(box(0, 0, 0, 10, 10, 10)), new Solid(box(10, 0, 0, 20, 10, 10)), 0.01), undefined);
  });
});

describe('clearance and classification', () => {
  test('a lid lip 0.2 mm too tight per side is interference, not contact', () => {
    // A hollow box (70 x 50 inside, 2 mm walls) and a lid lip 70.4 x 50.4 outside, 1.2 mm thick, 4 deep.
    const tris = (...ms: Mesh[]): Mesh => {
      const all = ms.flatMap((m) => Array.from(m.tris));
      return { tris: Float64Array.from(all), count: all.length / 9 };
    };
    const ring = (o: number[], i: number[], z0: number, z1: number): Mesh => {
      // Four walls of a rectangular ring as closed boxes.
      const [ox0, oy0, ox1, oy1] = o, [ix0, iy0, ix1, iy1] = i;
      return tris(box(ox0!, oy0!, z0, ox1!, iy0!, z1), box(ox0!, iy1!, z0, ox1!, oy1!, z1), box(ox0!, iy0!, z0, ix0!, iy1!, z1), box(ix1!, iy0!, z0, ox1!, iy1!, z1));
    };
    const base = prepareBody('base', ring([-37, -27, 37, 27], [-35, -25, 35, 25], 0, 27));
    const lip = prepareBody('lip', ring([-35.2, -25.2, 35.2, 25.2], [-34, -24, 34, 24], 23, 27));
    const [pair] = checkInterference([base, lip]);
    assert.equal(pair!.kind, 'interfering');
    near(pair!.overlap!.typicalDepth!, 0.2, 0.02, 'per-side interference');
    near(pair!.overlap!.volume, 2 * (70.4 + 50) * 0.2 * 4, 20, 'overlap volume');
  });

  test('separated boxes: exact clearance', () => {
    const a = prepareBody('a', box(0, 0, 0, 10, 10, 10));
    const b = prepareBody('b', box(10.15, 2, 3, 20, 8, 7));
    const g = minGap(a, b, 5)!;
    near(g.distance, 0.15, 1e-9);
    const diag = prepareBody('c', box(12, 13, 0, 20, 20, 10));
    // Corner (10,10) to corner (12,13) in xy: sqrt(4 + 9).
    near(minGap(a, diag, 10)!.distance, Math.sqrt(13), 1e-9);
  });

  test('interfering, touching, close and clear pairs', () => {
    const bodies = [
      prepareBody('base', box(0, 0, 0, 10, 10, 10)),
      prepareBody('peg', box(4, 4, 8, 6, 6, 15)),
      prepareBody('lid', box(0, 0, 15, 10, 10, 17)),
      prepareBody('side', box(10.1, 0, 0, 12, 10, 10)),
      prepareBody('far', box(50, 50, 50, 52, 52, 52)),
    ];
    const r = checkInterference(bodies, { clearance: 0.2 });
    const kind = (a: string, b: string) => {
      const i = bodies.findIndex((x) => x.name === a), j = bodies.findIndex((x) => x.name === b);
      return r.find((p) => (p.a === i && p.b === j) || (p.a === j && p.b === i))!;
    };
    const pegBase = kind('base', 'peg');
    assert.equal(pegBase.kind, 'interfering');
    near(pegBase.overlap!.volume, 2 * 2 * 2, 0.08);
    assert.equal(kind('peg', 'lid').kind, 'touching');
    assert.equal(kind('base', 'side').kind, 'close');
    near(kind('base', 'side').gap!.distance, 0.1, 1e-9);
    assert.equal(kind('base', 'far').kind, 'clear');
    const field = interferenceField(bodies, 1);
    assert.equal(field.values[1]!.length * 3, field.geometry[1]!.length);
    assert.ok(field.values[1]!.length > bodies[1]!.mesh.count * 3, 'painted on a refined mesh');
    assert.ok(field.values[1]!.reduce((m, x) => Math.max(m, x), -Infinity) > 0.5, 'the peg is painted as colliding');
    assert.ok(field.values[4]!.reduce((m, x) => Math.max(m, x), -Infinity) <= -1 + 1e-6, 'the far box is clear');
  });
});

describe('motion sweeps', () => {
  // A 20 x 10 x 2 lid hinged on the y axis at the origin, lifting its +x end (rotation about -y),
  // and a stop block whose face is at x = -5. The lid's outer corner (20, 2) reaches x = -5 when
  // 20 cos θ - 2 sin θ = -5.
  const lid = box(0, 0, 0, 20, 10, 2);
  const block = box(-15, -2, -1, -5, 12, 30);
  const base = box(0, 0, -5, 20, 10, 0);
  const analytic = (() => {
    let lo = 90, hi = 180;
    for (let i = 0; i < 60; i++) {
      const m = (lo + hi) / 2, t = (m * Math.PI) / 180;
      if (20 * Math.cos(t) - 2 * Math.sin(t) > -5) lo = m;
      else hi = m;
    }
    return lo;
  })();

  test('a hinged lid hits its stop at the analytic angle', () => {
    const r = sweep(prepareBody('lid', lid), [prepareBody('base', base), prepareBody('block', block)], { type: 'rotate', axis: [0, -1, 0], point: [0, 0, 0] }, [-30, 180], { steps: 100 });
    assert.equal(r.start, undefined);
    assert.ok(r.forward, 'hits the block opening');
    assert.equal(r.forward!.with, 1);
    // Contact is "more than 0.01 mm deep": ~0.03° after the geometric touch.
    near(r.forward!.t, analytic, 0.1, 'opening contact');
    // Closing, it presses into the base at once.
    assert.ok(r.backward && r.backward.with === 0);
    near(r.backward!.t, 0, 0.1, 'closing contact');
    assert.ok(r.ms < 2000, `sweep took ${r.ms} ms`);
  });

  test('a slider stops at the analytic distance; free when nothing is in the way', () => {
    const slider = prepareBody('slider', box(0, 0, 0, 5, 5, 5));
    const wall = prepareBody('wall', box(17, -10, -10, 20, 10, 10));
    const r = sweep(slider, [wall], { type: 'translate', axis: [1, 0, 0] }, [-20, 30], { steps: 50 });
    near(r.forward!.t, 12, 0.02);
    assert.equal(r.backward, undefined);
  });

  test('motionAt rotates about an axis through a point', () => {
    const m = motionAt({ type: 'rotate', axis: [0, 0, 1], point: [1, 0, 0] }, 90);
    const p = [2, 0, 0];
    const q = [m.r[0]! * p[0]! + m.r[1]! * p[1]! + m.r[2]! * p[2]! + m.t[0], m.r[3]! * p[0]! + m.r[4]! * p[1]! + m.r[5]! * p[2]! + m.t[1]];
    near(q[0]!, 1, 1e-12);
    near(q[1]!, 1, 1e-12);
  });

  test('a 100-step sweep of a finely meshed part is fast', () => {
    const disc = cylinder(0, 0, 10, 0, 3, 2048); // 8192 triangles
    const post = cylinder(25, 0, 4, -10, 10, 2048);
    const r = sweep(prepareBody('disc', disc), [prepareBody('post', post)], { type: 'translate', axis: [1, 0, 0] }, [0, 20], { steps: 100 });
    near(r.forward!.t, 11, 0.02);
    assert.ok(r.ms < 3000, `sweep took ${r.ms} ms`);
  });
});

describe('mass properties', () => {
  test('box: volume, centroid and inertia match the formulas', () => {
    const p = massProperties(box(1, 2, 3, 11, 22, 33));
    near(p.volume, 6000, 1e-6);
    assert.deepEqual(p.centroid.map((v) => Math.round(v * 1e9) / 1e9), [6, 12, 18]);
    const V = 6000;
    near(p.inertia[0]![0]!, (V * (20 * 20 + 30 * 30)) / 12, 1e-3);
    near(p.inertia[1]![1]!, (V * (10 * 10 + 30 * 30)) / 12, 1e-3);
    near(p.inertia[2]![2]!, (V * (10 * 10 + 20 * 20)) / 12, 1e-3);
    near(p.inertia[0]![1]!, 0, 1e-3);
  });

  test('turned box: principal moments do not change', () => {
    const m = transformMesh(box(0, 0, 0, 10, 20, 30), motionAt({ type: 'rotate', axis: [1, 2, 3], point: [4, 5, 6] }, 37));
    const pm = principalMoments(massProperties(m).inertia).moments;
    const V = 6000;
    const expect = [(V * (100 + 400)) / 12, (V * (100 + 900)) / 12, (V * (400 + 900)) / 12];
    pm.forEach((v, i) => near(v, expect[i]!, expect[i]! * 1e-9));
  });

  test('cylinder: matches πr²h and m(3r²+h²)/12 within the faceting error', () => {
    const r = 5, h = 20;
    const p = massProperties(cylinder(0, 0, r, 0, h, 512));
    const V = Math.PI * r * r * h;
    near(p.volume, V, V * 1e-3);
    near(p.centroid[2], 10, 1e-9);
    near(p.inertia[2]![2]!, (V * r * r) / 2, ((V * r * r) / 2) * 2e-3);
    near(p.inertia[0]![0]!, (V * (3 * r * r + h * h)) / 12, ((V * (3 * r * r + h * h)) / 12) * 2e-3);
  });
});

describe('BOM grouping', () => {
  test('identical parts group even when moved and turned', () => {
    const spacer = cylinder(0, 0, 3, 0, 8, 64);
    const meshes = [
      box(0, 0, 0, 40, 30, 4),
      spacer,
      transformMesh(spacer, motionAt({ type: 'translate', axis: [1, 0, 0] }, 30)),
      transformMesh(spacer, motionAt({ type: 'rotate', axis: [1, 0, 0], point: [0, 0, 0] }, 90)),
      cylinder(0, 0, 3, 0, 8.5, 64),
    ];
    const g = groupBodies(meshes);
    assert.deepEqual(g.map((x) => x.members), [[0], [1, 2, 3], [4]]);
  });
});

describe('CadAssembly tool', () => {
  test('interference sets an overlay; bom writes files with bought parts; mass reports grams', async () => {
    const dir = tempProject();
    const ctx = makeContext(dir);
    const state = new CadState(() => ({}));
    const meshes = [box(0, 0, 0, 40, 30, 4), cylinder(5, 5, 3, 4, 12, 64), cylinder(35, 5, 3, 3.5, 11.5, 64)];
    state.setLast(fakeBuild(dir, meshes, ['plate', 'standoff', 'standoff']));
    fs.writeFileSync(path.join(dir, 'asm.bom.json'), JSON.stringify([{ name: 'cap screw', qty: 2, standard: 'ISO 4762 M3x10', material: 'steel 8.8' }]));
    const tool = cadAssemblyTool(state);
    const r1 = await tool.execute({ what: 'interference' }, ctx);
    assert.match(r1.content, /INTERFERING \(1\)/);
    assert.match(r1.content, /plate \/ standoff#2/);
    assert.match(r1.content, /TOUCHING/);
    assert.ok(state.overlay && state.overlay.scale === 'diverging');

    const r2 = await tool.execute({ what: 'bom', material: 'PETG' }, ctx);
    assert.ok(!r2.isError, r2.content);
    assert.match(r2.content, /2 x standoff/);
    assert.match(r2.content, /2 x cap screw\s+\[ISO 4762 M3x10\]/);
    const csv = fs.readFileSync(path.join(dir, 'out', 'bom.csv'), 'utf8');
    assert.match(csv, /ISO 4762 M3x10/);
    assert.ok(fs.existsSync(path.join(dir, 'out', 'bom.md')));

    const r3 = await tool.execute({ what: 'mass', material: 'aluminium' }, ctx);
    // plate 40*30*4 = 4800 mm³ * 2.7 g/cm³ = 12.96 g
    assert.match(r3.content, /plate \(aluminium\): 4800 mm³, 12\.96 g, CoG \(20, 15, 2\)/);
    assert.match(r3.content, /Total:/);

    const r4 = await tool.execute({ what: 'motion', body: 'standoff#1', motion: 'translate', axis: [0, 0, 1], range: [-5, 5] }, ctx);
    assert.match(r4.content, /Towards -5 mm: free 0 mm..-?0(\.\d+)? mm; hits "plate"/);
    assert.match(r4.content, /Towards 5 mm: free all the way/);
  });
});

/** A straight wing: a convex airfoil-like section (x, z) extruded along y over [y0, y1]. */
function wing(section: [number, number][], y0: number, y1: number): Mesh {
  const t: number[] = [];
  const P = (i: number, y: number): Vec3 => [section[i]![0], y, section[i]![1]];
  const tri = (a: Vec3, b: Vec3, c: Vec3) => t.push(...a, ...b, ...c);
  const n = section.length;
  for (let i = 1; i < n - 1; i++) { tri(P(0, y0), P(i, y0), P(i + 1, y0)); tri(P(0, y1), P(i + 1, y1), P(i, y1)); }
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; tri(P(i, y0), P(j, y0), P(j, y1)); tri(P(i, y0), P(j, y1), P(i, y1)); }
  return { tris: Float64Array.from(t), count: t.length / 9 };
}
// Thick near the front (x = 200), thin at the back (x = 350): chord 150, like an airfoil.
const SECTION: [number, number][] = [[200, 50], [215, 56], [245, 58], [350, 50.5], [350, 49.5], [245, 44], [215, 45]];

describe('aircraft balance', () => {
  test('wingPlanform: span, area, MAC and its leading edge for a straight wing', () => {
    const w = wingPlanform(wing(SECTION, -500, 500))!;
    assert.ok(w);
    assert.equal(w.spanAxis, 1);
    assert.equal(w.chordAxis, 0);
    near(w.span, 1000, 1e-6);
    near(w.area, 150000, 5);
    near(w.mac, 150, 0.01);
    near(w.macLe, 200, 0.01);
    assert.equal(w.forward, 1);
    // The same wing turned 180° about z: leading edge at the high end.
    const flipped = wingPlanform(transformMesh(wing(SECTION, -500, 500), { r: [-1, 0, 0, 0, -1, 0, 0, 0, 1], t: [0, 0, 0] }))!;
    assert.equal(flipped.forward, -1);
    near(flipped.macLe, -200, 0.01);
    assert.equal(wingPlanform(box(0, 0, 0, 40, 30, 4)), undefined);
  });

  test('CadAssembly mass: a tail-heavy plane, the suggested battery move balances it', async () => {
    const dir = tempProject();
    const ctx = makeContext(dir);
    const state = new CadState(() => ({}));
    const tool = cadAssemblyTool(state);
    const build = (bx: number) => {
      state.setLast(fakeBuild(dir, [wing(SECTION, -500, 500), box(0, -30, 0, 700, 30, 40), box(bx - 50, -15, 5, bx + 50, 15, 30)], ['wing', 'fuselage', 'battery']));
    };
    const materials = { wing: 'balsa', fuselage: 'balsa', battery: 'LiPo' };
    build(420);
    const r1 = await tool.execute({ what: 'mass', materials }, ctx);
    assert.ok(!r1.isError, r1.content);
    assert.match(r1.content, /mean aerodynamic chord 150 mm with its leading edge at x = 200/);
    assert.match(r1.content, /Tail-heavy/);
    const m = /move battery \(\d+ g\) (\d+) mm forward/.exec(r1.content);
    assert.ok(m, r1.content);
    build(420 - Number(m[1]));
    const r2 = await tool.execute({ what: 'mass', materials }, ctx);
    assert.match(r2.content, /CoG at 28% MAC/);
    assert.match(r2.content, /Balanced/);
  });
});
