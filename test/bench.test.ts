/**
 * opencad bench graders: the engineering checks in part specs (strength, assembly, mass, balance,
 * reference shape, hole patterns) on synthetic meshes with known answers, the bench's tables,
 * saved runs and comparisons, and the oracle on a few cheap tasks when a build123d Python is set
 * in COCO_TEST_PYTHON.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import {
  agentSpec,
  benchTasks,
  compareRuns,
  formatBench,
  formatOracle,
  loadRun,
  oracleOk,
  oracleScripts,
  resultsFile,
  runOracle,
  saveRun,
  type TaskResult,
} from '../src/cad/bench.ts';
import type { BodyReport, Vec3 } from '../src/cad/kernel.ts';
import { mergeMeshes, type Mesh } from '../src/cad/mesh.ts';
import { transformMesh } from '../src/cad/scan.ts';
import { runChecks, type BuiltPart, type PartSpec } from '../src/cad/spec.ts';
import { tempProject } from './helpers.ts';

// ------------------------------------------------------------------ synthetic meshes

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

/** A closed cylinder along z; `inward` flips it into a hole's wall, for sections. */
function cylinder(cx: number, cy: number, r: number, z0: number, z1: number, inward = false, n = 96): Mesh {
  const out: number[] = [];
  const push = (...v: number[]) => out.push(...v);
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n, b = (2 * Math.PI * (i + 1)) / n;
    const p0 = [cx + r * Math.cos(a), cy + r * Math.sin(a)], p1 = [cx + r * Math.cos(b), cy + r * Math.sin(b)];
    push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z0, p1[0]!, p1[1]!, z1);
    push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z1, p0[0]!, p0[1]!, z1);
    push(cx, cy, z1, p0[0]!, p0[1]!, z1, p1[0]!, p1[1]!, z1);
    push(cx, cy, z0, p1[0]!, p1[1]!, z0, p0[0]!, p0[1]!, z0);
  }
  if (inward) for (let t = 0; t < out.length; t += 9) for (let k = 0; k < 3; k++) [out[t + 3 + k], out[t + 6 + k]] = [out[t + 6 + k]!, out[t + 3 + k]!];
  return { tris: Float64Array.from(out), count: out.length / 9 };
}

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
// Thick near the front (x = 200), thin at the back (x = 350): chord 150, leading edge at x = 200.
const SECTION: [number, number][] = [[200, 50], [215, 56], [245, 58], [350, 50.5], [350, 49.5], [245, 44], [215, 45]];

function part(meshes: Mesh[], names = meshes.map((_, i) => `body${i + 1}`), baseDir?: string): BuiltPart {
  const bodies: BodyReport[] = names.map((name) => ({ name, files: {} }));
  return { bodies, meshes, caps: { brep: false, formats: ['stl'] }, kernel: 'test', baseDir };
}

function checks(spec: PartSpec, p: BuiltPart) {
  const all = runChecks(spec, p);
  return Object.fromEntries(all.map((c) => [c.name, c]));
}

function writeStl(file: string, mesh: Mesh): void {
  const buf = Buffer.alloc(84 + mesh.count * 50);
  buf.writeUInt32LE(mesh.count, 80);
  for (let i = 0; i < mesh.count; i++) for (let k = 0; k < 9; k++) buf.writeFloatLE(mesh.tris[i * 9 + k]!, 84 + i * 50 + 12 + k * 4);
  fs.writeFileSync(file, buf);
}

// ------------------------------------------------------------------ checks

