/**
 * Engineering drawings (src/cad/drawing.ts): views, hidden lines, dimensions, the sheet, and the
 * SVG / PDF / DXF writers. Parts are synthetic meshes, so the tests need no CAD kernel.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import type { Mesh } from '../src/cad/mesh.ts';
import { fmtDim, makeDrawing } from '../src/cad/drawing.ts';
import { cadDrawingTool } from '../src/cad/drawingtool.ts';
import { parseDxf, toDxf } from '../src/cad/dxf.ts';
import { textWidth, toPdf } from '../src/cad/pdf.ts';
import { CadState, type LastBuild } from '../src/cad/tools.ts';
import { makeContext, tempProject } from './helpers.ts';

type P = [number, number];

/**
 * A watertight plate W × D × T with round through-holes. The plate is cut into a grid of cells with
 * at most one hole each. A holed cell sends rays from its hole centre to its border; every point a
 * ray makes on a shared border is used by the cells on both sides, so the faces have no T-junctions.
 */
function plateWithHoles(W: number, D: number, T: number, xs: number[], ys: number[], holes: { x: number; y: number; r: number }[], n = 48): Mesh {
  const out: number[] = [];
  const tri = (a: number[], b: number[], c: number[]) => out.push(...a, ...b, ...c);
  const X = [0, ...xs, W], Y = [0, ...ys, D];
  // Extra points on each cell border: horizontal border (i, j) runs X[i]..X[i+1] at Y[j]; vertical (i, j) runs Y[j]..Y[j+1] at X[i].
  const hEdge = new Map<string, number[]>(), vEdge = new Map<string, number[]>();
  const push = (m: Map<string, number[]>, k: string, v: number) => {
    const l = m.get(k) ?? [];
    if (!l.some((x) => Math.abs(x - v) < 1e-9)) l.push(v);
    m.set(k, l);
  };
  const holeIn = (i: number, j: number) => holes.find((h) => h.x > X[i]! && h.x < X[i + 1]! && h.y > Y[j]! && h.y < Y[j + 1]!);
  for (let i = 0; i + 1 < X.length; i++) {
    for (let j = 0; j + 1 < Y.length; j++) {
      const h = holeIn(i, j);
      if (!h) continue;
      for (let s = 0; s < n; s++) {
        const a = (2 * Math.PI * s) / n, dx = Math.cos(a), dy = Math.sin(a);
        // Where the ray leaves the cell.
        const tx = dx > 1e-12 ? (X[i + 1]! - h.x) / dx : dx < -1e-12 ? (X[i]! - h.x) / dx : Infinity;
        const ty = dy > 1e-12 ? (Y[j + 1]! - h.y) / dy : dy < -1e-12 ? (Y[j]! - h.y) / dy : Infinity;
        if (tx < ty) push(vEdge, `${dx > 0 ? i + 1 : i},${j}`, h.y + tx * dy);
        else push(hEdge, `${i},${dy > 0 ? j + 1 : j}`, h.x + ty * dx);
      }
    }
  }
  for (let i = 0; i + 1 < X.length; i++) {
    for (let j = 0; j + 1 < Y.length; j++) {
      const x0 = X[i]!, x1 = X[i + 1]!, y0 = Y[j]!, y1 = Y[j + 1]!;
      const inside = (l: number[] | undefined, lo: number, hi: number) => (l ?? []).filter((v) => v > lo + 1e-9 && v < hi - 1e-9);
      // Border, counter-clockwise from (x0, y0).
      const per: P[] = [[x0, y0]];
      for (const x of inside(hEdge.get(`${i},${j}`), x0, x1).sort((a, b) => a - b)) per.push([x, y0]);
      per.push([x1, y0]);
      for (const y of inside(vEdge.get(`${i + 1},${j}`), y0, y1).sort((a, b) => a - b)) per.push([x1, y]);
      per.push([x1, y1]);
      for (const x of inside(hEdge.get(`${i},${j + 1}`), x0, x1).sort((a, b) => b - a)) per.push([x, y1]);
      per.push([x0, y1]);
      for (const y of inside(vEdge.get(`${i},${j}`), y0, y1).sort((a, b) => b - a)) per.push([x0, y]);
      const h = holeIn(i, j);
      const face = (a: P, b: P, c: P) => {
        tri([a[0], a[1], T], [b[0], b[1], T], [c[0], c[1], T]);
        tri([a[0], a[1], 0], [c[0], c[1], 0], [b[0], b[1], 0]);
      };
      if (!h) {
        const c: P = [(x0 + x1) / 2, (y0 + y1) / 2];
        for (let s = 0; s < per.length; s++) face(c, per[s]!, per[(s + 1) % per.length]!);
      } else {
        // Each border point with the hole point on the same ray: a ring of quads.
        const inner = per.map((p): P => {
          const a = Math.atan2(p[1] - h.y, p[0] - h.x);
          return [h.x + h.r * Math.cos(a), h.y + h.r * Math.sin(a)];
        });
        for (let s = 0; s < per.length; s++) {
          const s1 = (s + 1) % per.length;
          face(inner[s]!, per[s]!, per[s1]!);
          face(inner[s]!, per[s1]!, inner[s1]!);
          // Hole wall, normals towards the axis.
          const p = inner[s]!, q = inner[s1]!;
          tri([p[0], p[1], 0], [p[0], p[1], T], [q[0], q[1], T]);
          tri([p[0], p[1], 0], [q[0], q[1], T], [q[0], q[1], 0]);
        }
      }
      // Outer walls where the cell is on the plate's edge.
      for (let s = 0; s < per.length; s++) {
        const a = per[s]!, b = per[(s + 1) % per.length]!;
        const onEdge = (a[1] === 0 && b[1] === 0) || (a[0] === W && b[0] === W) || (a[1] === D && b[1] === D) || (a[0] === 0 && b[0] === 0);
        if (!onEdge) continue;
        tri([a[0], a[1], 0], [b[0], b[1], 0], [b[0], b[1], T]);
        tri([a[0], a[1], 0], [b[0], b[1], T], [a[0], a[1], T]);
      }
    }
  }
  return { tris: Float64Array.from(out), count: out.length / 9 };
}

