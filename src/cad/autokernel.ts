/**
 * Kernel auto mode: pick the CAD kernel for a task from what the task needs, the way a CAD engineer
 * would pick a tool. Deterministic (no model call), so the choice and its reasons are the same every
 * time, and explainable in one line.
 *
 * What each kernel is good at (as shipped here):
 * - build123d: exact B-rep (OpenCascade), STEP, fillets, shells, lofts and sweeps, assemblies. The
 *   all-rounder, and the best at organic lofts (airfoils, fuselages, handles).
 * - CadQuery: the same OpenCascade core with a fluent API; STEP, SVG. Close second.
 * - FreeCAD: OpenCascade plus workbenches: sheet metal (bends, unfolding), IGES, mature STEP.
 * - smlibpy: SMLib NURBS kernel with STEP; strong freeform surfaces.
 * - smlibquery: SMLib with a CadQuery-like API; USD output for Omniverse and renderers, no STEP.
 * - OpenSCAD: CSG on meshes. Fast and dependable for prismatic printed parts; no STEP, no true
 *   fillets, weak at lofts.
 */
import type { Kernel } from './kernel.ts';

export interface Need {
  id: string;
  /** Why it matters, as said to the user. */
  label: string;
}

export interface KernelChoice {
  kernel: Kernel;
  needs: Need[];
  /** One line per reason, e.g. "STEP for the machine shop: OpenSCAD cannot write it". */
  reasons: string[];
  /** Every installed kernel with its score, best first. */
  ranking: { name: string; score: number; excluded?: string }[];
}

interface Rule {
  id: string;
  label: string;
  test: { test(text: string): boolean };
  /** Score per kernel name (others 0). */
  score: Record<string, number>;
  /** A kernel without this format cannot do the task at all. */
  requiresFormat?: string;
  /** Mesh-only kernels cannot do it properly. */
  requiresBrep?: boolean;
}

const MACHINING = /\bcnc\b|machin(?:e|ed|ing)|\bmill(?:ed|ing)?\b|\blathe\b|turned part|machine shop|solidworks|fusion ?360|onshape|inventor|\bcatia\b|\bnx\b|\bb-?rep\b|send (?:it )?to (?:a|the) (?:shop|supplier|vendor)|xometry|protolabs/i;

const NAMED = /\b(?:in|with|using|use)\s+(build123d|cadquery|freecad|openscad|smlibquery|smlibpy)\b/i;

const RULES: Rule[] = [
  {
    id: 'named',
    label: 'named by the user',
    test: NAMED,
    score: {},
  },
  {
    id: 'step',
    label: 'STEP output (machining, other CAD tools)',
    test: {
      // "STEP" in capitals, or step next to a word that makes it the format; not "the first step".
      test: (t: string) =>
        /\bSTEP\b|\.stp\b|\.step\b/.test(t) ||
        /\bstep (?:files?|exports?|format|models?|output)\b|\b(?:as|to|export|and|plus|or) step(?: file)?\b(?! by)(?!\s+(?:one|two|three|\d))/i.test(t) ||
        MACHINING.test(t),
    },
    score: { build123d: 3, cadquery: 3, freecad: 3, smlibpy: 2 },
    requiresFormat: 'step',
  },
  {
    id: 'iges',
    label: 'IGES output',
    test: /\biges\b|\.igs\b/i,
    score: { freecad: 4 },
    requiresFormat: 'iges',
  },
  {
    id: 'sheet',
    label: 'sheet metal (bends, flat pattern)',
    test: /sheet[- ]?metal|bend radius|k[- ]factor|flat pattern|unfold|press brake|\bbent\b.*\b(?:steel|alumin)|laser[- ]cut (?:and|then) bent/i,
    score: { freecad: 5, build123d: 2, cadquery: 1, openscad: -2 },
    requiresBrep: true,
  },
  {
    id: 'organic',
    label: 'lofted or swept shapes (airfoils, hulls, handles)',
    test: /\bloft|\bsweep|airfoil|naca\b|fuselage|wing\b|hull\b|nose ?cone|car body|bodywork|ergonomic|organic|handle\b|grip\b|vase|bottle|spline|spiral|helix|helical|duct|nozzle|propeller|impeller|turbine blade|blade\b/i,
    score: { build123d: 4, cadquery: 2, smlibpy: 2, freecad: 1, openscad: -3 },
  },
  {
    id: 'freeform',
    label: 'freeform NURBS surfaces',
    test: /nurbs|freeform|free-form|class[- ]a|g2 continu|curvature continu|surface model/i,
    score: { smlibpy: 4, smlibquery: 3, build123d: 1, openscad: -4 },
    requiresBrep: true,
  },
  {
    id: 'features',
    label: 'fillets, chamfers, shells or drafts',
    test: /fillet|chamfer|round(?:ed)? (?:edges?|corners?)|\bshell(?:ed)?\b|hollow(?:ed)?\b|wall thickness|\bdraft angle|injection[- ]mo(?:u)?ld/i,
    score: { build123d: 2, cadquery: 2, freecad: 1, smlibpy: 1, openscad: -2 },
  },
  {
    id: 'threads',
    label: 'modelled threads',
    test: /modell?ed threads?|threaded (?:rod|hole|cap|lid|bottle)|screw thread|bottle cap|\bthread pitch\b/i,
    score: { build123d: 2, cadquery: 1, openscad: -1 },
  },
  {
    id: 'usd',
    label: 'USD output (Omniverse, renderers)',
    test: /\busd[az]?\b|omniverse|isaac sim/i,
    score: { smlibquery: 5 },
    requiresFormat: 'usda',
  },
  {
    id: 'drawing',
    label: '2D drawings from exact edges',
    test: /technical drawing|engineering drawing|\bdrawings?\b for|dimensioned drawing|\bdxf\b|\bpdf drawing/i,
    score: { build123d: 1, cadquery: 1, freecad: 1, openscad: -1 },
  },
  {
    id: 'print-simple',
    label: 'a simple printed part',
    test: /\b(?:3d[- ]?print|print(?:ed|able)?|stl|3mf|fdm|resin)\b/i,
    score: { openscad: 1 },
  },
  {
    id: 'scad',
    label: 'an OpenSCAD file',
    test: /openscad|\.scad\b|thingiverse customi[sz]er/i,
    score: { openscad: 8 },
  },
];

