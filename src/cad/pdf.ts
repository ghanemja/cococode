/**
 * A minimal vector PDF writer for engineering drawings: one page, paths in millimetres (y down, as
 * the drawing's display list is), dashed lines, filled arrowheads, hatching clipped to a section,
 * and Helvetica text. No dependencies: the file is written object by object with a correct xref.
 */
import type { Item } from './drawing.ts';

/** Helvetica advance widths (per 1000 em) for ASCII 32..126, from the standard AFM. */
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722,
  722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556,
  222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD_EXTRA = 1.06;
const EXTRA: Record<string, number> = { '⌀': 778, 'Ø': 778, '×': 584, '±': 584, '°': 400, '↧': 556, '⌴': 667, '⌵': 667, '–': 556, '—': 1000 };

/** Ratio of font size to capital height for Helvetica: drawings give text height as cap height. */
export const CAP = 0.718;

/** Width of a string in the units of `size` (the font size, not the cap height). */
export function textWidth(text: string, size: number, bold = false): number {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    w += c >= 32 && c <= 126 ? HELVETICA[c - 32]! : (EXTRA[ch] ?? 600);
  }
  return (w / 1000) * size * (bold ? HELVETICA_BOLD_EXTRA : 1);
}

/** Map a string to WinAnsi bytes for the standard Helvetica font, as a PDF literal string. */
function pdfString(text: string): string {
  const map: Record<string, number> = { '⌀': 0xd8, 'Ø': 0xd8, '×': 0xd7, '±': 0xb1, '°': 0xb0, '–': 0x96, '—': 0x97, 'µ': 0xb5, '²': 0xb2, '³': 0xb3 };
  let out = '(';
  for (const ch of text) {
    let c = map[ch] ?? ch.codePointAt(0)!;
    if (c > 255 || (c > 126 && c < 160)) c = 63; // ?
    if (c === 40 || c === 41 || c === 92) out += '\\' + String.fromCharCode(c);
    else if (c < 32 || c > 126) out += '\\' + c.toString(8).padStart(3, '0');
    else out += String.fromCharCode(c);
  }
  return out + ')';
}

const n = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

/** Stroke widths (mm) and dash patterns for each line style. Shared with the SVG writer. */
export const STYLES: Record<string, { width: number; dash?: number[] }> = {
  visible: { width: 0.5 },
  hidden: { width: 0.25, dash: [3, 1.2] },
  center: { width: 0.25 },
  thin: { width: 0.25 },
  dim: { width: 0.25 },
  border: { width: 0.7 },
  frame: { width: 0.35 },
  hatch: { width: 0.18 },
  phantom: { width: 0.25, dash: [8, 1.2, 1, 1.2, 1, 1.2] },
  chain: { width: 0.25, dash: [8, 1.2, 1, 1.2] },
  cut: { width: 0.25, dash: [8, 1.2, 1, 1.2] },
};

/** Bezier pieces (at most 90° each) of an arc; angles in degrees, counter-clockwise as seen on paper. */
function arcPath(cx: number, cy: number, r: number, a0: number, a1: number, move: boolean): string {
  const parts: string[] = [];
  const total = a1 - a0;
  const pieces = Math.max(1, Math.ceil(Math.abs(total) / 90));
  const step = ((total / pieces) * Math.PI) / 180;
  const k = (4 / 3) * Math.tan(step / 4);
  let a = (a0 * Math.PI) / 180;
  // y down: a point at angle a (counter-clockwise on paper) is (cx + r cos a, cy - r sin a).
  const P = (t: number) => [cx + r * Math.cos(t), cy - r * Math.sin(t)] as const;
  const [sx, sy] = P(a);
  if (move) parts.push(`${n(sx)} ${n(sy)} m`);
  for (let i = 0; i < pieces; i++) {
    const b = a + step;
    const [x0, y0] = P(a);
    const [x3, y3] = P(b);
    const c1x = x0 - k * r * Math.sin(a), c1y = y0 - k * r * Math.cos(a);
    const c2x = x3 + k * r * Math.sin(b), c2y = y3 + k * r * Math.cos(b);
    parts.push(`${n(c1x)} ${n(c1y)} ${n(c2x)} ${n(c2y)} ${n(x3)} ${n(y3)} c`);
    a = b;
  }
  return parts.join('\n');
}

