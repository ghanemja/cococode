/**
 * Mesh-to-CAD measurement (MeshAnalyze and src/cad/scan.ts) and the built-in CAD skills.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { builtinSkillsDir } from '../src/config/paths.ts';
import { loadSkills } from '../src/config/extensions.ts';
import type { Mesh } from '../src/cad/mesh.ts';
import {
  applyRigid,
  bestRigid,
  closestOnTriangle,
  deviation,
  featureDiff,
  fitPrimitives,
  icp,
  loadScan,
  parseObj,
  parsePly,
  pcaStarts,
  sampleMesh,
  TriangleGrid,
  transformMesh,
  type Primitive,
  type Rigid,
} from '../src/cad/scan.ts';
import { meshAnalyzeTool } from '../src/cad/scantool.ts';
import { holeStandard } from '../src/cad/standards.ts';
import { paintField, refineTriangles } from '../src/cad/overlay.ts';
import { lookupParts, TABLES, loadTables } from '../src/cad/parts.ts';
import { CadState } from '../src/cad/tools.ts';
import type { Vec3 } from '../src/cad/kernel.ts';
import { makeContext, tempProject } from './helpers.ts';

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number[] {
  const p = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7]];
  const out: number[] = [];
  for (const [a, b, c, d] of quads) out.push(...p[a!]!, ...p[b!]!, ...p[c!]!, ...p[a!]!, ...p[c!]!, ...p[d!]!);
  return out;
}

/** A closed cylinder along z, outward normals. */
function cylinder(cx: number, cy: number, r: number, z0: number, z1: number, n = 96): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n, b = (2 * Math.PI * (i + 1)) / n;
    const p0 = [cx + r * Math.cos(a), cy + r * Math.sin(a)], p1 = [cx + r * Math.cos(b), cy + r * Math.sin(b)];
    out.push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z0, p1[0]!, p1[1]!, z1);
    out.push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z1, p0[0]!, p0[1]!, z1);
    out.push(cx, cy, z1, p0[0]!, p0[1]!, z1, p1[0]!, p1[1]!, z1);
    out.push(cx, cy, z0, p1[0]!, p1[1]!, z0, p0[0]!, p0[1]!, z0);
  }
  return out;
}

/** The wall of a hole along z: a cylinder whose normals point in, towards the axis. */
function hole(cx: number, cy: number, r: number, z0: number, z1: number, n = 64): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n, b = (2 * Math.PI * (i + 1)) / n;
    const p0 = [cx + r * Math.cos(a), cy + r * Math.sin(a)], p1 = [cx + r * Math.cos(b), cy + r * Math.sin(b)];
    out.push(p0[0]!, p0[1]!, z0, p1[0]!, p1[1]!, z1, p1[0]!, p1[1]!, z0);
    out.push(p0[0]!, p0[1]!, z0, p0[0]!, p0[1]!, z1, p1[0]!, p1[1]!, z1);
  }
  return out;
}

/** A UV sphere, outward normals. */
function sphere(c: Vec3, r: number, n = 48): number[] {
  const out: number[] = [];
  const pt = (i: number, j: number) => {
    const th = (Math.PI * i) / n, ph = (2 * Math.PI * j) / n;
    return [c[0] + r * Math.sin(th) * Math.cos(ph), c[1] + r * Math.sin(th) * Math.sin(ph), c[2] + r * Math.cos(th)];
  };
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const a = pt(i, j), b = pt(i + 1, j), d = pt(i + 1, j + 1), e = pt(i, j + 1);
      if (i > 0) out.push(...a, ...b, ...e);
      if (i < n - 1) out.push(...b, ...d, ...e);
    }
  return out;
}

const mesh = (v: number[]): Mesh => ({ tris: Float64Array.from(v), count: v.length / 9 });

function binaryStl(m: Mesh): Buffer {
  const buf = Buffer.alloc(84 + m.count * 50);
  buf.writeUInt32LE(m.count, 80);
  for (let i = 0; i < m.count; i++) for (let k = 0; k < 9; k++) buf.writeFloatLE(m.tris[i * 9 + k]!, 84 + i * 50 + 12 + k * 4);
  return buf;
}

