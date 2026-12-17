/**
 * Standard parts the agent designs around: screws, nuts, washers, heat-set inserts, bearings,
 * O-rings, circlips, keys, pipe threads. The numbers come from bd_warehouse's tables (Apache-2.0,
 * bundled unmodified in data/parts with its LICENSE and NOTICE); this file adds what each column
 * means and how to model the feature that receives the part, so a user can say "M3 heat-set
 * insert" or "a 608 bearing" and get the right hole without knowing the standard.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Tool } from '../tools/types.ts';
import { BEARINGS } from './standards.ts';

export function partsDir(): string {
  return fileURLToPath(new URL('../../data/parts/', import.meta.url));
}

interface TableInfo {
  file: string;
  title: string;
  /** Words that pick this table: any of them in the query. */
  words: string[];
  /** What the columns mean; columns not listed are shown under their own names. */
  glossary: Record<string, string>;
  /** How to model the feature that receives the part. */
  design: string;
  /** Column that holds the bearing designation (608, 6201...), if any. */
  designation?: string;
  /** Show only the columns in the glossary (the rest is catalogue detail). */
  only?: boolean;
}

const SCREW_HEAD = { dk: 'head ⌀', k: 'head height', s: 'hex key / across flats', t: 'key depth', short: 'shortest length', long: 'longest length', a: 'countersink angle °', recess: 'drive', n: 'slot width' };

