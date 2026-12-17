/**
 * Tolerance stack-ups and ISO fits (src/cad/stackup.ts, CadStackup): ISO 286 against the verified
 * table in skills/fits-and-fasteners/tables.md, stack-ups against hand calculations, Monte Carlo
 * against the RSS prediction.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { iso2768, isoFit, isoLimits, itGrade, phi, resolveContributor, stackup } from '../src/cad/stackup.ts';
import { cadStackupTool } from '../src/cad/stackuptool.ts';
import { makeContext, tempProject } from './helpers.ts';

const near = (a: number, b: number, tol: number, msg?: string) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b} (±${tol})`);
const um = (cls: string, size: number) => {
  const l = isoLimits(cls, size);
  return [Math.round(l.upper * 1000), Math.round(l.lower * 1000)];
};

describe('ISO 286', () => {
  // skills/fits-and-fasteners/tables.md, µm, columns 3–6, 6–10, 10–18, 18–30 (sizes 5, 8, 14, 25).
  const table: Record<string, [number, number][]> = {
    H7: [[12, 0], [15, 0], [18, 0], [21, 0]],
    H8: [[18, 0], [22, 0], [27, 0], [33, 0]],
    f7: [[-10, -22], [-13, -28], [-16, -34], [-20, -41]],
    g6: [[-4, -12], [-5, -14], [-6, -17], [-7, -20]],
    h6: [[0, -8], [0, -9], [0, -11], [0, -13]],
    k6: [[9, 1], [10, 1], [12, 1], [15, 2]],
    n6: [[16, 8], [19, 10], [23, 12], [28, 15]],
    p6: [[20, 12], [24, 15], [29, 18], [35, 22]],
  };
  const sizes = [5, 8, 14, 25];
  for (const [cls, rows] of Object.entries(table)) {
    test(`${cls} matches the verified table`, () => {
      rows.forEach((want, i) => assert.deepEqual(um(cls, sizes[i]!), want, `${cls} at ${sizes[i]} mm`));
    });
  }

  test('range boundaries belong to the lower range (6 is in 3–6, 6.01 in 6–10)', () => {
    assert.deepEqual(um('H7', 6), [12, 0]);
    assert.deepEqual(um('H7', 6.01), [15, 0]);
    assert.deepEqual(um('H7', 3), [10, 0]);
  });

  test('derived hole classes follow the general and special rules (ISO 286-2 values at 18–30 mm)', () => {
    const want: Record<string, [number, number]> = {
      F7: [41, 20], G7: [28, 7], K6: [2, -11], K7: [6, -15], K8: [10, -23], M7: [0, -21], N7: [-7, -28], N9: [0, -52], P7: [-14, -35], S7: [-27, -48], H11: [130, 0],
    };
    for (const [cls, v] of Object.entries(want)) assert.deepEqual(um(cls, 25), v, cls);
    // Below 3 mm Δ is 0.
    assert.deepEqual(um('K7', 2), [0, -10]);
    assert.deepEqual(um('N7', 2), [-4, -14]);
  });

  test('other shaft classes and larger sizes', () => {
    assert.deepEqual(um('s6', 25), [48, 35]);
    assert.deepEqual(um('r6', 25), [41, 28]);
    assert.deepEqual(um('e8', 25), [-40, -73]);
    assert.deepEqual(um('d9', 25), [-65, -117]);
    assert.deepEqual(um('c11', 25), [-110, -240]);
    assert.deepEqual(um('h11', 25), [0, -130]);
    assert.deepEqual(um('m6', 25), [21, 8]);
    assert.deepEqual(um('H7', 100), [35, 0]);
    assert.deepEqual(um('s6', 100), [93, 71]);
    assert.deepEqual(um('h5', 50), [0, -11]);
    const js = isoLimits('js7', 25);
    near(js.upper, 0.0105, 1e-9);
    near(js.lower, -0.0105, 1e-9);
    assert.equal(itGrade(7, 120), 35);
    assert.throws(() => isoLimits('H7', 150), /120/);
    assert.throws(() => isoLimits('Z7', 25), /not covered/);
  });

  test('fits: clearance, transition, interference', () => {
    const a = isoFit('H7', 'g6', 8);
    assert.equal(a.type, 'clearance');
    near(a.minClearance, 0.005, 1e-9);
    near(a.maxClearance, 0.029, 1e-9);
    assert.equal(isoFit('H7', 'k6', 10).type, 'transition');
    const c = isoFit('H7', 'p6', 25);
    assert.equal(c.type, 'interference');
    near(c.minClearance, -0.035, 1e-9);
    near(c.maxClearance, -0.001, 1e-9);
    assert.equal(isoFit('8H7', 'h6').type, 'clearance');
  });

  test('ISO 2768-1 linear', () => {
    assert.equal(iso2768('m', 25), 0.2);
    assert.equal(iso2768('m', 30), 0.2);
    assert.equal(iso2768('m', 31), 0.3);
    assert.equal(iso2768('f', 100), 0.15);
    assert.equal(iso2768('c', 5), 0.3);
    assert.equal(iso2768('v', 200), 2.5);
    assert.throws(() => iso2768('v', 2), /no value/);
  });
});

describe('stack-ups', () => {
  const chain = [
    { name: 'housing depth', nominal: 50, direction: 1, tolerance: 0.2 },
    { name: 'spacer', nominal: 20, direction: -1, tolerance: '±0.1' },
    { name: 'gear width', nominal: 29.5, direction: -1, tolerance: { plus: 0.1, minus: 0.1 } },
  ];

  test('worst case and RSS by hand', () => {
    const r = stackup(chain, { min: 0.2, max: 0.8 });
    near(r.nominal, 0.5, 1e-12);
    near(r.worst.min, 0.1, 1e-12);
    near(r.worst.max, 0.9, 1e-12);
    near(r.rss.half, Math.sqrt(0.06), 1e-12);
    near(r.sigma, Math.sqrt(0.06) / 3, 1e-12);
    assert.equal(r.verdict, 'pass-statistical');
    assert.equal(r.tighten, 0);
    near(r.varianceShare[0]!, 2 / 3, 1e-12);
    near(r.worstShare[0]!, 0.5, 1e-12);
    // Two-sided normal tail at 0.3 / σ.
    near(r.predicted.outOfSpec, 2 * phi(-0.3 / (Math.sqrt(0.06) / 3)), 1e-9);
    // Cpk 1.33 needs σ = 0.3 / (3 × 1.33); with the others at 0.1/3 each, σ_A = sqrt(σ² - 2 (0.1/3)²) → ±3σ_A.
    near(r.tightenTo!, 3 * Math.sqrt((0.3 / 3.99) ** 2 - 2 * (0.1 / 3) ** 2), 1e-9);
  });

  test('Monte Carlo agrees with the RSS prediction', () => {
    const t0 = performance.now();
    const r = stackup(chain, { min: 0.2, max: 0.8 }, { samples: 100_000, seed: 7 });
    const ms = performance.now() - t0;
    near(r.monteCarlo.mean, 0.5, 0.002);
    near(r.monteCarlo.sigma, r.sigma, r.sigma * 0.01);
    near(r.monteCarlo.cpk!, r.predicted.cpk!, 0.02);
    assert.ok(ms < 500, `Monte Carlo took ${ms} ms`);
    // A wider requirement where the tail is large enough to count well: ±2σ → 4.55% out.
    const s = Math.sqrt(0.06) / 3;
    const wide = stackup(chain, { min: 0.5 - 2 * s, max: 0.5 + 2 * s }, { seed: 3 });
    near(wide.predicted.outOfSpec, 0.0455, 0.0005);
    near(wide.monteCarlo.outOfSpec, wide.predicted.outOfSpec, 0.003);
    // Same seed, same answer.
    assert.equal(stackup(chain, { min: 0.2 }, { seed: 5 }).monteCarlo.outOfSpec, stackup(chain, { min: 0.2 }, { seed: 5 }).monteCarlo.outOfSpec);
  });

  test('uniform distributions: σ = half / √3', () => {
    const r = stackup(chain, { min: 0, max: 1 }, { distribution: 'uniform', seed: 2 });
    const want = Math.sqrt((0.2 ** 2 + 0.1 ** 2 + 0.1 ** 2) / 3);
    near(r.sigma, want, 1e-12);
    near(r.monteCarlo.sigma, want, want * 0.01);
    assert.ok(r.monteCarlo.max <= 0.9 + 1e-12 && r.monteCarlo.min >= 0.1 - 1e-12, 'uniform samples stay within worst case');
    assert.equal(r.verdict, 'pass');
  });

  test('asymmetric tolerances and ISO classes in the chain', () => {
    // Shaft 8g6 in a bore 8H7: diametral clearance = hole - shaft.
    const r = stackup([
      { name: 'bore', direction: 1, tolerance: '8H7' },
      { name: 'pin', direction: -1, tolerance: '8g6' },
    ], { min: 0 });
    near(r.worst.min, 0.005, 1e-12);
    near(r.worst.max, 0.029, 1e-12);
    near(r.nominal, 0, 1e-12);
    near(r.mean, 0.017, 1e-12);
    assert.equal(r.verdict, 'pass');
    const a = resolveContributor({ name: 'x', nominal: 10, direction: 1, tolerance: '+0.1/-0.05' });
    assert.deepEqual([a.upper, a.lower], [0.1, -0.05]);
    const b = resolveContributor({ name: 'x', nominal: 25, direction: -1, tolerance: 'm' });
    assert.deepEqual([b.upper, b.lower], [0.2, -0.2]);
    const c = resolveContributor({ name: 'x', nominal: 25, direction: 1, tolerance: { upper: 0.035, lower: 0.022 } });
    assert.deepEqual([c.upper, c.lower], [0.035, 0.022]);
    assert.throws(() => resolveContributor({ name: 'x', direction: 1, tolerance: 'm' }), /nominal/);
  });

  test('failing stack names the mean shift', () => {
    const r = stackup(chain, { min: 0.6, max: 1 });
    assert.equal(r.verdict, 'fail');
  });
});

describe('CadStackup tool', () => {
  test('stackup, fit and limits reports', async () => {
    const ctx = makeContext(tempProject());
    const tool = cadStackupTool();
    const r = await tool.execute({ name: 'gear end float', contributors: [
      { name: 'housing depth', nominal: 50, direction: 1, tolerance: 0.2 },
      { name: 'spacer', nominal: 20, direction: -1, tolerance: '±0.1' },
      { name: 'gear width', nominal: 29.5, direction: -1, tolerance: 'f' },
    ], requirement: { min: 0.2, max: 0.8 } }, ctx);
    assert.ok(!r.isError, r.content);
    assert.match(r.content, /Worst case: 0\.1\.\.0\.9 mm/);
    assert.match(r.content, /PASS statistically only/);
    assert.match(r.content, /Tighten first: housing depth/);
    const f = await tool.execute({ what: 'fit', cls: '25H7/p6' }, ctx);
    assert.match(f.content, /Interference fit: interference 0\.001\.\.0\.035 mm/);
    const l = await tool.execute({ what: 'limits', cls: '8g6' }, ctx);
    assert.match(l.content, /−5 \/ −14/);
    const bad = await tool.execute({ contributors: [{ name: 'a', nominal: 1, direction: 1, tolerance: 'zz' }], requirement: { min: 0 } }, ctx);
    assert.ok(bad.isError);
  });
});