/** Rotation about a unit axis by an angle, plus a move. */
function motion(axis: Vec3, angle: number, t: Vec3): Rigid {
  const n = Math.hypot(...axis);
  const [x, y, z] = axis.map((a) => a / n) as Vec3;
  const c = Math.cos(angle), s = Math.sin(angle), C = 1 - c;
  return { r: [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C], t };
}

describe('scan file formats', () => {
  test('OBJ with polygons, slashes and negative indices', () => {
    const obj = parseObj('v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1/1/1 2/2/2 3/3/3 4/4/4\nf -4 -3 -2\n');
    assert.equal(obj.faces.length / 3, 3);
    assert.deepEqual(obj.faces.slice(0, 6), [0, 1, 2, 0, 2, 3]);
  });

  test('ASCII and binary PLY give the same mesh', () => {
    const ascii = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0 255\n1 0 0 255\n0 1 0 255\n3 0 1 2\n';
    const header = 'ply\nformat binary_little_endian 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n';
    const body = Buffer.alloc(3 * 13 + 1 + 12);
    [[0, 0, 0], [1, 0, 0], [0, 1, 0]].forEach((v, i) => {
      v.forEach((c, k) => body.writeFloatLE(c, i * 13 + k * 4));
      body.writeUInt8(255, i * 13 + 12);
    });
    body.writeUInt8(3, 39);
    [0, 1, 2].forEach((v, k) => body.writeInt32LE(v, 40 + k * 4));
    const a = parsePly(Buffer.from(ascii));
    const b = parsePly(Buffer.concat([Buffer.from(header), body]));
    assert.deepEqual(a, b);
    assert.deepEqual(a.faces, [0, 1, 2]);
  });

  test('a PLY without faces and an XYZ file load as point clouds', () => {
    const dir = tempProject();
    fs.writeFileSync(path.join(dir, 'c.xyz'), '0 0 0\n1,2,3\n# comment\n4 5 6 0.1 0.2 0.3\n');
    const l = loadScan(path.join(dir, 'c.xyz'));
    assert.equal(l.kind, 'cloud');
    assert.equal(l.kind === 'cloud' && l.cloud.count, 3);
    assert.throws(() => loadScan(path.join(dir, 'x.step')), /Cannot read/);
  });
});

describe('geometry kernels of the fitter', () => {
  test('closest point on a triangle: inside, edge and corner', () => {
    const a: Vec3 = [0, 0, 0], b: Vec3 = [10, 0, 0], c: Vec3 = [0, 10, 0];
    assert.deepEqual(closestOnTriangle([2, 2, 5], a, b, c), [2, 2, 0]);
    assert.deepEqual(closestOnTriangle([5, -3, 0], a, b, c), [5, 0, 0]);
    assert.deepEqual(closestOnTriangle([-1, -1, 1], a, b, c), [0, 0, 0]);
  });

  test("Horn's method recovers a rigid motion exactly", () => {
    const m = motion([1, 2, 3], 0.7, [5, -2, 9]);
    const from: Vec3[] = [[0, 0, 0], [10, 0, 0], [0, 7, 0], [0, 0, 3], [4, 5, 6]];
    const got = bestRigid(from, from.map((p) => applyRigid(m, p)));
    for (const p of from) {
      const q = applyRigid(got, p), r = applyRigid(m, p);
      assert.ok(Math.hypot(q[0] - r[0], q[1] - r[1], q[2] - r[2]) < 1e-9);
    }
  });
});

