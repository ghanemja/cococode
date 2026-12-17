/**
 * CadDrawing: a dimensioned 2D engineering drawing of the last build, the document a machine shop
 * quotes and makes from. Writes <name>-drawing.svg and <name>-drawing.pdf next to the build, and on
 * request a DXF of one view, a section or the flat profile for laser / waterjet cutting.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeDrawing, type DrawingOptions, type Item, type ViewName } from './drawing.ts';
import { encodePng, drawText } from './render.ts';
import type { CadState } from './tools.ts';
import { shortPath } from '../tools/fsutil.ts';
import { errorResult, type Tool, type ToolResult } from '../tools/types.ts';

interface CadDrawingInput {
  body?: string;
  views?: string[];
  projection?: 'third' | 'first';
  material?: string;
  tolerance?: string;
  notes?: string[];
  sheet?: 'auto' | 'A4' | 'A3' | 'A2' | 'A1';
  scale?: string;
  section_at?: number;
  dxf?: string;
  title?: string;
  revision?: string;
}

const VIEWS = ['front', 'top', 'right', 'iso', 'section'];

/** A file-name-safe version of a part name. */
const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'part';

/** A quick raster of the sheet for models that can see images: lines, arcs and a bitmap font. */
export function rasterize(items: Item[], W: number, H: number, widthPx = 1600): Buffer {
  const k = widthPx / W;
  const width = Math.round(W * k), height = Math.round(H * k);
  const rgb = new Uint8Array(width * height * 3).fill(255);
  const tile = { width, height, rgb };
  const dark = (x: number, y: number, v: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 3;
    const c = Math.min(rgb[i]!, Math.round(255 * (1 - v)));
    rgb[i] = rgb[i + 1] = rgb[i + 2] = c;
  };
  const stroke = (x1: number, y1: number, x2: number, y2: number, w: number) => {
    const X1 = x1 * k, Y1 = y1 * k, X2 = x2 * k, Y2 = y2 * k;
    const r = Math.max(0.5, (w * k) / 2);
    const minX = Math.floor(Math.min(X1, X2) - r - 1), maxX = Math.ceil(Math.max(X1, X2) + r + 1);
    const minY = Math.floor(Math.min(Y1, Y2) - r - 1), maxY = Math.ceil(Math.max(Y1, Y2) + r + 1);
    const dx = X2 - X1, dy = Y2 - Y1, L2 = dx * dx + dy * dy || 1;
    for (let y = Math.max(0, minY); y <= Math.min(height - 1, maxY); y++) {
      for (let x = Math.max(0, minX); x <= Math.min(width - 1, maxX); x++) {
        const t = Math.max(0, Math.min(1, ((x + 0.5 - X1) * dx + (y + 0.5 - Y1) * dy) / L2));
        const d = Math.hypot(x + 0.5 - (X1 + t * dx), y + 0.5 - (Y1 + t * dy));
        const v = Math.max(0, Math.min(1, r + 0.5 - d));
        if (v > 0) dark(x, y, v);
      }
    }
  };
  const widthOf: Record<string, number> = { visible: 0.5, border: 0.7, frame: 0.35 };
  const arcPts = (cx: number, cy: number, r: number, a0: number, a1: number) => {
    const n = Math.max(8, Math.ceil(((a1 - a0) / 360) * r * k * 0.8));
    const pts: [number, number][] = [];
    for (let i = 0; i <= n; i++) {
      const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
      pts.push([cx + r * Math.cos(a), cy - r * Math.sin(a)]);
    }
    return pts;
  };
  const dashed = (pts: [number, number][], w: number, dash?: boolean) => {
    let along = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x1, y1] = pts[i]!, [x2, y2] = pts[i + 1]!;
      const l = Math.hypot(x2 - x1, y2 - y1);
      if (!dash) stroke(x1, y1, x2, y2, w);
      else {
        // 3 on, 1.2 off.
        const n = Math.max(1, Math.ceil(l / 0.3));
        for (let j = 0; j < n; j++) {
          const s = along + (l * (j + 0.5)) / n;
          if (s % 4.2 < 3) stroke(x1 + ((x2 - x1) * j) / n, y1 + ((y2 - y1) * j) / n, x1 + ((x2 - x1) * (j + 1)) / n, y1 + ((y2 - y1) * (j + 1)) / n, w);
        }
      }
      along += l;
    }
  };
  for (const it of items) {
    if (it.k === 'line') dashed([[it.x1, it.y1], [it.x2, it.y2]], widthOf[it.s] ?? 0.2, it.s === 'hidden');
    else if (it.k === 'circle') dashed(arcPts(it.cx, it.cy, it.r, 0, 360), widthOf[it.s] ?? 0.2, it.s === 'hidden');
    else if (it.k === 'arc') dashed(arcPts(it.cx, it.cy, it.r, it.a0, it.a1), widthOf[it.s] ?? 0.2, it.s === 'hidden');
    else if (it.k === 'poly') {
      const pts: [number, number][] = [];
      for (let i = 0; i < it.pts.length; i += 2) pts.push([it.pts[i]!, it.pts[i + 1]!]);
      if (it.closed || it.fill) pts.push(pts[0]!);
      dashed(pts, it.fill ? 0.3 : (widthOf[it.s] ?? 0.2), it.s === 'hidden');
    } else if (it.k === 'hatch') {
      // 45° lines inside the section (even-odd), sampled every 0.25 mm.
      const inside = (x: number, y: number) => {
        let c = false;
        for (const l of it.loops) {
          for (let i = 0, j = l.length - 2; i < l.length; j = i, i += 2) {
            const xi = l[i]!, yi = l[i + 1]!, xj = l[j]!, yj = l[j + 1]!;
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
          }
        }
        return c;
      };
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const l of it.loops) for (let i = 0; i < l.length; i += 2) {
        x0 = Math.min(x0, l[i]!);
        x1 = Math.max(x1, l[i]!);
        y0 = Math.min(y0, l[i + 1]!);
        y1 = Math.max(y1, l[i + 1]!);
      }
      for (let c = x0 + y0 - (y1 - y0); c < x1 + y1; c += it.spacing * Math.SQRT2) {
        // Lines x + y = c (45° on paper, rising to the right).
        for (let x = x0; x <= x1; x += 0.25) {
          const y = c - x;
          if (y >= y0 && y <= y1 && inside(x, y) && inside(x + 0.25, y - 0.25)) stroke(x, y, x + 0.25, y - 0.25, 0.15);
        }
      }
    } else if (it.k === 'text') {
      // The 5x7 font, scaled to the text height, rotated for vertical dimensions.
      const text = it.t.replace(/[Ø⌀]/g, 'O').replace(/×/g, 'X').replace(/°/g, '');
      const g = { width: text.length * 6, height: 7, rgb: new Uint8Array(text.length * 6 * 7 * 3).fill(255) };
      drawText(g, text, 0, 0, [0, 0, 0]);
      const px = (it.h / 7) * k;
      const w = g.width * px;
      const shift = it.anchor === 'middle' ? w / 2 : it.anchor === 'end' ? w : 0;
      const rot = ((it.rot ?? 0) * Math.PI) / 180;
      const c = Math.cos(rot), s = Math.sin(rot);
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < g.width; x++) {
          if (g.rgb[(y * g.width + x) * 3]! > 128) continue;
          for (let sy = 0; sy < Math.ceil(px); sy++) {
            for (let sx = 0; sx < Math.ceil(px); sx++) {
              const lx = x * px + sx - shift, ly = (y - 7) * px + sy + px * 0.5;
              dark(Math.round(it.x * k + lx * c + ly * s), Math.round(it.y * k - lx * s + ly * c), 1);
            }
          }
        }
      }
    }
  }
  return encodePng(tile);
}