/** The demo plate: 60 × 40 × 8, 4 × ⌀3.4 on a 46 × 26 pattern, ⌀8 bore in the middle. */
const demoPlate = () =>
  plateWithHoles(60, 40, 8, [14, 46], [14, 26], [
    { x: 7, y: 7, r: 1.7 }, { x: 53, y: 7, r: 1.7 }, { x: 7, y: 33, r: 1.7 }, { x: 53, y: 33, r: 1.7 }, { x: 30, y: 20, r: 4 },
  ]);

/** The SVG inside <g id="...">. */
function group(svg: string, id: string): string {
  const start = svg.indexOf(`<g id="${id}">`);
  assert.ok(start >= 0, `no group ${id}`);
  let depth = 0;
  const re = /<g\b|<\/g>/g;
  re.lastIndex = start;
  let m: RegExpExecArray | null;
  while ((m = re.exec(svg))) {
    depth += m[0] === '</g>' ? -1 : 1;
    if (depth === 0) return svg.slice(start, m.index);
  }
  throw new Error('unclosed group');
}

const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]!);

describe('drawing of a plate with holes', () => {
  const mesh = demoPlate();
  const result = makeDrawing(mesh, { name: 'plate', material: 'Aluminium 6082-T6', date: new Date('2026-12-17T00:00:00Z') });

  test('the mesh is a closed solid', () => {
    const edges = new Map<string, number>();
    const key = (i: number, k: number) => [0, 1, 2].map((c) => Math.round(mesh.tris[i * 9 + k * 3 + c]! * 1e6)).join(',');
    for (let i = 0; i < mesh.count; i++) for (let k = 0; k < 3; k++) {
      const a = key(i, k), b = key(i, (k + 1) % 3);
      const e = a < b ? `${a}|${b}` : `${b}|${a}`;
      edges.set(e, (edges.get(e) ?? 0) + 1);
    }
    assert.ok([...edges.values()].every((v) => v === 2), 'every edge shared by two triangles');
  });

  test('has the three orthographic views and an isometric view', () => {
    for (const v of ['front', 'top', 'right', 'iso']) assert.ok(result.svg.includes(`<g id="view-${v}">`), v);
    assert.deepEqual(result.views, ['front', 'top', 'right', 'iso']);
  });

  test('holes seen end-on are true circles, with centre marks', () => {
    const top = group(result.svg, 'view-top');
    const radii = [...top.matchAll(/<circle [^>]*r="([\d.]+)"[^>]*class="visible"/g)].map((m) => Number(m[1]));
    const s = Number(result.scale.split(':')[0]) / Number(result.scale.split(':')[1]);
    assert.equal(radii.filter((r) => Math.abs(r - 1.7 * s) < 0.02).length, 4, `four ⌀3.4 circles, got ${radii}`);
    assert.equal(radii.filter((r) => Math.abs(r - 4 * s) < 0.02).length, 1, 'one ⌀8 circle');
    // No tessellation noise: the top view is the outline (one closed 4-point polygon) and 5 circles.
    assert.equal([...top.matchAll(/class="visible"/g)].length, 6);
    const outline = /<polygon points="([^"]*)"[^>]*class="visible"/.exec(top);
    assert.ok(outline, 'outline polygon');
    assert.equal(outline[1]!.trim().split(/\s+/).length, 4);
  });

  test('dimensions: overall sizes, hole positions from the datum, callouts', () => {
    const t = texts(result.svg);
    for (const v of ['60', '40', '8', '7', '53', '33', '20', '30']) assert.ok(t.includes(v), `dimension ${v} in ${t.join(' ')}`);
    assert.ok(t.includes('4× Ø3.4 THRU'), 'grouped hole callout');
    assert.ok(t.includes('Ø8 THRU'), 'bore callout');
    assert.ok(result.dimensions.some((d) => /4× ⌀3\.4 THRU.*M3 clearance/.test(d)), result.dimensions.join('\n'));
    assert.ok(result.dimensions.some((d) => /^FRONT: 8 \(Z overall/.test(d)));
    // Each overall size once.
    assert.equal(result.dimensions.filter((d) => /overall X/.test(d)).length, 1);
    assert.equal(result.dimensions.filter((d) => /overall Y/.test(d)).length, 1);
    assert.equal(result.dimensions.filter((d) => /overall Z/.test(d)).length, 1);
  });

  test('the bore and holes are hidden lines in the front view', () => {
    const front = group(result.svg, 'view-front');
    const hidden = [...front.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"[^>]*class="hidden"/g)];
    // Two lines per hole (the 4 holes project onto 2 pairs) plus 2 for the bore: 6 vertical hidden lines.
    assert.equal(hidden.length, 6, `hidden lines: ${hidden.length}`);
    for (const h of hidden) assert.ok(Math.abs(Number(h[1]) - Number(h[3])) < 1e-3, 'vertical');
    // The iso view has no hidden lines.
    assert.ok(!/class="hidden"/.test(group(result.svg, 'view-iso')));
  });

  test('title block: name, material, scale, projection, tolerances, mass', () => {
    const t = texts(result.svg);
    for (const s of ['PLATE', 'Aluminium 6082-T6', result.scale, 'THIRD ANGLE', 'ISO 2768-m', 'opencad', '2026-12-17', 'mm', 'A3']) assert.ok(t.includes(s), s);
    // 60·40·8 − holes = 19200 − 4·π·1.7²·8 − π·4²·8 ≈ 18447 mm³ → 49.8 g of aluminium.
    assert.ok(t.some((x) => /^49\.\d+ g$/.test(x)), t.filter((x) => / g$/.test(x)).join());
    assert.ok(t.some((x) => /ISO 2768-M/.test(x)), 'general tolerance note');
  });

  test('sheet and scale are standard; text is 3.5 mm', () => {
    assert.ok(['A4', 'A3'].includes(result.sheet));
    assert.ok(['1:1', '2:1', '5:1', '1:2'].includes(result.scale));
    assert.equal(result.width, result.sheet === 'A3' ? 420 : 297);
    const dimText = [...group(result.svg, 'annotations').matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1]));
    assert.ok(dimText.length > 8 && dimText.every((s) => Math.abs(s * 0.718 - 3.5) < 0.01), 'cap height 3.5');
  });

  test('first-angle projection puts the top view below the front view', () => {
    const r = makeDrawing(mesh, { name: 'plate', projection: 'first' });
    const points = (svg: string, id: string): number[][] => {
      const g = group(svg, id);
      const out = [...g.matchAll(/x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)].flatMap((m) => [[Number(m[1]), Number(m[2])], [Number(m[3]), Number(m[4])]]);
      for (const m of g.matchAll(/points="([^"]*)"/g)) for (const p of m[1]!.trim().split(/\s+/)) out.push(p.split(',').map(Number));
      return out;
    };
    const centreY = (svg: string, id: string) => {
      const ys = points(svg, id).map((p) => p[1]!);
      return (Math.min(...ys) + Math.max(...ys)) / 2;
    };
    const centreX = (svg: string, id: string) => {
      const xs = points(svg, id).map((p) => p[0]!);
      return (Math.min(...xs) + Math.max(...xs)) / 2;
    };
    assert.ok(centreY(r.svg, 'view-top') > centreY(r.svg, 'view-front'));
    assert.ok(centreX(r.svg, 'view-right') < centreX(r.svg, 'view-front'));
    assert.ok(texts(r.svg).includes('FIRST ANGLE'));
    assert.ok(centreY(result.svg, 'view-top') < centreY(result.svg, 'view-front'), 'third angle: top above');
    assert.ok(centreX(result.svg, 'view-right') > centreX(result.svg, 'view-front'), 'third angle: right on the right');
  });

  test('section A-A replaces the right view and is hatched', () => {
    const r = makeDrawing(mesh, { name: 'plate', views: ['front', 'top', 'section', 'iso'] });
    assert.ok(r.svg.includes('<g id="view-section">'));
    assert.ok(!r.svg.includes('<g id="view-right">'));
    assert.ok(/<clipPath id="cut0">/.test(r.svg));
    assert.ok(texts(r.svg).includes('SECTION A-A'));
    assert.equal(texts(group(r.svg, 'annotations')).filter((t) => t === 'A').length, 2, 'cutting plane labels');
    assert.match(r.views.join(), /section A-A \(x = 30\)/);
  });
});

