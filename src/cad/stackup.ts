/**
 * One-dimensional tolerance stack-ups and ISO fits.
 *
 * ISO 286-1 limits are derived the way the standard derives them: an IT grade gives the width of
 * the zone, a fundamental deviation (from the letter) places it; holes follow the general rule
 * (EI = -es for A..H) and the special rule with Δ = IT(n) - IT(n-1) for K, M, N (to IT8) and P..S
 * (to IT7). Covered: sizes up to 120 mm, IT1..IT14, shafts c d e f g h js k m n p r s and holes
 * C D E F G H JS K M N P R S. ISO 2768-1 general linear tolerances f, m, c, v.
 */
import { rng } from './scan.ts';

// ------------------------------------------------------------------------------ ISO 286

/** Upper bounds of the basic size ranges (mm): 0–3, 3–6, ..., 80–120. */
const RANGES = [3, 6, 10, 18, 30, 50, 80, 120];

/** Standard tolerance grades IT1..IT14 (µm) per range, ISO 286-1 Table 1. */
const IT: Record<number, number[]> = {
  1: [0.8, 1, 1, 1.2, 1.5, 1.5, 2, 2.5],
  2: [1.2, 1.5, 1.5, 2, 2.5, 2.5, 3, 4],
  3: [2, 2.5, 2.5, 3, 4, 4, 5, 6],
  4: [3, 4, 4, 5, 6, 7, 8, 10],
  5: [4, 5, 6, 8, 9, 11, 13, 15],
  6: [6, 8, 9, 11, 13, 16, 19, 22],
  7: [10, 12, 15, 18, 21, 25, 30, 35],
  8: [14, 18, 22, 27, 33, 39, 46, 54],
  9: [25, 30, 36, 43, 52, 62, 74, 87],
  10: [40, 48, 58, 70, 84, 100, 120, 140],
  11: [60, 75, 90, 110, 130, 160, 190, 220],
  12: [100, 120, 150, 180, 210, 250, 300, 350],
  13: [140, 180, 220, 270, 330, 390, 460, 540],
  14: [250, 300, 360, 430, 520, 620, 740, 870],
};

/** Shaft fundamental deviations (µm), ISO 286-1 Table 2: es for c..h (upper), ei for k..s (lower). */
const SHAFT_ES: Record<string, number[]> = {
  d: [-20, -30, -40, -50, -65, -80, -100, -120],
  e: [-14, -20, -25, -32, -40, -50, -60, -72],
  f: [-6, -10, -13, -16, -20, -25, -30, -36],
  g: [-2, -4, -5, -6, -7, -9, -10, -12],
  h: [0, 0, 0, 0, 0, 0, 0, 0],
};
const SHAFT_EI: Record<string, number[]> = {
  /** k for IT4..IT7; 0 for the other grades. */
  k: [0, 1, 1, 1, 2, 2, 2, 3],
  m: [2, 4, 6, 7, 8, 9, 11, 13],
  n: [4, 8, 10, 12, 15, 17, 20, 23],
  p: [6, 12, 15, 18, 22, 26, 32, 37],
};

/** Deviations that change inside a range: [upper bound of the sub-range, value]. */
const SUBRANGED: Record<string, [number, number][]> = {
  c: [[3, -60], [6, -70], [10, -80], [18, -95], [30, -110], [40, -120], [50, -130], [65, -140], [80, -150], [100, -170], [120, -180]],
  r: [[3, 10], [6, 15], [10, 19], [18, 23], [30, 28], [50, 34], [65, 41], [80, 43], [100, 51], [120, 54]],
  s: [[3, 14], [6, 19], [10, 23], [18, 28], [30, 35], [50, 43], [65, 53], [80, 59], [100, 71], [120, 79]],
};

function rangeIndex(size: number): number {
  if (!(size > 0) || size > 120) throw new Error(`ISO 286 limits here cover sizes above 0 up to 120 mm, not ${size} mm.`);
  return RANGES.findIndex((u) => size <= u);
}

function subranged(letter: string, size: number): number {
  const list = SUBRANGED[letter]!;
  return list.find(([u]) => size <= u)![1];
}

/** Standard tolerance IT`grade` for a basic size, µm. */
export function itGrade(grade: number, size: number): number {
  const row = IT[grade];
  if (!row) throw new Error(`IT${grade} is not covered (IT1..IT14).`);
  return row[rangeIndex(size)]!;
}