describe('spec check: strength', () => {
  // A PLA cantilever, 100 x 10 x 10 mm, held at x = 0 and pushed down at the tip.
  const beam = box(0, 0, 0, 100, 10, 10);
  const spec = (force: number, min = 2): PartSpec => ({
    strength: { material: 'pla', fixed: ['x-'], loads: [{ force: [0, 0, -force], box: { min: [95, -1, 9], max: [101, 11, 11] } }], minSafetyFactor: min, resolution: 'draft' },
  });

  test('passes a light load and fails a heavy one, with the safety factor in the detail', () => {
    // Beam theory: σ = 6 F L / (b h²) = 0.6 F MPa at the root; PLA 45 MPa, across layers 27 MPa.
    const light = checks(spec(10), part([beam])).strength!;
    assert.equal(light.status, 'pass', light.detail);
    const sf = Number(/safety factor ([\d.]+)/.exec(light.detail)![1]);
    assert.ok(sf > 3 && sf < 9, light.detail);
    const heavy = checks(spec(100), part([beam])).strength!;
    assert.equal(heavy.status, 'fail', heavy.detail);
    assert.match(heavy.detail, /want ≥ 2/);
  });

  test('a load that touches nothing fails with the reason instead of throwing', () => {
    const r = checks({ strength: { material: 'pla', fixed: ['x-'], loads: [{ force: [0, 0, -10], box: { min: [500, 500, 500], max: [501, 501, 501] } }], resolution: 'draft' } }, part([beam])).strength!;
    assert.equal(r.status, 'fail');
    assert.match(r.detail, /touches no surface/);
    const unknown = checks({ strength: { material: 'unobtainium', fixed: ['x-'], loads: [] } }, part([beam])).strength!;
    assert.equal(unknown.status, 'fail');
    assert.match(unknown.detail, /Unknown material/);
  });
});

describe('spec check: assembly', () => {
  test('overlap, touching and clearance between bodies', () => {
    const base = box(0, 0, 0, 20, 20, 10);
    // Sitting on top: touching is not interference.
    const onTop = checks({ assembly: { noInterference: true } }, part([base, box(0, 0, 10, 20, 20, 12)]));
    assert.equal(onTop['no interference']!.status, 'pass', onTop['no interference']!.detail);
    // Sunk 1 mm in: 400 mm³ of overlap.
    const sunk = checks({ assembly: { noInterference: true } }, part([base, box(0, 0, 9, 20, 20, 12)], ['box', 'lid']));
    assert.equal(sunk['no interference']!.status, 'fail');
    assert.match(sunk['no interference']!.detail, /box \/ lid overlap 4\d\d/);
    // The same overlap passes when it is declared noise.
    assert.equal(checks({ assembly: { noInterference: true, ignoreBelow: 1000 } }, part([base, box(0, 0, 9, 20, 20, 12)]))['no interference']!.status, 'pass');
  });

  test('minimum clearance, for all pairs or the listed ones', () => {
    const a = box(0, 0, 0, 10, 10, 10), b = box(10.5, 0, 0, 20, 10, 10), c = box(30, 0, 0, 40, 10, 10);
    const ok = checks({ assembly: { minClearance: 0.3 } }, part([a, b, c]))['clearance ≥ 0.3 mm']!;
    assert.equal(ok.status, 'pass', ok.detail);
    assert.match(ok.detail, /tightest gap 0\.5/);
    const tight = checks({ assembly: { minClearance: 1 } }, part([a, b, c], ['a', 'b', 'c']))['clearance ≥ 1 mm']!;
    assert.equal(tight.status, 'fail');
    assert.match(tight.detail, /a \/ b 0\.5 mm/);
    // Only b / c is asked about: it is 10 mm apart.
    assert.equal(checks({ assembly: { minClearance: 1, pairs: [['b', 'c']] } }, part([a, b, c], ['a', 'b', 'c']))['clearance ≥ 1 mm']!.status, 'pass');
    // Touching counts as no clearance.
    assert.equal(checks({ assembly: { minClearance: 0.2 } }, part([a, box(10, 0, 0, 20, 10, 10)]))['clearance ≥ 0.2 mm']!.status, 'fail');
  });

  test('a single body cannot be checked as an assembly', () => {
    const r = runChecks({ assembly: { noInterference: true } }, part([box(0, 0, 0, 1, 1, 1)])).find((c) => c.name === 'assembly')!;
    assert.equal(r.status, 'fail');
    assert.match(r.detail, /separate bodies/);
  });

  test('touching bodies are each a closed solid', () => {
    const r = checks({}, part([box(0, 0, 0, 10, 10, 10), box(0, 0, 10, 10, 10, 12)]))['closed solid']!;
    assert.equal(r.status, 'pass', r.detail);
  });
});