export const TABLES: TableInfo[] = [
  {
    file: 'clearance_hole_sizes', title: 'Clearance holes for metric screws (ISO 273: close = fine, normal = medium, loose = coarse)',
    words: ['clearance', 'through', 'bolt hole', 'screw hole', 'clearance hole'],
    glossary: { Close: 'close ⌀', Normal: 'normal ⌀', Loose: 'loose ⌀' },
    design: 'Use normal for through holes, close where the screw also locates the part, loose for slotted or hand-assembled parts. Printed holes come out 0.1–0.2 mm small: add that on FDM.',
  },
  {
    file: 'tap_hole_sizes', title: 'Tap drill sizes for metric threads',
    words: ['tap', 'tapped', 'thread hole', 'threaded hole', 'tap drill'],
    glossary: { Soft: 'tap drill in soft material ⌀', Hard: 'tap drill in hard material ⌀' },
    design: 'Model the tapped hole at the tap drill ⌀ (soft for aluminium and plastics, hard for steel), with the thread length at least 1.5 × d in aluminium and 1 × d in steel. Do not model a printed thread below M6: tap it or use a heat-set insert.',
  },
  {
    file: 'heatset_nut_parameters', title: 'Heat-set threaded inserts for plastic parts',
    words: ['heat-set', 'heatset', 'heat set', 'insert', 'inserts', 'threaded insert'],
    glossary: { s: 'knurl ⌀', m: 'length', dc: 'collar ⌀', knurls: 'knurls', material_thickness: 'min part thickness', drill: 'hole (drill)', part: 'part no.' },
    design: 'Model a plain hole at the drill ⌀, at least the insert length + 1 mm deep (blind) so displaced plastic has room, in material at least the min part thickness deep, with 1.5–2 mm of wall (3+ perimeters) around the knurl ⌀. A 0.3 mm × 45° chamfer at the mouth helps it start straight. Vendor part numbers are copied from the table: check them with the vendor before ordering.',
  },
  {
    file: 'socket_head_cap_parameters', title: 'Socket head cap screws (ISO 4762, ASME B18.3)',
    words: ['socket head', 'cap screw', 'shcs', 'iso4762', 'iso 4762', 'counterbore', 'allen'],
    glossary: SCREW_HEAD,
    design: 'Counterbore ⌀ = head ⌀ + 0.5–1 mm, depth = head height + 0.2–0.5 mm, with the normal clearance hole below.',
  },
  {
    file: 'countersunk_head_parameters', title: 'Countersunk screws (ISO 10642, 14581, 14582, 2009, 7046)',
    words: ['countersunk', 'countersink', 'flat head', 'csk', 'iso10642'],
    glossary: SCREW_HEAD,
    design: 'Countersink to the head ⌀ + 0.2–0.4 mm at the listed angle (90° for metric) so the head sits just below flush, over the normal clearance hole.',
  },
  {
    file: 'pan_head_parameters', title: 'Pan head screws (ISO 14583, ISO 1580, ASME B18.6.3)',
    words: ['pan head', 'pan'],
    glossary: SCREW_HEAD,
    design: 'Leave the head ⌀ + 1 mm of flat seat around the clearance hole.',
  },
  {
    file: 'hex_head_parameters', title: 'Hex head bolts and screws (DIN 931, ISO 4014, ISO 4017)',
    words: ['hex head', 'hex bolt', 'bolt', 'iso4017', 'iso4014', 'din931'],
    glossary: SCREW_HEAD,
    design: 'Leave room for a socket around the head: about 2 × across-flats of clear space.',
  },
  {
    file: 'hex_nut_parameters', title: 'Hex nuts (ISO 4032 regular, ISO 4033 high, ISO 4035 thin)',
    words: ['nut', 'hex nut', 'nut trap', 'captive nut', 'iso4032'],
    glossary: { m: 'height', s: 'across flats' },
    design: 'A printed nut trap: hexagon pocket across flats + 0.2–0.3 mm, depth = nut height + 0.2 mm, flats aligned so the nut cannot turn. Across corners = across flats / cos 30°.',
  },
  {
    file: 'square_nut_parameters', title: 'Square nuts',
    words: ['square nut'],
    glossary: { m: 'height', s: 'width' },
    design: 'A slot of width + 0.2–0.3 mm lets a square nut slide in from the side and stay captive.',
  },
  {
    file: 'plain_washer_parameters', title: 'Plain washers (ISO 7089, 7091, 7093 large, 7094 extra large)',
    words: ['washer', 'washers'],
    glossary: { d1: 'inner ⌀', d2: 'outer ⌀', h: 'thickness' },
    design: 'A washer seat or spot face needs the outer ⌀ + 0.5 mm of flat.',
  },
  {
    file: 'metric_set_screw_parameters', title: 'Metric set screws (grub screws)',
    words: ['set screw', 'grub'],
    glossary: { Socket_Size: 'hex key', Socket_Depth: 'key depth' },
    design: 'Tap the hole radially onto a flat on the shaft; put the flat 0.5 mm deep for a D-shaft feel.',
  },
  {
    file: 'nominal_screw_lengths', title: 'Standard screw lengths by standard',
    words: ['length', 'lengths', 'how long'],
    glossary: { Unit: 'unit', Nominal_Sizes: 'stocked lengths' },
    design: 'Pick a stocked length: thread engagement of at least 1.5 × d in aluminium or plastic, 1 × d in steel, plus the nut height for through bolts.',
  },
  ...(['single_row_deep_groove_ball_bearing_parameters', 'single_row_capped_deep_groove_ball_bearing_parameters', 'single_row_angular_contact_ball_bearing_parameters', 'single_row_tapered_roller_bearing_parameters', 'single_row_cylindrical_roller_bearing_parameters'] as const).map(
    (file): TableInfo => ({
      file,
      title: `${file.replace(/_parameters$/, '').replace(/_/g, ' ').replace(/^single row/, 'Single-row')}s`,
      words: file.includes('deep_groove') ? (file.includes('capped') ? ['shielded', 'sealed', '2z', '2rs', 'capped'] : ['bearing', 'bearings', 'ball bearing', 'deep groove']) : file.includes('angular') ? ['angular contact'] : file.includes('tapered') ? ['tapered', 'taper roller'] : ['cylindrical roller', 'roller bearing'],
      glossary: { d: 'bore', D: 'outer ⌀', B: 'width', C: 'dynamic load kN', C0: 'static load kN', 'Speed-limit': 'max rpm', 'speed-limit': 'max rpm', Designation: 'designation', da: 'min shaft shoulder ⌀', damin: 'min shaft shoulder ⌀', damax: 'max shaft shoulder ⌀', Da: 'max housing shoulder ⌀', ra: 'max fillet radius' },
      only: true,
      design: 'Housing bore at the outer ⌀ (machined: H7 or J7 for a stationary outer ring; printed: +0.05–0.15 mm and test), shaft at the bore (k6 for a rotating inner ring, g6/h6 to slide). Shoulders: shaft shoulder at least the min shaft shoulder ⌀, housing shoulder at most the max housing shoulder ⌀, fillets under the max radius. See the fits-and-fasteners skill for tolerances.',
      designation: 'Designation',
    }),
  ),
  {
    file: 'o-ring_parameters', title: 'O-rings (ISO 3601 / AS568 sizes)',
    words: ['o-ring', 'oring', 'o ring', 'seal', 'as568'],
    glossary: { id: 'inner ⌀', w: 'cross-section', id_tol: '± inner ⌀', w_tol: '± cross-section' },
    design: 'Pick the cross-section first, then the gland from the static or dynamic gland table for that cross-section. Rings stretch 1–5% onto a rod groove; compress 1–3% into a bore groove.',
  },
  {
    file: 'o-ring_static_gland_parameters', title: 'O-ring glands, static (radial and face seals), by cross-section w',
    words: ['gland', 'static seal', 'face seal', 'o-ring groove', 'groove'],
    glossary: { w: 'cross-section', d_r_min: 'radial depth min', d_r_max: 'radial depth max', d_a_min: 'face depth min', d_a_max: 'face depth max', sq_r_p_min: 'radial squeeze % min', sq_r_p_max: 'radial squeeze % max', clr_max: 'max diametral clearance', g_w_0: 'groove width', g_r_min: 'groove radius min', g_r_max: 'groove radius max' },
    design: 'Groove width = g_w_0 (no backup ring); depth between the min and max for the seal direction (radial or face). Keep the gap between the parts under the max clearance or the ring extrudes.',
  },
  {
    file: 'o-ring_dynamic_gland_parameters', title: 'O-ring glands, dynamic (moving rods and pistons), by cross-section w',
    words: ['dynamic seal', 'piston', 'rod seal', 'moving seal'],
    glossary: { w: 'cross-section', d_min: 'depth min', d_max: 'depth max', sq_p_min: 'squeeze % min', sq_p_max: 'squeeze % max', clr_max: 'max diametral clearance', g_w_0: 'groove width', g_r_min: 'groove radius min', g_r_max: 'groove radius max' },
    design: 'Dynamic glands are deeper than static ones (less squeeze, less friction). Surface finish on the moving face matters: machined Ra ≤ 0.4 µm; a printed surface will not seal while moving.',
  },
  {
    file: 'din471', title: 'Retaining rings for shafts (DIN 471 external circlips), by shaft ⌀ d1',
    words: ['circlip', 'retaining ring', 'snap ring', 'e-clip', 'din471', 'shaft ring', 'external circlip'],
    glossary: { d1: 'shaft ⌀', s: 'ring thickness', d2: 'groove ⌀', 'd2_tol-': 'groove ⌀ tolerance', m: 'groove width', n: 'min groove-to-end distance', d4: 'swept ⌀ when fitted', FN: 'groove load kN', FR: 'ring load kN', nabl: 'max rpm', Pliers: 'pliers size' },
    only: true,
    design: 'Cut a groove to the groove ⌀ and width at least the min distance from the shaft end; leave the swept ⌀ clear around the ring.',
  },
  {
    file: 'din472', title: 'Retaining rings for bores (DIN 472 internal circlips), by bore ⌀ d1',
    words: ['internal circlip', 'bore ring', 'din472', 'housing circlip'],
    glossary: { d1: 'bore ⌀', s: 'ring thickness', d2: 'groove ⌀', 'd2_tol+': 'groove ⌀ tolerance', m: 'groove width', n: 'min groove-to-end distance', d4: 'free ⌀ inside when fitted', FN: 'groove load kN', FR: 'ring load kN', Pliers: 'pliers size' },
    only: true,
    design: 'Cut the groove into the bore at the groove ⌀ and width, at least the min distance from the bore face.',
  },
  {
    file: 'shaft_key_parameters', title: 'Parallel keys (DIN 6885), by shaft ⌀',
    words: ['key', 'keyway', 'din6885', 'parallel key'],
    glossary: { b: 'key width', h: 'key height' },
    design: 'Keyway width = key width (P9 fixed, N9 normal, D10 sliding in the hub when machined). Pick the row for the shaft ⌀; the other columns are the standard keyway depths and their tolerances.',
  },
  {
    file: 'iso_228_1', title: 'Pipe threads G (ISO 228-1, parallel, BSPP)',
    words: ['pipe thread', 'bsp', 'bspp', 'g thread', 'iso228', 'iso 228'],
    glossary: { tpi: 'threads per inch', major_diameter: 'major ⌀', pitch_diameter: 'pitch ⌀', minor_diameter: 'minor ⌀' },
    design: 'Parallel G threads seal on a washer or O-ring at the face, not on the thread: add a flat spot face of the fitting\'s hex size + 2 mm.',
  },
];