describe('PDF', () => {
  test('xref offsets point at their objects; page size in points; text is extractable', () => {
    const r = makeDrawing(demoPlate(), { name: 'plate', sheet: 'A4' });
    const pdf = r.pdf;
    const text = pdf.toString('latin1');
    assert.ok(text.startsWith('%PDF-1.4'));
    assert.ok(text.trimEnd().endsWith('%%EOF'));
    const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(text)![1]);
    assert.equal(text.slice(startxref, startxref + 4), 'xref');
    const head = /xref\n0 (\d+)\n/.exec(text.slice(startxref))!;
    const count = Number(head[1]);
    const entries = text.slice(startxref + head[0].length).split('\n').slice(0, count);
    assert.equal(entries[0], '0000000000 65535 f ');
    for (let i = 1; i < count; i++) {
      assert.match(entries[i]!, /^\d{10} 00000 n $/);
      const off = Number(entries[i]!.slice(0, 10));
      assert.equal(text.slice(off, off + `${i} 0 obj`.length), `${i} 0 obj`, `object ${i}`);
    }
    // Stream length matches.
    const m = /<< \/Length (\d+) >>\nstream\n/.exec(text)!;
    const body = text.slice(m.index + m[0].length);
    assert.equal(body.indexOf('endstream'), Number(m[1]));
    // A4 landscape: 297 × 210 mm = 841.89 × 595.276 pt.
    assert.match(text, /\/MediaBox \[0 0 841\.89 595\.276\]/);
    assert.match(text, /\[3 1\.2\] 0 d/, 'dashed hidden lines');
    assert.match(text, /\/BaseFont \/Helvetica/);
    try {
      const dir = tempProject();
      const f = path.join(dir, 'd.pdf');
      fs.writeFileSync(f, pdf);
      const out = execFileSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' });
      assert.match(out, /4× Ø3\.4 THRU/);
      assert.match(out, /PLATE/);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  });

  test('text width uses Helvetica metrics', () => {
    assert.ok(Math.abs(textWidth('0', 10) - 5.56) < 1e-9);
    assert.ok(textWidth('W', 10) > textWidth('i', 10));
    const pdf = toPdf([{ k: 'text', x: 10, y: 10, t: 'Ø (x)', h: 3.5, anchor: 'start' }], 100, 50).toString('latin1');
    assert.ok(pdf.includes('(\\330 \\(x\\)) Tj'), 'WinAnsi Ø (octal 330) and escaped parentheses');
  });
});