describe('spec check: mass and centre of gravity', () => {
  // 10 mm PLA cube: 1000 mm³ × 1.24 g/cm³ = 1.24 g. 10 mm steel cube: 7.85 g.
  const pla = box(0, 0, 0, 10, 10, 10), steel = box(0, 0, 10, 10, 10, 20);

  test('grams from the volume and each body\'s material', () => {
    const one = checks({ mass: { material: 'pla', min: 1.2, max: 1.3 } }, part([pla])).mass!;
    assert.equal(one.status, 'pass', one.detail);
    assert.match(one.detail, /1\.24 g/);
    const two = checks({ mass: { material: 'pla', materials: { weight: 'steel' }, max: 5 } }, part([pla, steel], ['shell', 'weight'])).mass!;
    assert.equal(two.status, 'fail');
    assert.match(two.detail, /9\.09 g/);
    assert.equal(checks({ mass: { density: 2, min: 1.9, max: 2.1 } }, part([pla])).mass!.status, 'pass');
  });

  test('centre of gravity bounds per axis', () => {
    // CoG z = (1.24 × 5 + 7.85 × 15) / 9.09 = 13.64
    const cog = (max: number) => checks({ mass: { material: 'pla', materials: { weight: 'steel' }, cog: { z: { max }, x: { min: 4, max: 6 } } } }, part([pla, steel], ['shell', 'weight']))['centre of gravity']!;
    assert.equal(cog(14).status, 'pass', cog(14).detail);
    assert.equal(cog(13).status, 'fail');
    assert.match(cog(13).detail, /z 13\.6 \(want ≤ 13\)/);
  });

  test('a body with no material or an unknown one fails the check with the reason', () => {
    assert.match(checks({ mass: { max: 1 } }, part([pla], ['shell'])).mass!.detail, /no material for shell/);
    assert.match(checks({ mass: { material: 'cheese', max: 1 } }, part([pla])).mass!.detail, /unknown material "cheese"/);
  });
});

describe('spec check: balance', () => {
  // Wing (leading edge x = 200, chord 150) with a heavy block for a battery; the wing is foam.
  const w = wing(SECTION, -500, 500);
  const plane = (x: number) => part([w, box(x - 10, -10, 30, x + 10, 10, 50)], ['wing', 'battery']);
  const spec = { balance: { wing: 'wing', materials: { wing: 'epo foam', battery: 'steel' }, macPercent: [25, 33] as [number, number] } };

  test('the CoG on the mean aerodynamic chord', () => {
    // 45 g of wing centred near x = 262 and 63 g of steel at x = 246: the CoG is about 29% of the chord behind 200.
    const ok = checks(spec, plane(246)).balance!;
    assert.equal(ok.status, 'pass', ok.detail);
    assert.match(ok.detail, /mean aerodynamic chord/);
    const pct = Number(/at ([\d.]+)%/.exec(ok.detail)![1]);
    assert.ok(pct > 25 && pct < 33, ok.detail);
    const tail = checks(spec, plane(300)).balance!;
    assert.equal(tail.status, 'fail');
  });

  test('no such wing, or a body that is not a wing', () => {
    assert.match(checks({ balance: { ...spec.balance, wing: 'wings' } }, plane(246)).balance!.detail, /no body "wings"/);
    assert.match(checks({ balance: { ...spec.balance, wing: 'battery' } }, plane(246)).balance!.detail, /does not look like a wing/);
  });
});

describe('spec check: reference shape', () => {
  // Asymmetric: a block with a smaller block off one corner, so alignment has one answer.
  const shape = mergeMeshes([box(0, 0, 0, 60, 30, 10), box(45, 30, 0, 60, 45, 20)]);
  const dir = tempProject();
  writeStl(path.join(dir, 'shape.stl'), shape);
  const turned = transformMesh(shape, { r: [0, -1, 0, 1, 0, 0, 0, 0, 1], t: [100, 20, 5] });

  test('the same shape, moved and turned, matches after alignment', () => {
    const r = checks({ reference: { file: 'shape.stl', maxDeviation: 0.2 } }, part([turned], undefined, dir))['reference shape']!;
    assert.equal(r.status, 'pass', r.detail);
    assert.match(r.detail, /95th percentile deviation from shape\.stl/);
  });

  test('without alignment the moved shape is far off', () => {
    const r = checks({ reference: { file: path.join(dir, 'shape.stl'), maxDeviation: 0.2, align: false } }, part([turned]))['reference shape']!;
    assert.equal(r.status, 'fail', r.detail);
  });

  test('a missing feature shows up from the reference side', () => {
    const r = checks({ reference: { file: 'shape.stl', maxDeviation: 0.5 } }, part([box(0, 0, 0, 60, 30, 10)], undefined, dir))['reference shape']!;
    assert.equal(r.status, 'fail', r.detail);
    // Every point of the build is on the reference; the reference's small block is not on the build.
    const [toRef, fromRef] = [...r.detail.matchAll(/([\d.]+) mm (build|reference) →/g)].map((m) => Number(m[1]));
    assert.ok(toRef! < 0.5 && fromRef! > 0.5, r.detail);
  });

  test('a missing reference file fails the check', () => {
    const r = checks({ reference: { file: 'nope.stl', maxDeviation: 1 } }, part([shape], undefined, dir))['reference shape']!;
    assert.equal(r.status, 'fail');
  });
});