interface Table {
  info: TableInfo;
  columns: string[];
  rows: string[][];
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells: string[] = [];
    let cur = '', quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === ',' && !quoted) {
        cells.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    cells.push(cur.trim());
    rows.push(cells);
  }
  return rows;
}

let cache: Table[] | undefined;
let drills: Map<string, number> | undefined;

export function loadTables(dir = partsDir()): Table[] {
  if (cache) return cache;
  cache = TABLES.map((info) => {
    const [columns, ...rows] = parseCsv(readFileSync(`${dir}${info.file}.csv`, 'utf8'));
    return { info, columns: columns!, rows };
  });
  drills = new Map(parseCsv(readFileSync(`${dir}drill_sizes.csv`, 'utf8')).slice(1).map(([k, v]) => [k!, Number(v) * 25.4]));
  return cache;
}

/** Drill sizes are letters and numbers (#21, F) in inches: give the millimetres too. */
function drillText(v: string): string {
  const mm = drills?.get(v.trim());
  return mm ? `${v.trim()} (⌀${(Math.round(mm * 100) / 100).toFixed(2)})` : v;
}

/** "iso4762:dk " → group iso4762, field dk. */
function split(col: string): { group: string; field: string } {
  const c = col.trim();
  const i = c.indexOf(':');
  return i < 0 ? { group: '', field: c } : { group: c.slice(0, i), field: c.slice(i + 1).trim() };
}