export interface Limits {
  /** Upper and lower deviation from the basic size, mm. */
  upper: number;
  lower: number;
  /** "H7", "g6". */
  cls: string;
  size: number;
  kind: 'hole' | 'shaft';
  /** The zone width, µm. */
  it: number;
}

const round = (v: number) => Math.round(v * 1e5) / 1e5;

/** Shaft deviations (µm) for letter and grade at size. */
function shaftDeviations(letter: string, grade: number, size: number): [number, number] {
  const i = rangeIndex(size);
  const it = itGrade(grade, size);
  if (letter === 'js') return [it / 2, -it / 2];
  if (letter in SHAFT_ES) {
    const es = SHAFT_ES[letter]![i]!;
    return [es, es - it];
  }
  if (letter === 'c') {
    const es = subranged('c', size);
    return [es, es - it];
  }
  let ei: number;
  if (letter === 'k') ei = grade >= 4 && grade <= 7 ? SHAFT_EI.k![i]! : 0;
  else if (letter in SHAFT_EI) ei = SHAFT_EI[letter]![i]!;
  else if (letter === 'r' || letter === 's') ei = subranged(letter, size);
  else throw new Error(`Shaft letter "${letter}" is not covered (c d e f g h js k m n p r s).`);
  return [ei + it, ei];
}

/** Hole deviations (µm), from the shaft deviations by the general and special rules. */
function holeDeviations(letter: string, grade: number, size: number): [number, number] {
  const it = itGrade(grade, size);
  const l = letter.toLowerCase();
  if (l === 'js') return [it / 2, -it / 2];
  if (['c', 'd', 'e', 'f', 'g', 'h'].includes(l)) {
    // General rule: EI = -es.
    const ei = -shaftDeviations(l, grade, size)[0];
    return [ei + it, ei];
  }
  const i = rangeIndex(size);
  const delta = size <= 3 || grade < 3 ? 0 : itGrade(grade, size) - itGrade(grade - 1, size);
  let es: number;
  if (l === 'k') {
    if (grade > 8) throw new Error('K is covered up to IT8.');
    es = -SHAFT_EI.k![i]! + delta;
  } else if (l === 'm') es = grade <= 8 ? -SHAFT_EI.m![i]! + delta : -SHAFT_EI.m![i]!;
  else if (l === 'n') es = grade <= 8 ? -SHAFT_EI.n![i]! + delta : size <= 3 ? -SHAFT_EI.n![i]! : 0;
  else if (l === 'p' || l === 'r' || l === 's') {
    const ei = l === 'p' ? SHAFT_EI.p![i]! : subranged(l, size);
    es = grade <= 7 ? -ei + delta : -ei;
  } else throw new Error(`Hole letter "${letter}" is not covered (C D E F G H JS K M N P R S).`);
  return [es, es - it];
}

/** Parse "8H7", "H7", "Ø8 g6", "js6". Upper case is a hole, lower case a shaft. */
export function parseIsoClass(text: string): { size?: number; letter: string; grade: number; kind: 'hole' | 'shaft' } | undefined {
  const m = /^\s*(?:[Øø⌀]\s*)?(\d+(?:\.\d+)?)?\s*(JS|js|[A-Za-z])\s*(\d{1,2})\s*$/.exec(text);
  if (!m) return undefined;
  const letter = m[2]!;
  const kind = letter === letter.toUpperCase() ? 'hole' : 'shaft';
  return { size: m[1] ? Number(m[1]) : undefined, letter, grade: Number(m[3]), kind };
}

/** Limits of an ISO 286 class at a size, e.g. isoLimits("H7", 8) → +0.015 / 0. */
export function isoLimits(cls: string, size?: number): Limits {
  const p = parseIsoClass(cls);
  if (!p) throw new Error(`"${cls}" is not an ISO 286 class like H7, g6 or 8H7.`);
  const s = p.size ?? size;
  if (s === undefined) throw new Error(`"${cls}" needs a size: write it as e.g. 8${cls} or give the nominal.`);
  const [u, l] = p.kind === 'hole' ? holeDeviations(p.letter, p.grade, s) : shaftDeviations(p.letter.toLowerCase(), p.grade, s);
  return { upper: round(u / 1000) + 0, lower: round(l / 1000) + 0, cls: `${p.letter}${p.grade}`, size: s, kind: p.kind, it: itGrade(p.grade, s) };
}

export interface FitResult {
  hole: Limits;
  shaft: Limits;
  /** Clearance (positive) or interference (negative), mm. */
  maxClearance: number;
  minClearance: number;
  type: 'clearance' | 'transition' | 'interference';
}

