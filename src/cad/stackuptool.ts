/**
 * CadStackup: a 1D tolerance stack-up (worst case, RSS, Monte Carlo) and ISO 286 fits.
 */
import { isoFit, isoLimits, stackup, type ContributorInput, type Requirement } from './stackup.ts';
import { errorResult, type Tool, type ToolResult } from '../tools/types.ts';

export interface CadStackupInput {
  what?: 'stackup' | 'fit' | 'limits';
  name?: string;
  contributors?: ContributorInput[];
  requirement?: Requirement;
  distribution?: 'normal' | 'uniform';
  samples?: number;
  seed?: number;
  hole?: string;
  shaft?: string;
  nominal?: number;
  cls?: string;
}

const f = (n: number, d = 4): string => (Number.isFinite(n) ? (Math.abs(n) < 0.5 * 10 ** -d ? '0' : n.toFixed(d).replace(/\.?0+$/, '')) : n > 0 ? '∞' : '-∞');
const um = (mm: number) => mm === 0 ? '0' : `${mm > 0 ? '+' : '−'}${f(Math.abs(mm) * 1000, 1)}`;
const pct = (x: number) => (x === 0 ? '0%' : x < 1e-4 ? `${f(x * 1e6, 1)} ppm` : `${f(x * 100, x < 0.01 ? 3 : 2)}%`);

function fitText(input: CadStackupInput): ToolResult {
  let hole = input.hole, shaft = input.shaft, nominal = input.nominal;
  const combined = /^\s*(?:[Øø⌀]\s*)?(\d+(?:\.\d+)?)?\s*([A-Z]{1,2}\d{1,2})\s*\/\s*([a-z]{1,2}\d{1,2})\s*$/.exec(input.cls ?? hole ?? '');
  if (combined) {
    nominal ??= combined[1] ? Number(combined[1]) : undefined;
    hole = combined[2];
    shaft = combined[3];
  }
  if (!hole || !shaft) return errorResult('Give `hole` and `shaft` classes (e.g. "H7" and "g6") and `nominal`, or `cls` like "8H7/g6".');
  const r = isoFit(hole, shaft, nominal);
  const lines = [
    `Ø${r.hole.size} ${r.hole.cls}/${r.shaft.cls} (ISO 286, µm): hole ${um(r.hole.upper)} / ${um(r.hole.lower)} (Ø${f(r.hole.size + r.hole.lower)}..${f(r.hole.size + r.hole.upper)}), shaft ${um(r.shaft.upper)} / ${um(r.shaft.lower)} (Ø${f(r.shaft.size + r.shaft.lower)}..${f(r.shaft.size + r.shaft.upper)}).`,
    r.type === 'clearance'
      ? `Clearance fit: clearance ${f(r.minClearance)}..${f(r.maxClearance)} mm.`
      : r.type === 'interference'
        ? `Interference fit: interference ${f(-r.maxClearance)}..${f(-r.minClearance)} mm.`
        : `Transition fit: from ${f(-r.minClearance)} mm interference to ${f(r.maxClearance)} mm clearance.`,
  ];
  return { content: lines.join('\n'), summary: `${r.hole.cls}/${r.shaft.cls} ${r.type}` };
}

function limitsText(input: CadStackupInput): ToolResult {
  const cls = input.cls ?? input.hole ?? input.shaft;
  if (!cls) return errorResult('Give `cls`, e.g. "8H7" or "g6" with `nominal`.');
  const l = isoLimits(cls, input.nominal);
  return { content: `Ø${l.size} ${l.cls} (ISO 286, IT ${l.it} µm): ${um(l.upper)} / ${um(l.lower)} µm → Ø${f(l.size + l.lower)}..${f(l.size + l.upper)} mm.`, summary: `${l.size}${l.cls}` };
}