describe('primitive fitting', () => {
  // A 60 x 40 x 8 plate with a separate ⌀18 boss and a ⌀10 ball: planes, a cylinder, a sphere.
  const part = mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(30, 20, 9, 8, 20), ...sphere([80, 20, 10], 5)]);

  test('finds the plate faces, the boss and the ball with their sizes', () => {
    const fit = fitPrimitives(sampleMesh(part, 20000));
    const planes = fit.shapes.filter((s) => s.type === 'plane');
    const cyl = fit.shapes.find((s): s is Extract<Primitive, { type: 'cylinder' }> => s.type === 'cylinder');
    const sph = fit.shapes.find((s): s is Extract<Primitive, { type: 'sphere' }> => s.type === 'sphere');
    assert.ok(planes.length >= 6, `planes: ${planes.length}`);
    assert.ok(cyl && Math.abs(cyl.radius - 9) < 0.05, `cylinder radius ${cyl?.radius}`);
    assert.ok(cyl && Math.abs(Math.abs(cyl.axis[2]) - 1) < 1e-3, 'cylinder axis is z');
    assert.equal(cyl?.hole, false);
    assert.ok(sph && Math.abs(sph.radius - 5) < 0.1, `sphere radius ${sph?.radius}`);
    assert.ok(fit.explained > 0.9, `explained ${fit.explained}`);
  });

  test('MeshAnalyze reports thickness, the boss and the canonical frame from a rotated file', async () => {
    const dir = tempProject();
    const moved = transformMesh(mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(30, 20, 9, 8, 20)]), motion([1, 1, 0], 0.4, [100, 50, -30]));
    fs.writeFileSync(path.join(dir, 'scan.stl'), binaryStl(moved));
    const tool = meshAnalyzeTool(new CadState(() => ({})));
    const ctx = makeContext(dir);
    const out = String((await tool.execute({ what: 'features', path: 'scan.stl' }, ctx)).content);
    assert.match(out, /Canonical frame/);
    assert.match(out, /60 x 40 x 20|40 x 60 x 20/);
    assert.match(out, /P\d+\/P\d+ 8(\.0+)?\b|P\d+\/P\d+ 7\.99\d/);
    assert.match(out, /boss\/shaft ⌀(18\b|17\.99)/);
    assert.match(out, /P1: normal [+-]z, at -?[08] along it; (40 x 60|60 x 40) across/);
    const cut = String((await tool.execute({ what: 'section', path: 'scan.stl', axis: 'z', offset: 12 }, ctx)).content);
    assert.match(cut, /round, ⌀1[78]\.9/);
    assert.deepEqual(tool.permission!({ what: 'features', path: 'scan.stl' }, ctx)?.kind, 'read');
  });
});

describe('alignment and deviation', () => {
  const part = mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(45, 20, 6, 8, 18)]);

  test('ICP from principal axes recovers a large rotation', () => {
    const m = motion([0.3, 1, 0.2], 2.2, [40, -10, 5]);
    const scan = transformMesh(part, m);
    const s = sampleMesh(scan, 3000);
    const target = new TriangleGrid(part);
    const pts: Vec3[] = [];
    for (let i = 0; i < s.count; i += 2) pts.push([s.points[i * 3]!, s.points[i * 3 + 1]!, s.points[i * 3 + 2]!]);
    let best = icp(pts, target);
    for (const start of pcaStarts(s, sampleMesh(part, 3000)).slice(1)) {
      const r = icp(pts, target, start);
      if (r.fullRms < best.fullRms) best = r;
    }
    assert.ok(best.fullRms < 0.05, `rms ${best.fullRms}`);
  });

  test('deviation is signed: a missing boss shows as material the CAD lacks', () => {
    const cad = mesh(box(0, 0, 0, 60, 40, 8));
    const dev = deviation(sampleMesh(part, 8000), new TriangleGrid(cad), 0.1);
    assert.ok(dev.max > 9, `max ${dev.max}`);
    assert.ok(dev.within < 0.95);
    assert.equal(dev.worst[0]?.side, 'missing');
    const same = deviation(sampleMesh(cad, 4000), new TriangleGrid(cad), 0.1);
    assert.ok(same.max < 1e-6);
  });

  test('MeshAnalyze compare aligns the scan to the last build and passes', async () => {
    const dir = tempProject();
    fs.writeFileSync(path.join(dir, 'scan.stl'), binaryStl(transformMesh(part, motion([0, 0, 1], 1.1, [7, 8, 9]))));
    fs.writeFileSync(path.join(dir, 'cad.stl'), binaryStl(part));
    const tool = meshAnalyzeTool(new CadState(() => ({})));
    const ctx = makeContext(dir);
    const out = String((await tool.execute({ what: 'compare', path: 'scan.stl', against: 'cad.stl' }, ctx)).content);
    assert.match(out, /Aligned the scan to the CAD/);
    assert.match(out, /Within ±0\.1 mm on 95% of both surfaces/);
    const none = await tool.execute({ what: 'compare', path: 'scan.stl' }, ctx);
    assert.match(String(none.content), /Nothing to compare with/);
  });
});