/** The page content: every item of the display list as PDF operators, in mm with y down. */
function content(items: Item[], heightMm: number): string {
  const k = 72 / 25.4;
  const ops: string[] = [`${n(k)} 0 0 ${n(-k)} 0 ${n(heightMm * k)} cm`, '1 J 1 j 0 0 0 RG 0 0 0 rg'];
  let width = -1;
  let dash = '';
  const style = (s: string) => {
    const st = STYLES[s] ?? STYLES.thin!;
    if (st.width !== width) {
      ops.push(`${n(st.width)} w`);
      width = st.width;
    }
    const d = st.dash ? `[${st.dash.map(n).join(' ')}] 0 d` : '[] 0 d';
    if (d !== dash) {
      ops.push(d);
      dash = d;
    }
  };
  for (const it of items) {
    switch (it.k) {
      case 'line':
        style(it.s);
        ops.push(`${n(it.x1)} ${n(it.y1)} m ${n(it.x2)} ${n(it.y2)} l S`);
        break;
      case 'circle':
        style(it.s);
        ops.push(arcPath(it.cx, it.cy, it.r, 0, 360, true) + ' h S');
        break;
      case 'arc':
        style(it.s);
        ops.push(arcPath(it.cx, it.cy, it.r, it.a0, it.a1, true) + ' S');
        break;
      case 'poly': {
        if (it.pts.length < 4) break;
        style(it.s);
        const p = it.pts;
        let path = `${n(p[0]!)} ${n(p[1]!)} m`;
        for (let i = 2; i < p.length; i += 2) path += ` ${n(p[i]!)} ${n(p[i + 1]!)} l`;
        if (it.closed || it.fill) path += ' h';
        ops.push(path + (it.fill ? (it.fill === 'white' ? ' 1 g f 0 g' : ' f') : ' S'));
        break;
      }
      case 'hatch': {
        // Clip to the section (even-odd), then draw the hatch lines across its bounding box.
        let path = '';
        let lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
        for (const loop of it.loops) {
          if (loop.length < 6) continue;
          path += `${n(loop[0]!)} ${n(loop[1]!)} m`;
          for (let i = 2; i < loop.length; i += 2) path += ` ${n(loop[i]!)} ${n(loop[i + 1]!)} l`;
          path += ' h\n';
          for (let i = 0; i < loop.length; i += 2) {
            lo = [Math.min(lo[0]!, loop[i]!), Math.min(lo[1]!, loop[i + 1]!)];
            hi = [Math.max(hi[0]!, loop[i]!), Math.max(hi[1]!, loop[i + 1]!)];
          }
        }
        if (!path) break;
        style('hatch');
        ops.push('q', path + 'W* n');
        for (const [x1, y1, x2, y2] of hatchLines(lo as [number, number], hi as [number, number], it.spacing, it.angle)) ops.push(`${n(x1)} ${n(y1)} m ${n(x2)} ${n(y2)} l S`);
        ops.push('Q');
        width = -1;
        dash = '';
        break;
      }
      case 'text': {
        const size = it.h / CAP;
        const w = textWidth(it.t, size, it.bold);
        const rot = ((it.rot ?? 0) * Math.PI) / 180;
        const c = Math.cos(rot), s = Math.sin(rot);
        const shift = it.anchor === 'middle' ? w / 2 : it.anchor === 'end' ? w : 0;
        // Text runs along (c, -s) on paper (y down); move the anchor back along it.
        const x = it.x - shift * c, y = it.y + shift * s;
        ops.push(`BT /${it.bold ? 'F2' : 'F1'} ${n(size)} Tf ${n(c)} ${n(-s)} ${n(-s)} ${n(-c)} ${n(x)} ${n(y)} Tm ${pdfString(it.t)} Tj ET`);
        break;
      }
    }
  }
  return ops.join('\n') + '\n';
}

/** Parallel lines at `angle` degrees (counter-clockwise on paper), `spacing` apart, covering a box. */
export function hatchLines(lo: [number, number], hi: [number, number], spacing: number, angle: number): [number, number, number, number][] {
  const a = (angle * Math.PI) / 180;
  const dx = Math.cos(a), dy = -Math.sin(a); // along the hatch, y down
  const nx = -dy, ny = dx; // across it
  const corners = [lo, [hi[0], lo[1]], hi, [lo[0], hi[1]]] as [number, number][];
  const across = corners.map(([x, y]) => x * nx + y * ny);
  const along = corners.map(([x, y]) => x * dx + y * dy);
  const c0 = Math.min(...across), c1 = Math.max(...across);
  const t0 = Math.min(...along), t1 = Math.max(...along);
  const out: [number, number, number, number][] = [];
  for (let c = Math.ceil(c0 / spacing) * spacing; c <= c1; c += spacing) {
    out.push([c * nx + t0 * dx, c * ny + t0 * dy, c * nx + t1 * dx, c * ny + t1 * dy]);
  }
  return out;
}

/** A one-page PDF of the display list, `widthMm` × `heightMm`. */
export function toPdf(items: Item[], widthMm: number, heightMm: number, info: { title?: string; date?: Date } = {}): Buffer {
  const k = 72 / 25.4;
  const stream = content(items, heightMm);
  const d = info.date ?? new Date();
  const pad = (x: number) => String(x).padStart(2, '0');
  const stamp = `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(widthMm * k)} ${n(heightMm * k)}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>`,
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Title ${pdfString(info.title ?? 'Drawing')} /Producer (opencad) /Creator (opencad CadDrawing) /CreationDate (${stamp}) >>`,
  ];
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