export function cadDrawingTool(state: CadState): Tool<CadDrawingInput> {
  return {
    name: 'CadDrawing',
    description:
      'Make a dimensioned 2D engineering drawing of the last build, ready to send to a machine shop: orthographic views ' +
      '(third angle by default) with hidden lines and centre lines, an isometric view, optional section A-A, automatic ISO ' +
      'dimensions (overall sizes, hole positions from the lower-left datum, hole callouts with counterbores / countersinks, ' +
      'radii, steps), and an ISO title block with material, scale, general tolerances and notes. Writes SVG and PDF next to ' +
      'the build, plus a DXF of a view or the flat profile for laser cutting on request. Put thread callouts, GD&T and ' +
      'finishes in `notes`.',
    parameters: {
      type: 'object',
      properties: {
        body: { type: 'string', description: 'Only this body (by name). Default: every body, drawn as one part.' },
        views: { type: 'array', items: { type: 'string', enum: VIEWS }, description: 'Default front, top, right, iso. "section" replaces the right view with section A-A.' },
        projection: { type: 'string', enum: ['third', 'first'], description: 'Projection method. Default third (ASME); first is the ISO / European convention.' },
        material: { type: 'string', description: 'e.g. "Aluminium 6082-T6". Also gives the mass in the title block.' },
        tolerance: { type: 'string', description: 'General tolerance class. Default "ISO 2768-m".' },
        notes: { type: 'array', items: { type: 'string' }, description: 'Extra numbered notes: thread callouts ("2× M6x1-6H THRU"), GD&T, finish, heat treatment.' },
        sheet: { type: 'string', enum: ['auto', 'A4', 'A3', 'A2', 'A1'], description: 'Default auto.' },
        scale: { type: 'string', description: 'e.g. "1:2" or "2:1". Default: the largest standard scale that fits.' },
        section_at: { type: 'number', description: 'x (mm) of the cutting plane for section A-A. Default: through the main hole or boss.' },
        dxf: { type: 'string', description: 'Also write a DXF (R12, mm): "front", "top", "right", "section", "profile" (the flat outline through the base, for laser cutting) or "section:z=4".' },
        title: { type: 'string', description: 'Title in the title block. Default: the part name.' },
        revision: { type: 'string', description: 'Revision letter. Default A.' },
      },
      additionalProperties: false,
    },
    normalize(raw) {
      const out = { ...raw };
      if (typeof out.views === 'string') out.views = (out.views as string).split(/[\s,]+/).filter(Boolean);
      if (typeof out.notes === 'string') out.notes = [out.notes];
      if (typeof out.scale === 'number') out.scale = String(out.scale);
      if (typeof out.projection === 'string') out.projection = /first|1|iso|euro/i.test(out.projection as string) ? 'first' : 'third';
      return out;
    },
    isReadOnly: () => false,
    permission: (input, ctx) => {
      const dir = state.last?.outDir ?? ctx.cwd;
      return { tool: 'CadDrawing', kind: 'edit', target: dir, description: `Write the drawing (SVG, PDF${input.dxf ? ', DXF' : ''}) to ${shortPath(ctx, dir)}` };
    },
    label: (input) => [input.body, input.views?.join(','), input.dxf ? `dxf ${input.dxf}` : ''].filter(Boolean).join(' '),
    async execute(input, ctx): Promise<ToolResult> {
      const last = state.last;
      if (!last || last.meshes.length === 0) return errorResult('Nothing to draw yet: build a script with CadRun first.');
      let meshes = last.meshes;
      let name = path.basename(last.script, path.extname(last.script));
      const notes: string[] = [];
      if (input.body) {
        const i = last.report.bodies.findIndex((b) => b.name === input.body);
        if (i < 0 || !last.meshes[i]) return errorResult(`No body named "${input.body}". Bodies: ${last.report.bodies.map((b) => b.name).join(', ')}`);
        meshes = [last.meshes[i]!];
        name = input.body;
      } else if (last.meshes.length > 1) {
        notes.push(`The drawing shows all ${last.meshes.length} bodies as one part; pass \`body\` for a detail drawing of one.`);
      }
      const views = input.views?.filter((v): v is ViewName => VIEWS.includes(v));
      if (input.views && views && views.length !== input.views.length) return errorResult(`Unknown view: use ${VIEWS.join(', ')}.`);
      const opts: DrawingOptions = {
        name,
        title: input.title,
        views,
        projection: input.projection,
        material: input.material,
        tolerance: input.tolerance,
        notes: input.notes,
        sheet: input.sheet,
        scale: input.scale,
        sectionAt: input.section_at,
        dxf: input.dxf,
        revision: input.revision,
      };
      let result;
      try {
        result = makeDrawing(meshes, opts);
      } catch (e) {
        return errorResult(`Could not make the drawing: ${(e as Error).message}`);
      }
      const dir = last.outDir;
      fs.mkdirSync(dir, { recursive: true });
      const base = slug(name);
      const files: string[] = [];
      const write = (file: string, data: string | Buffer) => {
        const f = path.join(dir, file);
        fs.writeFileSync(f, data);
        files.push(shortPath(ctx, f));
        return f;
      };
      write(`${base}-drawing.svg`, result.svg);
      write(`${base}-drawing.pdf`, result.pdf);
      if (result.dxf) write(`${base}-${slug(result.dxfName ?? 'view')}.dxf`, result.dxf);
      const lines = [
        `Wrote ${files.join(', ')}.`,
        `Sheet ${result.sheet} landscape, scale ${result.scale}, ${input.projection === 'first' ? 'first' : 'third'}-angle projection; views: ${result.views.join(', ')}.`,
        '',
        'On the drawing:',
        ...result.dimensions.map((d) => `  ${d}`),
      ];
      const warnings = [...notes, ...result.warnings];
      if (warnings.length) lines.push('', 'Warnings:', ...warnings.map((w) => `  ${w}`));
      lines.push('', 'Check before sending: every feature located from a datum, tolerances on fits (bearing seats, dowel holes) added as notes or GD&T, thread callouts in the notes.');
      const summary = `Drawing ${result.sheet} ${result.scale}, ${result.dimensions.length} dimensions`;
      if (!ctx.session.vision) return { content: lines.join('\n'), summary };
      const png = rasterize(result.items, result.width, result.height);
      return { content: lines.join('\n'), summary, images: [{ type: 'image', mediaType: 'image/png', data: png.toString('base64') }] };
    },
  };
}