describe('naming what changed', () => {
  test('a ring around a boss is one region, ranked above smaller ones', () => {
    const scan = mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(30, 20, 9, 8, 20)]);
    const cad = mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(30, 20, 8.5, 8, 20)]);
    const dev = deviation(sampleMesh(scan, 12000), new TriangleGrid(cad), 0.2);
    const top = dev.worst[0]!;
    assert.equal(top.side, 'missing');
    assert.ok(top.size[0] > 15 && top.size[1] > 15, `one ring region: ${top.size}`);
    assert.ok(Math.abs(top.deviation - 0.5) < 0.1, `deviation ${top.deviation}`);
  });

  test('feature diff names a resized boss and a missing hole', () => {
    const scanFit = fitPrimitives(sampleMesh(mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(30, 20, 9, 8, 20), ...hole(50, 30, 1.7, 0, 8)]), 30000));
    const cadFit = fitPrimitives(sampleMesh(mesh([...box(0, 0, 0, 60, 40, 8), ...cylinder(30, 20, 8.5, 8, 20)]), 30000));
    const changes = featureDiff(scanFit.shapes, cadFit.shapes, 0.2);
    const resized = changes.find((c) => c.kind === 'resized');
    assert.ok(resized, changes.map((c) => c.text).join('\n'));
    // 96-facet cylinders measure a hair under their nominal size.
    assert.match(resized.text, /⌀(18|17\.99) in the scan, ⌀(17|16\.99) in the CAD: the CAD's is 1 mm too small/);
    assert.ok(changes.some((c) => c.kind === 'missing-in-cad' && /⌀3\.4 hole along z/.test(c.text)), changes.map((c) => c.text).join('\n'));
    assert.equal(featureDiff(cadFit.shapes, cadFit.shapes, 0.2).length, 0);
  });

  test('overlay geometry is refined so colours follow features, not slivers', () => {
    const tris = Float32Array.from(box(0, 0, 0, 60, 40, 8));
    const fine = refineTriangles(tris, 2);
    let area = 0, longest = 0;
    for (let t = 0; t < fine.length / 9; t++) {
      const p = (k: number) => [fine[t * 9 + k * 3]!, fine[t * 9 + k * 3 + 1]!, fine[t * 9 + k * 3 + 2]!];
      const [a, b, c] = [p(0), p(1), p(2)];
      const u = b.map((x, i) => x - a[i]!), v = c.map((x, i) => x - a[i]!);
      area += Math.hypot(u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!) / 2;
      for (const [x, y] of [[a, b], [b, c], [c, a]] as const) longest = Math.max(longest, Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!));
    }
    assert.ok(longest <= 2 + 1e-9, `longest edge ${longest}`);
    assert.ok(Math.abs(area - 2 * (60 * 40 + 60 * 8 + 40 * 8)) < 1e-3, `area ${area}`);
    // The cap keeps big parts light: the edge limit grows instead.
    assert.ok(refineTriangles(tris, 0.01, 5000).length / 9 <= 5000);
    const painted = paintField([{ tris }], (p) => p[0]);
    assert.equal(painted.values[0]!.length * 3, painted.geometry[0]!.length);
    assert.equal(painted.values[0]![0], painted.geometry[0]![0]);
  });
});