describe('DXF', () => {
  test('a view: sections, layers, LINE and CIRCLE entities in mm', () => {
    const r = makeDrawing(demoPlate(), { name: 'plate', dxf: 'top' });
    assert.equal(r.dxfName, 'top');
    const d = parseDxf(r.dxf!);
    assert.deepEqual(d.sections, ['HEADER', 'TABLES', 'ENTITIES']);
    for (const l of ['VISIBLE', 'HIDDEN', 'CENTER']) assert.ok(d.layers.includes(l), l);
    const circles = d.entities.filter((e) => e.type === 'CIRCLE');
    assert.equal(circles.length, 5);
    assert.deepEqual(circles.map((c) => fmtDim(c.codes[40]! * 2)).sort(), ['3.4', '3.4', '3.4', '3.4', '8']);
    const outline = d.entities.filter((e) => e.type === 'LINE' && e.layer === 'VISIBLE');
    assert.equal(outline.length, 4);
    const xs = outline.flatMap((e) => [e.codes[10]!, e.codes[11]!]);
    assert.ok(Math.abs(Math.min(...xs)) < 1e-6 && Math.abs(Math.max(...xs) - 60) < 1e-6, 'model millimetres');
    assert.ok(d.entities.some((e) => e.layer === 'CENTER'));
    assert.ok(r.dxf!.trimEnd().endsWith('EOF'));
  });

  test('profile: the cut outline for laser cutting', () => {
    const r = makeDrawing(demoPlate(), { name: 'plate', dxf: 'profile' });
    const d = parseDxf(r.dxf!);
    assert.equal(d.entities.filter((e) => e.type === 'CIRCLE').length, 5);
    assert.equal(d.entities.filter((e) => e.type === 'LINE').length, 4);
    assert.ok(d.entities.every((e) => e.layer === 'CUT'));
  });

  test('arcs are written counter-clockwise in degrees', () => {
    const text = toDxf([{ type: 'arc', layer: 'VISIBLE', cx: 1, cy: 2, r: 3, a0: -90, a1: 0 }]);
    const e = parseDxf(text).entities[0]!;
    assert.equal(e.type, 'ARC');
    assert.equal(e.codes[50], 270);
    assert.equal(e.codes[51], 0);
  });
});