function stackText(input: CadStackupInput): ToolResult {
  if (!input.contributors?.length) return errorResult('Give `contributors`: [{name, nominal, direction: +1 or -1, tolerance}] around the loop from the datum.');
  if (!input.requirement) return errorResult('Give the `requirement`: {min, max} for the gap (either may be left out).');
  const r = stackup(input.contributors, input.requirement, { distribution: input.distribution, samples: input.samples, seed: input.seed });
  const req = input.requirement;
  const reqText = req.min !== undefined && req.max !== undefined ? `${f(req.min)}..${f(req.max)}` : req.min !== undefined ? `≥ ${f(req.min)}` : `≤ ${f(req.max!)}`;
  const nameW = Math.max(11, ...r.contributors.map((c) => c.name.length));
  const lines = [`Stack-up${input.name ? ` "${input.name}"` : ''}: ${r.contributors.length} contributors, requirement ${reqText} mm. + opens the gap, − closes it.`];
  lines.push(`${'contributor'.padEnd(nameW)}  dir  nominal    tolerance                 σ        var%   wc%`);
  r.contributors.forEach((c, i) => {
    lines.push(`${c.name.padEnd(nameW)}  ${c.direction > 0 ? ' + ' : ' − '}  ${f(c.nominal).padStart(8)}   ${c.source.padEnd(24)}  ${f(c.sigma, 4).padEnd(7)}  ${f(r.varianceShare[i]! * 100, 1).padStart(5)}  ${f(r.worstShare[i]! * 100, 1).padStart(5)}${c.distribution === 'uniform' ? '  (uniform)' : ''}`);
  });
  const ok = (a: number, b: number) => ((req.min === undefined || a >= req.min - 1e-12) && (req.max === undefined || b <= req.max + 1e-12) ? 'within' : 'OUT');
  lines.push(`Nominal gap ${f(r.nominal)} mm${Math.abs(r.mean - r.nominal) > 1e-9 ? `; mid-tolerance gap ${f(r.mean)} mm (asymmetric tolerances shift it)` : ''}.`);
  lines.push(`Worst case: ${f(r.worst.min)}..${f(r.worst.max)} mm (±${f((r.worst.max - r.worst.min) / 2)}): ${ok(r.worst.min, r.worst.max)}.`);
  lines.push(`RSS (±tol = ±3σ): ${f(r.rss.min)}..${f(r.rss.max)} mm (±${f(r.rss.half)}): ${ok(r.rss.min, r.rss.max)}; σ ${f(r.sigma, 5)}, predicted out of spec ${pct(r.predicted.outOfSpec)}${r.predicted.cpk !== undefined ? `, Cpk ${f(r.predicted.cpk, 2)}` : ''}.`);
  const mc = r.monteCarlo;
  lines.push(`Monte Carlo (${mc.samples} samples, seed ${mc.seed}): mean ${f(mc.mean)}, σ ${f(mc.sigma, 5)}, range ${f(mc.min)}..${f(mc.max)}; out of spec ${pct(mc.outOfSpec)}${mc.below && mc.above ? ` (${pct(mc.below)} too small, ${pct(mc.above)} too large)` : mc.below ? ' (too small)' : mc.above ? ' (too large)' : ''}${mc.cpk !== undefined ? `, Cpk ${f(mc.cpk, 2)}` : ''}.`);
  const top = r.contributors[r.tighten]!;
  const verdict =
    r.verdict === 'pass'
      ? 'PASS worst case: every part in tolerance gives a good assembly.'
      : r.verdict === 'pass-statistical'
        ? `PASS statistically only: worst case can miss; expect ~${pct(mc.outOfSpec)} out of spec. Fine for volume production with process control; for one-offs or safety-critical fits use worst case.`
        : `FAIL: even the statistical (RSS) range misses the requirement; ~${pct(mc.outOfSpec)} out of spec.`;
  lines.push(verdict);
  if (r.verdict !== 'pass' || (mc.cpk !== undefined && mc.cpk < 1.33)) {
    const room = Math.min(req.max !== undefined ? req.max - r.mean : Infinity, req.min !== undefined ? r.mean - req.min : Infinity);
    if (room <= 0) lines.push(`The mid-tolerance gap is outside the requirement: change a nominal (move the gap by ${f(req.min !== undefined && r.mean < req.min ? req.min - r.mean : r.mean - (req.max ?? r.mean))} mm or more) before tightening tolerances.`);
    else
      lines.push(
        `Tighten first: ${top.name} (${f(r.varianceShare[r.tighten]! * 100, 0)}% of the variance)` +
          (r.tightenTo !== undefined
            ? `: ±${f((top.upper - top.lower) / 2)} → ±${f(r.tightenTo)} gives Cpk 1.33 with the rest unchanged.`
            : `: tightening it alone cannot reach Cpk 1.33; tighten the next contributors too, or recentre the nominals (the gap's centre is ${f(room)} mm from the nearest limit).`),
      );
    if (req.min !== undefined && req.max !== undefined) {
      const centre = (req.min + req.max) / 2;
      if (Math.abs(r.mean - centre) > (req.max - req.min) * 0.1) lines.push(`The gap is off-centre: its mid-tolerance value ${f(r.mean)} vs the requirement's centre ${f(centre)}. Moving a nominal by ${f(centre - r.mean)} mm centres it.`);
    }
  }
  const status = r.verdict === 'pass' ? 'pass (worst case)' : r.verdict === 'pass-statistical' ? 'pass (RSS only)' : 'fail';
  return { content: lines.join('\n'), summary: `${status}, ${pct(mc.outOfSpec)} out` };
}