/** Hole and shaft on one nominal: the clearance range and the kind of fit. */
export function isoFit(hole: string, shaft: string, nominal?: number): FitResult {
  const h = isoLimits(hole, nominal);
  const s = isoLimits(shaft, nominal ?? h.size);
  if (h.kind !== 'hole') throw new Error(`"${hole}" is a shaft class (lower case); holes are upper case, e.g. H7.`);
  if (s.kind !== 'shaft') throw new Error(`"${shaft}" is a hole class (upper case); shafts are lower case, e.g. g6.`);
  const maxClearance = round(h.upper - s.lower);
  const minClearance = round(h.lower - s.upper);
  const type = minClearance >= 0 ? 'clearance' : maxClearance <= 0 ? 'interference' : 'transition';
  return { hole: h, shaft: s, maxClearance, minClearance, type };
}

// ------------------------------------------------------------------------------ ISO 2768-1

const ISO2768: { upTo: number; f?: number; m?: number; c?: number; v?: number }[] = [
  { upTo: 3, f: 0.05, m: 0.1, c: 0.2 },
  { upTo: 6, f: 0.05, m: 0.1, c: 0.3, v: 0.5 },
  { upTo: 30, f: 0.1, m: 0.2, c: 0.5, v: 1 },
  { upTo: 120, f: 0.15, m: 0.3, c: 0.8, v: 1.5 },
  { upTo: 400, f: 0.2, m: 0.5, c: 1.2, v: 2.5 },
  { upTo: 1000, f: 0.3, m: 0.8, c: 2, v: 4 },
  { upTo: 2000, f: 0.5, m: 1.2, c: 3, v: 6 },
  { upTo: 4000, m: 2, c: 4, v: 8 },
];

/** ISO 2768-1 general tolerance (±mm) for a linear size in class f, m, c or v. */
export function iso2768(cls: string, size: number): number {
  const c = cls.toLowerCase() as 'f' | 'm' | 'c' | 'v';
  if (!['f', 'm', 'c', 'v'].includes(c)) throw new Error(`ISO 2768-1 classes are f, m, c, v, not "${cls}".`);
  if (!(Math.abs(size) >= 0.5)) throw new Error('ISO 2768-1 does not cover sizes under 0.5 mm: give the tolerance explicitly.');
  const row = ISO2768.find((r) => Math.abs(size) <= r.upTo);
  if (!row) throw new Error('ISO 2768-1 linear tolerances stop at 4000 mm.');
  const v = row[c];
  if (v === undefined) throw new Error(`ISO 2768-1 class ${c} has no value for ${size} mm.`);
  return v;
}

// ------------------------------------------------------------------------------ stack-up

export type ToleranceSpec = number | string | { plus: number; minus: number } | { upper: number; lower: number };

export interface ContributorInput {
  name: string;
  /** Basic size, mm. May come from an ISO class like "8H7". */
  nominal?: number;
  /** +1 if a larger value opens the gap, -1 if it closes it. */
  direction: number;
  tolerance: ToleranceSpec;
  distribution?: 'normal' | 'uniform';
}

export interface Contributor {
  name: string;
  nominal: number;
  direction: 1 | -1;
  upper: number;
  lower: number;
  /** How the tolerance was given, for the report. */
  source: string;
  distribution: 'normal' | 'uniform';
  /** Standard deviation assumed for it (±tol = ±3σ for normal, the uniform σ otherwise). */
  sigma: number;
}