describe('CadDrawing tool', () => {
  test('writes SVG and PDF (and DXF) next to the build and lists what is on the drawing', async () => {
    const dir = tempProject();
    const ctx = makeContext(dir);
    const state = new CadState(() => ({}));
    const script = path.join(dir, 'bracket.py');
    fs.writeFileSync(script, '# part\n');
    const last: LastBuild = {
      script,
      kernel: { name: 'fake' } as unknown as LastBuild['kernel'],
      report: { ok: true, kernel: 'fake', bodies: [{ name: 'bracket', files: {} }], warnings: [], output: '', elapsedMs: 0 } as unknown as LastBuild['report'],
      meshes: [demoPlate()],
      outDir: path.join(dir, 'out'),
      formats: ['stl'],
    };
    state.setLast(last);
    const tool = cadDrawingTool(state);
    const perm = tool.permission!({}, ctx)!;
    assert.equal(perm.kind, 'edit');
    assert.equal(perm.target, path.join(dir, 'out'));
    const r = await tool.execute({ material: 'S235 steel', notes: ['4× M3 THREADS NOT REQUIRED'], dxf: 'profile' }, ctx);
    assert.ok(!r.isError, r.content);
    for (const f of ['bracket-drawing.svg', 'bracket-drawing.pdf', 'bracket-profile.dxf']) assert.ok(fs.existsSync(path.join(dir, 'out', f)), f);
    assert.match(r.content, /Sheet A[34] landscape, scale \d+:\d+/);
    assert.match(r.content, /4× ⌀3\.4 THRU/);
    const svg = fs.readFileSync(path.join(dir, 'out', 'bracket-drawing.svg'), 'utf8');
    assert.ok(texts(svg).some((t) => t.includes('4× M3 THREADS NOT REQUIRED')));
    assert.ok(texts(svg).includes('S235 steel'));
    assert.ok(texts(svg).some((t) => /^\d+(\.\d+)? g$/.test(t)), 'mass from the steel density');
    const bad = await tool.execute({ body: 'nope' }, ctx);
    assert.ok(bad.isError);
    // Models that can see get a picture.
    ctx.session.vision = true;
    const seen = await tool.execute({}, ctx);
    assert.equal(seen.images?.[0]?.mediaType, 'image/png');
  });

  test('without a build it says what to do', async () => {
    const r = await cadDrawingTool(new CadState(() => ({}))).execute({}, makeContext(tempProject()));
    assert.ok(r.isError);
    assert.match(r.content, /CadRun/);
  });
});