const toleranceSchema = {
  description: 'A number (±), a string ("±0.1", "+0.1/-0.05", an ISO 286 class "8H7"/"g6", an ISO 2768 class "f"/"m"/"c"/"v"), {plus, minus} (minus as a magnitude) or signed {upper, lower}.',
  anyOf: [
    { type: 'number' },
    { type: 'string' },
    { type: 'object', properties: { plus: { type: 'number' }, minus: { type: 'number' } }, required: ['plus', 'minus'], additionalProperties: false },
    { type: 'object', properties: { upper: { type: 'number' }, lower: { type: 'number' } }, required: ['upper', 'lower'], additionalProperties: false },
  ],
};

/** `state` is unused (the stack-up needs no build); taken so it registers like the other CAD tools. */
export function cadStackupTool(_state?: unknown): Tool<CadStackupInput> {
  return {
    name: 'CadStackup',
    description:
      'Tolerance analysis. what "stackup" (default): a 1D chain of `contributors` around the loop from a datum to the gap, each {name, nominal, direction +1 (bigger opens the gap) or -1, tolerance}, and the `requirement` {min, max}; reports nominal, worst case, RSS, a seeded Monte Carlo (out-of-spec fraction, Cpk), each contributor\'s share, a verdict and what to tighten. ' +
      'what "fit": ISO 286 `hole` + `shaft` classes on a `nominal` (or `cls` "8H7/g6") → clearance range and fit type. what "limits": one class\'s deviations.',
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['stackup', 'fit', 'limits'] },
        name: { type: 'string', description: 'The gap or requirement, e.g. "lid to housing gap".' },
        contributors: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              nominal: { type: 'number', description: 'mm. Optional when the tolerance is an ISO 286 class with the size, e.g. "8H7".' },
              direction: { type: 'number', enum: [1, -1] },
              tolerance: toleranceSchema,
              distribution: { type: 'string', enum: ['normal', 'uniform'] },
            },
            required: ['name', 'direction', 'tolerance'],
            additionalProperties: false,
          },
        },
        requirement: { type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' } }, additionalProperties: false },
        distribution: { type: 'string', enum: ['normal', 'uniform'], description: 'Default for contributors: normal with ±tol = ±3σ.' },
        samples: { type: 'number', description: 'Monte Carlo samples. Default 100000.' },
        seed: { type: 'number', description: 'Monte Carlo seed. Default 1.' },
        hole: { type: 'string', description: 'fit: hole class, e.g. H7.' },
        shaft: { type: 'string', description: 'fit: shaft class, e.g. g6.' },
        nominal: { type: 'number', description: 'fit, limits: basic size, mm.' },
        cls: { type: 'string', description: 'fit: "8H7/g6"; limits: "8H7" or "g6".' },
      },
      additionalProperties: false,
    },
    normalize(raw) {
      const out = { ...raw };
      if (typeof out.contributors === 'string') {
        try {
          out.contributors = JSON.parse(out.contributors);
        } catch {
          // leave it for validation to report
        }
      }
      if (Array.isArray(out.contributors)) {
        out.contributors = out.contributors.map((c: Record<string, unknown>) => {
          const x = { ...c };
          if (typeof x.direction === 'string') x.direction = /^\s*-/.test(x.direction) ? -1 : 1;
          if (typeof x.nominal === 'string' && Number.isFinite(Number(x.nominal))) x.nominal = Number(x.nominal);
          return x;
        });
      }
      if (!out.what) out.what = out.contributors ? 'stackup' : out.hole && out.shaft ? 'fit' : out.cls && String(out.cls).includes('/') ? 'fit' : out.what;
      return out;
    },
    isReadOnly: () => true,
    label: (input) => input.name ?? input.what ?? 'stackup',
    async execute(input): Promise<ToolResult> {
      try {
        const what = input.what ?? (input.contributors ? 'stackup' : input.hole && input.shaft ? 'fit' : 'limits');
        if (what === 'fit') return fitText(input);
        if (what === 'limits') return limitsText(input);
        return stackText(input);
      } catch (e) {
        return errorResult((e as Error).message);
      }
    },
  };
}