/** Turn a tolerance as written into signed deviations. */
export function resolveContributor(c: ContributorInput, distribution: 'normal' | 'uniform' = 'normal'): Contributor {
  const dir = c.direction >= 0 ? 1 : -1;
  if (c.direction !== 1 && c.direction !== -1) throw new Error(`${c.name}: direction must be +1 or -1.`);
  let nominal = c.nominal;
  let upper: number, lower: number, source: string;
  const t = c.tolerance;
  if (typeof t === 'number') {
    upper = Math.abs(t);
    lower = -Math.abs(t);
    source = `±${Math.abs(t)}`;
  } else if (typeof t === 'string') {
    const s = t.trim();
    let m: RegExpExecArray | null;
    if ((m = /^±?\s*(\d*\.?\d+)$/.exec(s))) {
      upper = Number(m[1]);
      lower = -upper;
      source = `±${upper}`;
    } else if ((m = /^([+-]?\d*\.?\d+)\s*\/\s*([+-]?\d*\.?\d+)$/.exec(s))) {
      upper = Math.max(Number(m[1]), Number(m[2]));
      lower = Math.min(Number(m[1]), Number(m[2]));
      source = `${fmtSigned(upper)}/${fmtSigned(lower)}`;
    } else if ((m = /^(?:ISO\s*2768(?:-1)?\s*[- ]?\s*)?([fmcvFMCV])$/.exec(s)) && !(nominal === undefined)) {
      upper = iso2768(m[1]!, nominal);
      lower = -upper;
      source = `ISO 2768-${m[1]!.toLowerCase()} ±${upper}`;
    } else if (parseIsoClass(s)) {
      const lim = isoLimits(s, nominal);
      nominal ??= lim.size;
      upper = lim.upper;
      lower = lim.lower;
      source = `${lim.size}${lim.cls} ${fmtSigned(upper)}/${fmtSigned(lower)}`;
    } else if (/^(?:ISO\s*2768(?:-1)?\s*[- ]?\s*)?[fmcv]$/i.test(s)) {
      throw new Error(`${c.name}: ISO 2768 class "${s}" needs a nominal size.`);
    } else throw new Error(`${c.name}: cannot read the tolerance "${s}". Use ±0.1, "+0.1/-0.05", an ISO 286 class like "8H7" or "g6", or an ISO 2768 class f, m, c, v.`);
  } else if ('upper' in t) {
    upper = Number(t.upper);
    lower = Number(t.lower);
    source = `${fmtSigned(upper)}/${fmtSigned(lower)}`;
  } else {
    upper = Number(t.plus);
    lower = -Math.abs(Number(t.minus));
    source = `${fmtSigned(upper)}/${fmtSigned(lower)}`;
  }
  if (nominal === undefined || !Number.isFinite(nominal)) throw new Error(`${c.name}: give its nominal size.`);
  if (!Number.isFinite(upper) || !Number.isFinite(lower) || upper < lower) throw new Error(`${c.name}: the upper deviation must not be below the lower one.`);
  const dist = c.distribution ?? distribution;
  const half = (upper - lower) / 2;
  const sigma = dist === 'uniform' ? half / Math.sqrt(3) : half / 3;
  return { name: c.name, nominal, direction: dir, upper, lower, source, distribution: dist, sigma };
}

function fmtSigned(v: number): string {
  return `${v >= 0 ? '+' : '−'}${Math.abs(round(v))}`;
}

export interface Requirement {
  min?: number;
  max?: number;
}

export interface StackResult {
  contributors: Contributor[];
  nominal: number;
  /** Gap with every contributor at the middle of its zone. */
  mean: number;
  worst: { min: number; max: number };
  /** RSS: mean ± sqrt(Σ half²) (±tol taken as ±3σ). */
  rss: { min: number; max: number; half: number };
  /** Statistical σ of the gap from the contributors' distributions. */
  sigma: number;
  /** Normal-theory prediction from mean and σ. */
  predicted: { outOfSpec: number; cpk?: number };
  monteCarlo: { samples: number; seed: number; mean: number; sigma: number; min: number; max: number; outOfSpec: number; below: number; above: number; cpk?: number };
  /** Share of the gap's variance from each contributor (sums to 1), and of the worst-case width. */
  varianceShare: number[];
  worstShare: number[];
  verdict: 'pass' | 'pass-statistical' | 'fail';
  /** Index of the contributor to tighten first. */
  tighten: number;
  /** Tolerance (±, mm) the top contributor would need for Cpk 1.33 with the others unchanged; undefined if not reachable that way. */
  tightenTo?: number;
}