describe('spec check: hole pattern', () => {
  // A 60 x 50 plate with four 4 mm holes on a 40 x 30 rectangle (diagonal 50).
  const plate = mergeMeshes([box(-30, -25, 0, 30, 25, 5), ...[[-20, -15], [20, -15], [-20, 15], [20, 15]].map(([x, y]) => cylinder(x!, y!, 2, 0, 5, true))]);
  test('centre spacing matches the pattern in any order', () => {
    const ok = checks({ holes: [{ diameter: 4, count: 4, spacing: [50, 30, 40, 30, 40, 50] }] }, part([plate]))['holes ⌀4 along z']!;
    assert.equal(ok.status, 'pass', ok.detail);
    assert.match(ok.detail, /centre spacing 30, 30, 40, 40, 50, 50/);
    const wrong = checks({ holes: [{ diameter: 4, count: 4, spacing: [31, 31, 40, 40, 50.6, 50.6] }] }, part([plate]))['holes ⌀4 along z']!;
    assert.equal(wrong.status, 'fail');
    assert.match(wrong.detail, /want 31, 31, 40, 40, 50\.6, 50\.6 ± 0\.2/);
  });
});

// ------------------------------------------------------------------ bench bookkeeping

describe('bench tasks', () => {
  test('about thirty tasks, every one with a category and a reference solution', () => {
    const tasks = benchTasks();
    assert.ok(tasks.length >= 28, `${tasks.length} tasks`);
    assert.equal(new Set(tasks.map((t) => t.id)).size, tasks.length);
    for (const t of tasks) {
      assert.ok(t.category, `${t.id} has no category`);
      assert.ok(fs.existsSync(oracleScripts(t.id)[0]!.file), `${t.id} has no reference solution`);
      if (t.spec.reference) assert.ok(fs.existsSync(path.resolve('bench', t.spec.reference.file)), `${t.id}: ${t.spec.reference.file}`);
    }
    const categories = new Set(tasks.map((t) => t.category));
    for (const c of ['simple', 'printability', 'fit', 'enclosure', 'strength', 'mass', 'balance', 'shape']) assert.ok(categories.has(c), c);
    assert.ok(tasks.filter((t) => oracleScripts(t.id).length > 1).length >= 5, 'bad variants');
  });

  test('the reference meshes are small', () => {
    for (const f of fs.readdirSync('bench/reference').filter((f) => /\.(stl|obj|ply)$/i.test(f))) assert.ok(fs.statSync(path.join('bench/reference', f)).size < 400_000, f);
  });

  test('the agent does not see the reference mesh', () => {
    const car = benchTasks().find((t) => t.id === 'car')!;
    assert.ok(car.spec.reference);
    assert.equal(agentSpec(car.spec).reference, undefined);
    assert.ok(car.spec.reference, 'the task itself keeps it');
  });
});

const run = (id: string, passed: boolean, extra: Partial<TaskResult> = {}): TaskResult => ({
  id,
  category: id.startsWith('s') ? 'simple' : 'strength',
  passed,
  checks: passed ? [{ name: 'size x', status: 'pass', detail: '' }] : [{ name: 'strength', status: 'fail', detail: '' }],
  seconds: 2,
  ...extra,
});