function rowText(t: Table, row: string[]): string {
  const groups = new Map<string, string[]>();
  t.columns.forEach((col, i) => {
    if (i === 0) return;
    const v = row[i]?.trim();
    if (!v || v === '-' || v === '–' || v === '…') return;
    const { group, field } = split(col);
    if (t.info.only && !(field in t.info.glossary)) return;
    if (field === 'material_thickness' && Number(v) === 0) return;
    const label = t.info.glossary[field] ?? field;
    const value = field === 'drill' ? drillText(v) : v;
    const list = groups.get(group) ?? [];
    list.push(`${label} ${value}`);
    groups.set(group, list);
  });
  const parts = [...groups].map(([g, fields]) => (g ? `${g}: ${fields.join(', ')}` : fields.join(', ')));
  return `${row[0]}: ${parts.join('; ')}`;
}

/** Does a row's key name this size? "M3" matches "M3-0.5-Short" and "M3", not "M30". */
function sizeMatches(key: string, size: string): boolean {
  const k = key.trim().toLowerCase(), s = size.toLowerCase();
  if (k === s) return true;
  return k.startsWith(s) && /^[-x\s]/.test(k.slice(s.length));
}

export interface LookupResult {
  text: string;
  tables: string[];
  rows: number;
}

export function lookupParts(query: string, dir?: string): LookupResult {
  const tables = loadTables(dir);
  const q = ` ${query.toLowerCase().replace(/[_]/g, ' ')} `;
  // Sizes: M3, M2.5, a bare number (608, 10), or bore x OD x width (8x22x7).
  const metric = [...q.matchAll(/\bm(\d+(?:\.\d+)?)\b/g)].map((m) => `M${m[1]}`);
  const triple = /\b(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\b/.exec(q);
  const numbers = [...q.replace(/\bm\d+(\.\d+)?\b/g, ' ').matchAll(/(?<![\w.])(\d+(?:\.\d+)?(?:\/\d+)?)(?![\w.])/g)].map((m) => m[1]!);
  const scored = tables
    .map((t) => ({ t, score: Math.max(0, ...t.info.words.map((w) => (q.includes(w) ? w.length : 0))) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  // A bearing number alone ("608") picks the bearing tables.
  let picked = scored.map((x) => x.t);
  if (!picked.length && (numbers.length || triple)) picked = tables.filter((t) => t.info.designation);
  if (!picked.length && metric.length) picked = tables.filter((t) => ['clearance_hole_sizes', 'tap_hole_sizes', 'socket_head_cap_parameters', 'hex_nut_parameters', 'heatset_nut_parameters'].includes(t.info.file));
  if (!picked.length) {
    return {
      text: `No table matched "${query}". Tables: ${tables.map((t) => `${t.info.title} [${t.info.words[0]}]`).join('; ')}.`,
      tables: [],
      rows: 0,
    };
  }
  const out: string[] = [];
  const used: string[] = [];
  let total = 0;
  for (const t of picked.slice(0, 4)) {
    let rows = t.rows;
    if (metric.length) rows = rows.filter((r) => metric.some((m) => sizeMatches(r[0]!, m)));
    else if (triple && t.info.designation) {
      const [d, D, B] = triple.slice(1, 4).map(Number);
      const col = (name: string) => t.columns.findIndex((c) => split(c).field === name);
      rows = rows.filter((r) => Number(r[col('d')]) === d && Number(r[col('D')]) === D && Number(r[col('B')]) === B);
    } else if (numbers.length) {
      const di = t.info.designation ? t.columns.findIndex((c) => split(c).field === t.info.designation) : -1;
      rows = rows.filter((r) =>
        numbers.some((n) => {
          if (r[0]!.trim() === n || Number(r[0]) === Number(n)) return true;
          if (di < 0) return false;
          // "* 608", "608-2Z", "E2.608-2Z": the designation as a word.
          return new RegExp(`(^|[^\\d])${n.replace('.', '\\.')}($|[^\\d/])`).test(r[di] ?? '');
        }),
      );
    }
    const noSize = !metric.length && !numbers.length && !triple;
    if (!rows.length && !noSize) continue;
    used.push(t.info.file);
    out.push(`## ${t.info.title}`);
    if (noSize) {
      const keys = t.rows.map((r) => r[0]!);
      out.push(`Sizes: ${keys.slice(0, 40).join(', ')}${keys.length > 40 ? `, … (${keys.length} in all)` : ''}.`);
    } else {
      for (const r of rows.slice(0, 8)) out.push(`- ${rowText(t, r)}`);
      if (rows.length > 8) out.push(`  (${rows.length - 8} more; ask for one size)`);
      total += Math.min(rows.length, 8);
    }
    out.push(`Design: ${t.info.design}`);
  }
  // Bearings the catalogue tables lack: boundary dimensions from the ISO 15 list in standards.ts.
  if (!out.length && picked.some((t) => t.info.designation)) {
    const hits = BEARINGS.filter(([name, d, D, B]) => numbers.some((n) => n.toLowerCase() === name.toLowerCase()) || (triple && Number(triple[1]) === d && Number(triple[2]) === D && Number(triple[3]) === B));
    if (hits.length) {
      const design = picked.find((t) => t.info.designation)!.info.design;
      return {
        text: [
          '## Deep groove ball bearings (ISO 15 boundary dimensions)',
          ...hits.map(([name, d, D, B]) => `- ${name}: bore ${d}, outer ⌀ ${D}, width ${B}; shielded ${name}-2Z, sealed ${name}-2RS`),
          'Shoulder heights are not in this list: take the shaft shoulder ⌀ ≈ bore + (outer ⌀ − bore)/4 and the housing shoulder ⌀ ≈ outer ⌀ − (outer ⌀ − bore)/4, or the maker\'s catalogue.',
          `Design: ${design}`,
        ].join('\n'),
        tables: ['standards'],
        rows: hits.length,
      };
    }
  }
  if (!out.length) return { text: `No ${picked.map((t) => t.info.title).join(' or ')} entry matches "${query}". Ask without the size to list the sizes.`, tables: [], rows: 0 };
  out.push('All lengths in mm unless the table says otherwise. Source: bd_warehouse tables (Apache-2.0), data/parts.');
  return { text: out.join('\n'), tables: used, rows: total };
}

export function partLookupTool(): Tool<{ query: string }> {
  return {
    name: 'PartLookup',
    description:
      'Dimensions of standard parts and the features that receive them: clearance and tap holes, heat-set inserts (hole size, depth, wall), socket/countersunk/pan/hex screws (counterbores), nuts (nut traps), washers, set screws, ball and roller bearings (seats, shoulders), O-rings and their glands, DIN 471/472 circlips, DIN 6885 keys, G pipe threads. Use it instead of remembering a standard. Query in plain words with a size: "M3 heat-set insert", "M5 socket head", "608 bearing", "8x22x7 bearing", "o-ring gland 2.62", "circlip 10".',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What part and size, e.g. "M4 nut trap" or "6201 bearing". Without a size, lists the sizes.' } },
      required: ['query'],
    },
    isReadOnly: () => true,
    permission: () => null,
    label: (input) => String(input.query ?? ''),
    async execute(input) {
      const r = lookupParts(String(input.query ?? ''));
      return { content: r.text, summary: r.rows ? `${r.rows} row${r.rows === 1 ? '' : 's'}` : 'no match' };
    },
  };
}