/** Standard normal CDF. */
export function phi(x: number): number {
  // Abramowitz-Stegun 7.1.26 on erf, |error| < 1.5e-7.
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

function cpkOf(mean: number, sigma: number, req: Requirement): number | undefined {
  const sides: number[] = [];
  if (req.max !== undefined) sides.push(req.max - mean);
  if (req.min !== undefined) sides.push(mean - req.min);
  if (!sides.length) return undefined;
  if (sigma <= 0) return Infinity;
  return Math.min(...sides) / (3 * sigma);
}

export function stackup(inputs: ContributorInput[], req: Requirement, opts: { distribution?: 'normal' | 'uniform'; samples?: number; seed?: number; targetCpk?: number } = {}): StackResult {
  if (!inputs.length) throw new Error('A stack-up needs at least one contributor.');
  if (req.min === undefined && req.max === undefined) throw new Error('Give the requirement: a minimum and/or maximum gap.');
  const cs = inputs.map((c) => resolveContributor(c, opts.distribution));
  const nominal = cs.reduce((s, c) => s + c.direction * c.nominal, 0);
  const mean = cs.reduce((s, c) => s + c.direction * (c.nominal + (c.upper + c.lower) / 2), 0);
  const halves = cs.map((c) => (c.upper - c.lower) / 2);
  const sumHalf = halves.reduce((s, h) => s + h, 0);
  const rssHalf = Math.sqrt(halves.reduce((s, h) => s + h * h, 0));
  const variance = cs.reduce((s, c) => s + c.sigma * c.sigma, 0);
  const sigma = Math.sqrt(variance);
  const below = req.min !== undefined ? (sigma > 0 ? phi((req.min - mean) / sigma) : mean < req.min ? 1 : 0) : 0;
  const above = req.max !== undefined ? (sigma > 0 ? 1 - phi((req.max - mean) / sigma) : mean > req.max ? 1 : 0) : 0;

  // Monte Carlo.
  const n = Math.max(1000, Math.floor(opts.samples ?? 100_000));
  const seed = opts.seed ?? 1;
  const rand = rng(seed);
  const gaps = new Float64Array(n);
  let spare: number | undefined;
  const gauss = () => {
    if (spare !== undefined) {
      const s = spare;
      spare = undefined;
      return s;
    }
    let u = rand();
    while (u <= 0) u = rand();
    const v = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  for (const c of cs) {
    const mid = c.nominal + (c.upper + c.lower) / 2;
    const half = (c.upper - c.lower) / 2;
    const d = c.direction;
    if (c.distribution === 'uniform') for (let i = 0; i < n; i++) gaps[i]! += d * (mid + (2 * rand() - 1) * half);
    else for (let i = 0; i < n; i++) gaps[i]! += d * (mid + gauss() * c.sigma);
  }
  let sum = 0, sum2 = 0, lo = Infinity, hi = -Infinity, nb = 0, na = 0;
  for (let i = 0; i < n; i++) {
    const g = gaps[i]!;
    sum += g;
    if (g < lo) lo = g;
    if (g > hi) hi = g;
    if (req.min !== undefined && g < req.min) nb++;
    if (req.max !== undefined && g > req.max) na++;
  }
  const mcMean = sum / n;
  for (let i = 0; i < n; i++) sum2 += (gaps[i]! - mcMean) ** 2;
  const mcSigma = Math.sqrt(sum2 / (n - 1));

  const worst = { min: mean - sumHalf, max: mean + sumHalf };
  const within = (a: number, b: number) => (req.min === undefined || a >= req.min - 1e-12) && (req.max === undefined || b <= req.max + 1e-12);
  const verdict = within(worst.min, worst.max) ? 'pass' : within(mean - rssHalf, mean + rssHalf) ? 'pass-statistical' : 'fail';
  const varianceShare = cs.map((c) => (variance > 0 ? (c.sigma * c.sigma) / variance : 1 / cs.length));
  const worstShare = halves.map((h) => (sumHalf > 0 ? h / sumHalf : 1 / cs.length));
  let tighten = 0;
  for (let i = 1; i < cs.length; i++) if (varianceShare[i]! > varianceShare[tighten]!) tighten = i;

  // What the top contributor's tolerance would need to be for the target Cpk, others unchanged.
  const target = opts.targetCpk ?? 1.33;
  let tightenTo: number | undefined;
  const room = Math.min(req.max !== undefined ? req.max - mean : Infinity, req.min !== undefined ? mean - req.min : Infinity);
  if (room > 0) {
    const need = room / (3 * target);
    const top = cs[tighten]!;
    const rest = variance - top.sigma * top.sigma;
    if (need * need > rest) {
      const s = Math.sqrt(need * need - rest);
      tightenTo = top.distribution === 'uniform' ? s * Math.sqrt(3) : s * 3;
    }
  }

  return {
    contributors: cs,
    nominal,
    mean,
    worst,
    rss: { min: mean - rssHalf, max: mean + rssHalf, half: rssHalf },
    sigma,
    predicted: { outOfSpec: below + above, cpk: cpkOf(mean, sigma, req) },
    monteCarlo: { samples: n, seed, mean: mcMean, sigma: mcSigma, min: lo, max: hi, outOfSpec: (nb + na) / n, below: nb / n, above: na / n, cpk: cpkOf(mcMean, mcSigma, req) },
    varianceShare,
    worstShare,
    verdict,
    tighten,
    tightenTo,
  };
}
