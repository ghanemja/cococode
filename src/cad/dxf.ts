/**
 * DXF R12 (AC1009) ASCII writer for one view or section of a part: LINE, CIRCLE and ARC entities in
 * millimetres, on layers VISIBLE, HIDDEN and CENTER with matching linetypes. R12 is the version every
 * laser, waterjet and CAM program reads. A small reader is included to check what was written.
 */

export type DxfLayer = 'VISIBLE' | 'HIDDEN' | 'CENTER' | 'CUT';

export type DxfEntity =
  | { type: 'line'; layer: DxfLayer; x1: number; y1: number; x2: number; y2: number }
  | { type: 'circle'; layer: DxfLayer; cx: number; cy: number; r: number }
  /** Counter-clockwise from a0 to a1, degrees. */
  | { type: 'arc'; layer: DxfLayer; cx: number; cy: number; r: number; a0: number; a1: number };

const num = (v: number): string => {
  const r = Math.round(v * 1e6) / 1e6;
  return (Object.is(r, -0) ? 0 : r).toString();
};

const LTYPES: [string, string, number[]][] = [
  ['CONTINUOUS', 'Solid line', []],
  ['DASHED', '__ __ __ __', [3, -1.2]],
  ['CENTER', '____ _ ____ _', [8, -1.2, 1, -1.2]],
];
const LAYERS: [DxfLayer, number, string][] = [
  ['VISIBLE', 7, 'CONTINUOUS'],
  ['HIDDEN', 8, 'DASHED'],
  ['CENTER', 4, 'CENTER'],
  ['CUT', 1, 'CONTINUOUS'],
];

/** The DXF text for the entities, with extents in the header. */
export function toDxf(entities: DxfEntity[]): string {
  const out: string[] = [];
  const g = (code: number, value: string | number) => out.push(String(code), typeof value === 'number' ? num(value) : value);
  let lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  const grow = (x: number, y: number) => {
    lo = [Math.min(lo[0]!, x), Math.min(lo[1]!, y)];
    hi = [Math.max(hi[0]!, x), Math.max(hi[1]!, y)];
  };
  for (const e of entities) {
    if (e.type === 'line') {
      grow(e.x1, e.y1);
      grow(e.x2, e.y2);
    } else {
      grow(e.cx - e.r, e.cy - e.r);
      grow(e.cx + e.r, e.cy + e.r);
    }
  }
  if (!entities.length) lo = hi = [0, 0];
  g(0, 'SECTION');
  g(2, 'HEADER');
  g(9, '$ACADVER');
  g(1, 'AC1009');
  g(9, '$INSBASE');
  g(10, 0); g(20, 0); g(30, 0);
  g(9, '$EXTMIN');
  g(10, lo[0]!); g(20, lo[1]!); g(30, 0);
  g(9, '$EXTMAX');
  g(10, hi[0]!); g(20, hi[1]!); g(30, 0);
  g(9, '$MEASUREMENT');
  g(70, 1);
  g(0, 'ENDSEC');
  g(0, 'SECTION');
  g(2, 'TABLES');
  g(0, 'TABLE');
  g(2, 'LTYPE');
  g(70, LTYPES.length);
  for (const [name, desc, pattern] of LTYPES) {
    g(0, 'LTYPE');
    g(2, name);
    g(70, 0);
    g(3, desc);
    g(72, 65);
    g(73, pattern.length);
    g(40, pattern.reduce((s, x) => s + Math.abs(x), 0));
    for (const p of pattern) g(49, p);
  }
  g(0, 'ENDTAB');
  g(0, 'TABLE');
  g(2, 'LAYER');
  g(70, LAYERS.length);
  for (const [name, color, ltype] of LAYERS) {
    g(0, 'LAYER');
    g(2, name);
    g(70, 0);
    g(62, color);
    g(6, ltype);
  }
  g(0, 'ENDTAB');
  g(0, 'ENDSEC');
  g(0, 'SECTION');
  g(2, 'ENTITIES');
  for (const e of entities) {
    if (e.type === 'line') {
      g(0, 'LINE');
      g(8, e.layer);
      g(10, e.x1); g(20, e.y1); g(30, 0);
      g(11, e.x2); g(21, e.y2); g(31, 0);
    } else if (e.type === 'circle') {
      g(0, 'CIRCLE');
      g(8, e.layer);
      g(10, e.cx); g(20, e.cy); g(30, 0);
      g(40, e.r);
    } else {
      g(0, 'ARC');
      g(8, e.layer);
      g(10, e.cx); g(20, e.cy); g(30, 0);
      g(40, e.r);
      g(50, ((e.a0 % 360) + 360) % 360);
      g(51, ((e.a1 % 360) + 360) % 360);
    }
  }
  g(0, 'ENDSEC');
  g(0, 'EOF');
  return out.join('\n') + '\n';
}

export interface ParsedDxf {
  sections: string[];
  layers: string[];
  entities: { type: string; layer: string; codes: Record<number, number> }[];
}

/** Read back an ASCII DXF: section names, layers, and each entity with its numeric group codes. */
export function parseDxf(text: string): ParsedDxf {
  const lines = text.split(/\r?\n/);
  const pairs: [number, string][] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i]!.trim());
    if (!Number.isInteger(code)) throw new Error(`bad group code "${lines[i]}" at line ${i + 1}`);
    pairs.push([code, lines[i + 1]!.trim()]);
  }
  const result: ParsedDxf = { sections: [], layers: [], entities: [] };
  let section = '';
  let current: ParsedDxf['entities'][number] | undefined;
  let inLayer = false;
  for (let i = 0; i < pairs.length; i++) {
    const [code, value] = pairs[i]!;
    if (code === 0) {
      current = undefined;
      inLayer = false;
      if (value === 'SECTION') {
        const next = pairs[i + 1];
        if (!next || next[0] !== 2) throw new Error('SECTION without a name');
        section = next[1];
        result.sections.push(section);
        i++;
      } else if (value === 'ENDSEC') section = '';
      else if (value === 'EOF') return result;
      else if (section === 'ENTITIES') {
        current = { type: value, layer: '', codes: {} };
        result.entities.push(current);
      } else if (section === 'TABLES' && value === 'LAYER') inLayer = true;
      continue;
    }
    if (current) {
      if (code === 8) current.layer = value;
      else if (code >= 10 && code < 60) current.codes[code] = Number(value);
    } else if (inLayer && code === 2) result.layers.push(value);
  }
  throw new Error('no EOF');
}