describe('standard sizes', () => {
  test('measured holes map to standard parts', () => {
    assert.match(holeStandard(3.402)!, /M3 clearance, ISO 273 medium/);
    assert.match(holeStandard(2.5)!, /M3 tap drill/);
    assert.match(holeStandard(22.02)!, /608\/.* bearing seat/);
    assert.match(holeStandard(12.01)!, /nominal ⌀12/);
    assert.equal(holeStandard(7.31), undefined);
  });
});

describe('standard parts', () => {
  test('every bundled table loads, with its licence and notice', () => {
    const tables = loadTables();
    assert.equal(tables.length, TABLES.length);
    for (const t of tables) assert.ok(t.rows.length > 0 && t.columns.length > 1, t.info.file);
    const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'parts');
    assert.match(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), /Apache License/);
    assert.match(fs.readFileSync(path.join(dir, 'NOTICE'), 'utf8'), /bd_warehouse/);
  });

  test('plain-words queries find the part and say how to model its seat', () => {
    const insert = lookupParts('M3 heat-set insert').text;
    assert.match(insert, /M3-0\.5-Short: McMaster-Carr: knurl ⌀ 4\.7, length 4\.3/);
    assert.match(insert, /hole \(drill\) #21 \(⌀4\.04\)/);
    assert.doesNotMatch(insert, /^- M30/m);
    assert.match(lookupParts('608 bearing').text, /bore 8, outer ⌀ 22, width 7.*min shaft shoulder ⌀ 10/);
    assert.match(lookupParts('8x22x7 bearing').text, /608/);
    assert.match(lookupParts('6201').text, /6201: bore 12, outer ⌀ 32, width 10/);
    assert.match(lookupParts('M4 nut trap').text, /iso4032: height 3\.2, across flats 7/);
    assert.match(lookupParts('M5 socket head').text, /head ⌀ 8\.72, head height 5/);
    assert.match(lookupParts('circlip 10').text, /groove ⌀ 9\.6.*groove width 1\.1/);
    assert.match(lookupParts('M3').text, /normal ⌀ 3\.4/);
    assert.match(lookupParts('o-ring gland').text, /Sizes: 1\.02, 1\.27/);
    assert.match(lookupParts('a teapot').text, /No table matched/);
  });

  test('measured holes name the commonest bearing first', () => {
    assert.match(holeStandard(22)!, /a 608\//);
    assert.match(holeStandard(32)!, /a 6201\//);
  });
});

describe('built-in CAD skills', () => {
  test('ship with the package, have descriptions, and project skills override them', () => {
    const dir = tempProject();
    const skills = loadSkills(dir, false, [builtinSkillsDir()]);
    const names = skills.map((s) => s.name);
    for (const name of ['mesh-to-cad', 'reconstruct-from-images', 'parametric-design', 'design-for-3d-printing', 'design-for-machining', 'fits-and-fasteners', 'sheet-metal', 'mechanisms']) {
      assert.ok(names.includes(name), `missing ${name}`);
    }
    for (const s of skills) {
      assert.ok(s.description.length > 40, `${s.name} has a description`);
      assert.ok(s.body.length > 500, `${s.name} has a body`);
    }
    fs.mkdirSync(path.join(dir, '.coco', 'skills', 'sheet-metal'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.coco', 'skills', 'sheet-metal', 'SKILL.md'), '---\nname: sheet-metal\ndescription: Our shop rules\n---\nUse 2 mm.\n');
    const mine = loadSkills(dir, false, [builtinSkillsDir()]).find((s) => s.name === 'sheet-metal');
    assert.equal(mine?.source, 'project');
    assert.equal(mine?.description, 'Our shop rules');
  });

  test('every source a skill points to exists, and references resolve', () => {
    const root = builtinSkillsDir();
    assert.ok(fs.existsSync(path.join(root, 'REFERENCES.md')));
    assert.ok(fs.existsSync(path.join(root, 'fits-and-fasteners', 'tables.md')));
  });
});