describe('bench tables and saved runs', () => {
  test('repeated runs: pass rate per part, pass@k, and per-category rates', () => {
    const results = [run('spacer', true, { attempt: 1 }), run('spacer', false, { attempt: 2 }), run('bracket', false, { attempt: 1 }), run('bracket', false, { attempt: 2 })];
    const table = formatBench(results, 'm');
    assert.match(table, /1\/4 runs pass \(25%\); pass@2 1\/2 parts/);
    assert.match(table, /\| spacer \| simple \| 1\/2 pass; failed: strength \|/);
    assert.match(table, /\| simple \| 1 \| 1\/2 \| 50% \| 1\/1 \|/);
    assert.match(table, /\| strength \| 1 \| 0\/2 \| 0% \| 0\/1 \|/);
    assert.match(table, /pass@1 25%/);
  });

  test('a single run keeps one row per part', () => {
    const table = formatBench([run('spacer', true, { turns: 4, inputTokens: 10, outputTokens: 5 })], 'm');
    assert.match(table, /1\/1 parts pass/);
    assert.match(table, /\| spacer \| simple \| pass \| 4 \| 10 \|/);
  });

  test('saved runs compare: regressions, improvements and what changed', () => {
    const dir = tempProject();
    const file = resultsFile('vendor/model:7b', new Date('2026-12-01T10:20:30.456Z'), dir);
    assert.equal(path.basename(file), '2026-12-01T10-20-30Z-vendor_model_7b.json');
    saveRun(file, { label: 'before', at: '2026-12-01', results: [run('spacer', true), run('bracket', false), run('gone', true)] });
    const before = loadRun(file);
    const text = compareRuns(before, [run('spacer', false), run('bracket', true), run('new', true)]);
    assert.match(text, /Compared with before \(2026-12-01\): 2\/3 → 2\/3 runs pass/);
    assert.match(text, /Regressions \(1\):\n- spacer: pass → fail \(now failing strength\)/);
    assert.match(text, /Improvements \(1\):\n- bracket: fail → pass \(fixed strength\)/);
    assert.match(text, /New in this run: new\./);
    assert.match(text, /Not run this time: gone\./);
    fs.writeFileSync(path.join(dir, 'junk.json'), '{}');
    assert.throws(() => loadRun(path.join(dir, 'junk.json')), /not a bench result file/);
  });

  test('the oracle table: a reference must pass and a bad variant must fail', () => {
    const results: TaskResult[] = [
      run('bracket', true, { variant: 'reference' }),
      run('bracket', false, { variant: 'bad' }),
      run('spacer', true, { variant: 'bad' }),
      run('spacer', false, { variant: 'bad', error: 'the build failed' }),
    ];
    assert.deepEqual(results.map(oracleOk), [true, true, false, false]);
    const table = formatOracle(results);
    assert.match(table, /1\/1 reference solutions pass; 1\/3 bad variants are rejected/);
    assert.match(table, /\| spacer \| simple \| bad variant \| fail \| \*\*WRONG\*\*: pass \|/);
  });
});

// ------------------------------------------------------------------ the oracle

const PYTHON = process.env.COCO_TEST_PYTHON;
const hasBuild123d = Boolean(PYTHON) && spawnSync(PYTHON!, ['-I', '-c', 'import build123d']).status === 0;

describe('opencad bench --oracle', { skip: !hasBuild123d && 'set COCO_TEST_PYTHON to a Python with build123d' }, () => {
  test('reference solutions pass and bad variants fail on a few cheap tasks', async () => {
    const results = await runOracle({ tasks: ['plate', 'spacer', 'teardrop-mount', 'box-lid', 'pocketed-plate'], settings: { cad: { python: PYTHON } } });
    for (const r of results) assert.ok(oracleOk(r), `${r.id} ${r.variant}: ${r.error ?? r.checks.filter((c) => c.status !== 'pass').map((c) => `${c.name}: ${c.detail}`).join('; ')}`);
    assert.equal(results.filter((r) => r.variant === 'bad').length, 3);
    // What each bad variant is caught by.
    const caught = (id: string) => results.find((r) => r.id === id && r.variant === 'bad')!.checks.filter((c) => c.status === 'fail').map((c) => c.name);
    assert.deepEqual(caught('teardrop-mount'), ['overhangs over 45°']);
    assert.deepEqual(caught('box-lid'), ['no interference']);
    assert.deepEqual(caught('pocketed-plate'), ['mass']);
  });
});
