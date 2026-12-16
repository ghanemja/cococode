/**
 * A script's parameters: the plain numbers its top-level lines assign (`width = 60`, `w, d = 60, 40`,
 * OpenSCAD's `width = 60;`). The live viewer turns them into sliders; a build can override them by
 * name, and the chosen values can be written back into the script.
 *
 * A range can be given the way OpenSCAD's Customizer reads it, in a comment after the value:
 * `width = 60  # [20:200]` or `width = 60; // [20:5:200]` (min:step:max).
 */

export type ScriptLanguage = 'python' | 'openscad';

export interface Param {
  name: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** 0-based line of the assignment. */
  line: number;
  /** Position in a tuple assignment (`a, b = 1, 2`), else 0. */
  index: number;
  /** Text of the comment on that line, if any (the range comment excluded). */
  note?: string;
}

const NUMBER = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?`;
const NAME = String.raw`[A-Za-z_]\w*`;
const PY_SINGLE = new RegExp(String.raw`^(${NAME})\s*=\s*(${NUMBER})\s*(?:#(.*))?$`);
const PY_TUPLE = new RegExp(String.raw`^(${NAME}(?:\s*,\s*${NAME})+)\s*=\s*\(?\s*(${NUMBER}(?:\s*,\s*${NUMBER})+)\s*\)?\s*(?:#(.*))?$`);
const SCAD = new RegExp(String.raw`^(${NAME})\s*=\s*(${NUMBER})\s*;\s*(?://(.*))?$`);
const RANGE = /\[\s*(-?[\d.]+)\s*:\s*(-?[\d.]+)\s*(?::\s*(-?[\d.]+)\s*)?\]/;

export function languageOf(script: string): ScriptLanguage {
  return script.toLowerCase().endsWith('.scad') ? 'openscad' : 'python';
}

function decimals(text: string): number {
  const m = /\.(\d+)/.exec(text.replace(/[eE].*$/, ''));
  return m ? m[1]!.length : 0;
}

/** A slider range: from the comment when it has one, else a guess around the value. */
function range(value: number, literal: string, comment: string | undefined): { min: number; max: number; step: number; note?: string } {
  const r = comment ? RANGE.exec(comment) : null;
  const note = comment?.replace(RANGE, '').trim() || undefined;
  if (r) {
    const a = Number(r[1]);
    const b = Number(r[2]);
    const c = r[3] === undefined ? undefined : Number(r[3]);
    // [min:max] or [min:step:max]
    if (c === undefined) return { min: a, max: b, step: decimals(literal) ? 10 ** -decimals(literal) : 1, note };
    return { min: a, max: c, step: b, note };
  }
  const d = decimals(literal);
  const step = d ? Math.max(10 ** -Math.min(d, 2), 0.01) : Math.abs(value) >= 5 ? 1 : 0.5;
  const span = Math.max(Math.abs(value) * 2, 10);
  const min = value > 0 ? Number((value * 0.1).toFixed(d ? Math.min(d, 2) : 0)) || step : value - span;
  return { min, max: value + span, step, note };
}

/** The parameters a script assigns at its top level, in file order. Each name is listed once. */
export function extractParams(text: string, language: ScriptLanguage): Param[] {
  const out: Param[] = [];
  const seen = new Set<string>();
  const lines = text.split('\n');
  lines.forEach((raw, line) => {
    const src = raw.replace(/\r$/, '');
    if (/^\s/.test(src)) return; // top level only
    const add = (name: string, literal: string, index: number, comment: string | undefined) => {
      if (seen.has(name) || name.startsWith('_')) return;
      seen.add(name);
      const value = Number(literal);
      if (!Number.isFinite(value)) return;
      out.push({ name, value, line, index, ...range(value, literal, comment) });
    };
    if (language === 'openscad') {
      const m = SCAD.exec(src);
      if (m) add(m[1]!, m[2]!, 0, m[3]);
      return;
    }
    const single = PY_SINGLE.exec(src);
    if (single) {
      add(single[1]!, single[2]!, 0, single[3]);
      return;
    }
    const tuple = PY_TUPLE.exec(src);
    if (tuple) {
      const names = tuple[1]!.split(',').map((s) => s.trim());
      const values = tuple[2]!.split(',').map((s) => s.trim());
      if (names.length === values.length) names.forEach((n, i) => add(n, values[i]!, i, tuple[3]));
    }
  });
  return out;
}

function formatNumber(value: number, like: number): string {
  if (Number.isInteger(value) && Number.isInteger(like)) return String(value);
  return String(Number(value.toFixed(6)));
}

/** The script with these parameters' values written in place of their literals. Other text is unchanged. */
export function applyParams(text: string, values: Record<string, number>, language: ScriptLanguage): string {
  const params = extractParams(text, language).filter((p) => typeof values[p.name] === 'number' && Number.isFinite(values[p.name]));
  if (!params.length) return text;
  const lines = text.split('\n');
  for (const p of params) {
    const src = lines[p.line]!;
    // Find the index-th number literal after the '=' and replace just that.
    const eq = src.indexOf('=');
    const comment = language === 'openscad' ? src.indexOf('//', eq) : src.indexOf('#', eq);
    const end = comment >= 0 ? comment : src.length;
    const rhs = src.slice(eq + 1, end);
    let n = -1;
    const replaced = rhs.replace(new RegExp(NUMBER, 'g'), (lit) => (++n === p.index ? formatNumber(values[p.name]!, p.value) : lit));
    lines[p.line] = src.slice(0, eq + 1) + replaced + src.slice(end);
  }
  return lines.join('\n');
}