/** General preference when nothing in the task decides: the all-rounders first. */
const BASE: Record<string, number> = { build123d: 3, cadquery: 2.5, freecad: 2, smlibpy: 1.5, openscad: 1.5, smlibquery: 1 };

/** What a task needs, from its words. */
export function taskNeeds(task: string): Need[] {
  return RULES.filter((r) => r.test.test(task)).map((r) => ({ id: r.id, label: r.label }));
}

/**
 * The best installed kernel for a task. Hard needs (a format, exact solids) rule kernels out; the rest
 * is a score. The user naming a kernel wins when it is installed.
 */
export function chooseKernel(task: string, installed: Kernel[]): KernelChoice | undefined {
  if (!installed.length) return undefined;
  const hits = RULES.filter((r) => r.test.test(task));
  const needs = hits.map((r) => ({ id: r.id, label: r.label }));
  const named = NAMED.exec(task)?.[1]?.toLowerCase();
  const ranking = installed.map((k) => {
    let score = BASE[k.name] ?? 1;
    let excluded: string | undefined;
    for (const r of hits) {
      score += r.score[k.name] ?? 0;
      if (r.requiresFormat && !k.caps.formats.includes(r.requiresFormat)) excluded ??= `cannot write ${r.requiresFormat.toUpperCase()}`;
      if (r.requiresBrep && !k.caps.brep) excluded ??= 'meshes only';
    }
    if (named === k.name) score += 100;
    return { name: k.name, score, excluded };
  });
  // A kernel that cannot do the task loses to any that can; if none can, the best of them still wins.
  ranking.sort((a, b) => Number(Boolean(a.excluded)) - Number(Boolean(b.excluded)) || b.score - a.score);
  const kernel = installed.find((k) => k.name === ranking[0]!.name)!;
  const reasons: string[] = [];
  if (named === kernel.name) reasons.push(`you asked for ${kernel.label}`);
  for (const r of hits) {
    if (r.id === 'named') continue;
    if ((r.score[kernel.name] ?? 0) > 0 || r.requiresFormat || r.requiresBrep) reasons.push(r.label);
  }
  for (const x of ranking.slice(1)) {
    if (x.excluded) reasons.push(`not ${installed.find((k) => k.name === x.name)!.label}: ${x.excluded}`);
  }
  if (ranking[0]!.excluded) reasons.push(`no installed kernel can do everything asked: ${kernel.label} ${ranking[0]!.excluded}`);
  if (!reasons.length) reasons.push('the best general-purpose kernel installed');
  return { kernel, needs, reasons, ranking };
}

/** The note added to the user's message when auto mode picks a kernel other than the session's default. */
export function kernelNote(choice: KernelChoice, current: Kernel | undefined, guideSent: boolean): string {
  const why = choice.reasons.join('; ');
  if (current && choice.kernel.name === current.name) return `Kernel (auto): ${choice.kernel.label}, ${why}.`;
  const lines = [
    `Kernel (auto): use ${choice.kernel.label} for this task (${choice.kernel.language}, ${choice.kernel.extension} files), not ${current?.label ?? 'the default'}: ${why}. Write the script for ${choice.kernel.label}; CadRun picks the kernel from its imports.`,
  ];
  if (!guideSent) lines.push('', choice.kernel.guide);
  return lines.join('\n');
}
