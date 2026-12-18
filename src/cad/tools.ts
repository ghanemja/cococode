/**
 * The CAD tools: build a script with a kernel, look at the result, measure it, check it against a
 * spec, export it. They share one CadState per session, which holds the kernel registry and the
 * most recent build.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Settings } from '../config/settings.ts';
import { resolvePath, shortPath } from '../tools/fsutil.ts';
import { errorResult, type Tool, type ToolContext, type ToolResult } from '../tools/types.ts';
import { KERNEL_ORDER, detectKernels, kernelRegistry, type BodyReport, type BuildReport, type Kernel } from './kernel.ts';
import { meshFromStl, meshProperties, mergeMeshes, overhangs, section, wallThickness, type Mesh } from './mesh.ts';
import { renderPreview, type ViewName } from './render.ts';
import { formatChecks, parseSpec, runChecks } from './spec.ts';
import { threeMf } from './threemf.ts';
import { meshAnalyzeTool } from './scantool.ts';
import { partLookupTool } from './parts.ts';
import { cadAssemblyTool } from './assemblytool.ts';
import { cadStackupTool } from './stackuptool.ts';
import { cadSimulateTool } from './simtool.ts';
import { cadDrawingTool } from './drawingtool.ts';
import type { Overlay } from './overlay.ts';
import { Board } from './board.ts';
import { cadBoardTool, withEvidence } from './boardtool.ts';

const fmt = (n: number | undefined, digits = 2): string =>
  n === undefined || !Number.isFinite(n) ? '?' : Number.isInteger(n) ? String(n) : n.toFixed(digits).replace(/\.?0+$/, '');

export interface LastBuild {
  script: string;
  kernel: Kernel;
  report: BuildReport;
  meshes: Mesh[];
  outDir: string;
  formats: string[];
  params?: Record<string, unknown>;
  /** sha256 of the script as it was when this build was approved and run. */
  hash?: string;
  /** Who made this build: the agent (CadRun) or the user in the live viewer. */
  by?: 'agent' | 'viewer';
}

/** build.json next to a build's files: what was built, by which kernel, so other programs (opencad bench) can find it. */
export interface BuildRecord {
  script: string;
  kernel: string;
  caps: { brep: boolean; formats: string[] };
  bodies: BodyReport[];
  params?: Record<string, unknown>;
  by?: 'agent' | 'viewer';
  at: string;
}

function writeBuildRecord(last: LastBuild): void {
  const record: BuildRecord = { script: last.script, kernel: last.kernel.name, caps: last.kernel.caps, bodies: last.report.bodies, params: last.params, by: last.by, at: new Date().toISOString() };
  try {
    fs.writeFileSync(path.join(last.outDir, 'build.json'), `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    // the output folder is gone; nothing to record
  }
}

export function hashFile(file: string): string | undefined {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

export class CadState {
  last?: LastBuild;
  /** The spec the last CadCheck used, so the live viewer can re-run the checks. */
  spec?: string;
  private readonly listeners = new Set<(last: LastBuild) => void>();
  /** A field painted on the last build in the live viewer (stress, deviation, interference). */
  overlay?: Overlay;
  private readonly overlayListeners = new Set<(overlay: Overlay | undefined) => void>();

  /** Show a field on the current build in the live viewer. Cleared when the part is rebuilt. */
  setOverlay(overlay: Overlay | undefined): void {
    this.overlay = overlay;
    for (const fn of this.overlayListeners) {
      try {
        fn(overlay);
      } catch {
        // a listener must not break a tool
      }
    }
  }

  onOverlay(fn: (overlay: Overlay | undefined) => void): () => void {
    this.overlayListeners.add(fn);
    return () => this.overlayListeners.delete(fn);
  }

  /** Called after every successful build. Returns a function that removes the listener. */
  onBuild(fn: (last: LastBuild) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setLast(last: LastBuild): void {
    this.last = last;
    if (this.overlay && this.overlay.forBuild !== last.meshes) this.setOverlay(undefined);
    writeBuildRecord(last);
    for (const fn of this.listeners) {
      try {
        fn(last);
      } catch {
        // a listener must not break a build
      }
    }
  }

  /** The last build's script has not changed since it was approved and built. */
  unchanged(): boolean {
    return Boolean(this.last?.hash && hashFile(this.last.script) === this.last.hash);
  }

  /**
   * Build the last script again with other parameter values (the live viewer's sliders). Only the
   * exact script content that an approved build ran is rebuilt: if the file changed since, this refuses,
   * so the viewer cannot run code nobody approved.
   */
  async rebuild(values: Record<string, number>, timeoutMs = 120_000): Promise<LastBuild | { error: string }> {
    const last = this.last;
    if (!last) return { error: 'Nothing has been built yet.' };
    if (!this.unchanged()) return { error: 'The script changed since it was last built. Ask the agent to build it again (CadRun), then the sliders work again.' };
    const params = { ...(last.params ?? {}), ...values };
    const report = await last.kernel.build({ script: last.script, outDir: last.outDir, formats: last.formats, params, timeoutMs });
    if (!report.ok) return { error: report.error ? `${report.error.type}: ${report.error.message}` : 'The build failed.' };
    let meshes: Mesh[] = [];
    try {
      meshes = loadMeshes(report.bodies);
      addMeshFormats(report, meshes, last.formats);
    } catch (err) {
      return { error: `Could not read the STL output: ${(err as Error).message}` };
    }
    const next: LastBuild = { ...last, report, meshes, params, by: 'viewer' };
    this.setLast(next);
    return next;
  }
  private available?: Promise<string[]>;
  private readonly settings: () => Settings;
  /** The design board: the plan, its decisions and the evidence for them. Opened on first use. */
  board?: Board;
  /** How many browsers have the live view open (set by the viewer), so CadBoard knows whether to wait for approval. */
  boardWatchers = 0;
  private readonly boardListeners = new Set<(board: Board) => void>();

  /** The board of a project, opened under its CAD output folder. */
  boardFor(projectRoot: string): Board {
    if (!this.board) {
      const root = this.settings().cad?.outputDir ?? path.join('.coco', 'cad');
      this.board = Board.open(path.resolve(projectRoot, root));
      for (const fn of this.boardListeners) fn(this.board);
    }
    return this.board;
  }

  /** Called once the board is opened (the viewer subscribes to its changes). */
  onBoard(fn: (board: Board) => void): () => void {
    this.boardListeners.add(fn);
    if (this.board) fn(this.board);
    return () => this.boardListeners.delete(fn);
  }

  constructor(settings: () => Settings) {
    this.settings = settings;
  }

  private cached?: { key: string; registry: Map<string, Kernel> };

  /** The kernels, kept between calls so a kernel's background process is reused; rebuilt when the CAD settings change. */
  registry(): Map<string, Kernel> {
    const settings = this.settings();
    const key = JSON.stringify(settings.cad ?? {});
    if (this.cached?.key !== key) {
      if (this.cached) for (const k of this.cached.registry.values()) k.dispose?.();
      this.cached = { key, registry: kernelRegistry(settings) };
    }
    return this.cached.registry;
  }

  /** Stop every kernel's background process. */
  dispose(): void {
    if (this.cached) for (const k of this.cached.registry.values()) k.dispose?.();
    this.cached = undefined;
  }

  /** Names of the kernels that are installed, best first. Checked once per session. */
  installed(): Promise<string[]> {
    this.available ??= detectKernels(this.settings()).then((list) => list.filter((k) => k.status.available).map((k) => k.kernel.name));
    return this.available;
  }

  /**
   * The kernel for a script: the one asked for, else the one the script itself uses (its extension or
   * its imports), else the one in settings, else the best installed one.
   */
  async pick(script: string, requested?: string): Promise<Kernel> {
    const registry = this.registry();
    // The script's own imports win over the default kernel: a CadQuery script only builds with CadQuery.
    const fixed = this.settings().cad?.kernel;
    const name = requested ?? kernelFromScript(script, registry) ?? (fixed && fixed !== 'auto' ? fixed : undefined) ?? (await this.installed())[0];
    if (!name) {
      throw new Error(`No CAD kernel is installed. Install one, for example: pip install build123d  (or install OpenSCAD). Then check with /kernel.`);
    }
    const kernel = registry.get(name);
    if (!kernel) throw new Error(`Unknown kernel "${name}". Known kernels: ${[...registry.keys()].join(', ')}.`);
    return kernel;
  }

  outDir(ctx: ToolContext, script: string): string {
    const base = path.basename(script, path.extname(script)).replace(/[^\w.-]/g, '_') || 'model';
    const root = this.settings().cad?.outputDir ?? path.join('.coco', 'cad');
    return path.resolve(ctx.session.projectRoot, root, base);
  }
}

/** Guess the kernel from a script: its extension, then the CAD library it imports. */
export function kernelFromScript(script: string, registry: Map<string, Kernel>): string | undefined {
  const ext = path.extname(script).toLowerCase();
  const byExt = [...registry.values()].filter((k) => k.extension === ext);
  if (byExt.length === 1) return byExt[0]!.name;
  let text = '';
  try {
    text = fs.readFileSync(script, 'utf8').slice(0, 20_000);
  } catch {
    return undefined;
  }
  for (const name of [...KERNEL_ORDER, ...registry.keys()]) {
    if (!registry.has(name) || registry.get(name)!.extension !== ext) continue;
    if (new RegExp(`^\\s*(?:import|from)\\s+${name}\\b`, 'mi').test(text)) return name;
  }
  return undefined;
}

function loadMeshes(bodies: BodyReport[]): Mesh[] {
  return bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl)).map((b) => meshFromStl(fs.readFileSync(b.files.stl!)));
}

/**
 * Formats made from the mesh when the kernel cannot write them: 3MF, for slicers. Writes
 * `<body>.3mf` next to the body's STL and drops the kernel's "cannot export 3mf" warning.
 */
export function addMeshFormats(report: BuildReport, meshes: Mesh[], formats: string[]): void {
  if (!formats.includes('3mf')) return;
  const withStl = report.bodies.filter((b) => b.files.stl && fs.existsSync(b.files.stl));
  let made = false;
  withStl.forEach((b, i) => {
    if (b.files['3mf'] || !meshes[i]) return;
    const file = b.files.stl!.replace(/\.stl$/i, '') + '.3mf';
    fs.writeFileSync(file, threeMf([{ name: b.name, mesh: meshes[i]! }]));
    b.files['3mf'] = file;
    made = true;
  });
  if (made) report.warnings = report.warnings.filter((w) => !/cannot export 3mf/i.test(w));
}

function bodyLine(b: BodyReport, mesh: Mesh | undefined): string {
  const parts: string[] = [];
  if (b.bbox) {
    const [lo, hi] = b.bbox;
    parts.push(`size ${fmt(hi[0] - lo[0])} x ${fmt(hi[1] - lo[1])} x ${fmt(hi[2] - lo[2])} mm`);
    parts.push(`from (${lo.map((c) => fmt(c)).join(', ')}) to (${hi.map((c) => fmt(c)).join(', ')})`);
  }
  if (b.volume !== undefined) parts.push(`volume ${fmt(b.volume, 1)} mm³`);
  if (b.area !== undefined) parts.push(`surface ${fmt(b.area, 1)} mm²`);
  if (b.faces !== undefined) parts.push(`${b.faces} faces`);
  if (b.solids !== undefined && b.solids !== 1) parts.push(`${b.solids} solids`);
  if (b.valid === false) parts.push('INVALID solid');
  if (mesh) {
    const p = meshProperties(mesh);
    if (!p.watertight) parts.push(`mesh not closed (${p.openEdges} open edges)`);
    if (p.shells > 1 && (b.solids ?? 1) === 1) parts.push(`${p.shells} separate pieces`);
  }
  return `- ${b.name}: ${parts.join(', ')}`;
}

function formatBuild(build: LastBuild, ctx: ToolContext): string {
  const { report, kernel } = build;
  const lines = [`Built ${shortPath(ctx, build.script)} with ${kernel.label}${report.version ? ` ${report.version}` : ''} in ${report.elapsedMs < 1000 ? `${Math.max(1, Math.round(report.elapsedMs))} ms` : `${fmt(report.elapsedMs / 1000, 1)}s`}.`];
  lines.push(`${report.bodies.length} bod${report.bodies.length === 1 ? 'y' : 'ies'}:`);
  report.bodies.forEach((b, i) => lines.push(bodyLine(b, build.meshes[i])));
  const files = report.bodies.flatMap((b) => Object.values(b.files)).map((f) => shortPath(ctx, f));
  if (files.length) lines.push(`Files: ${files.join(', ')}`);
  for (const w of report.warnings) lines.push(`Warning: ${w}`);
  if (report.output.trim()) lines.push(`Script output:\n${report.output.trim()}`);
  lines.push('Next: look at it with CadRender, measure with CadInspect, or check it with CadCheck.');
  return lines.join('\n');
}

function formatError(report: BuildReport, script: string, kernel: Kernel, ctx: ToolContext): string {
  const e = report.error;
  const lines = [`${kernel.label} could not build ${shortPath(ctx, script)}.`];
  if (e) {
    lines.push(`${e.type}: ${e.message}`);
    if (e.line) {
      try {
        const src = fs.readFileSync(script, 'utf8').split('\n');
        const from = Math.max(0, e.line - 3);
        lines.push(`At line ${e.line}:`);
        src.slice(from, e.line + 2).forEach((l, i) => lines.push(`${from + i + 1 === e.line ? '>' : ' '} ${String(from + i + 1).padStart(4)}  ${l}`));
      } catch {
        // the line number alone is still useful
      }
    }
    if (e.traceback && !e.line) lines.push(e.traceback.trim());
  }
  if (report.output.trim()) lines.push(`Script output:\n${report.output.trim()}`);
  if (e?.type === 'KernelNotInstalled') lines.push('Set the interpreter that has it with cad.python (or cad.kernels.<name>.python) in settings.');
  return lines.join('\n');
}

// --------------------------------------------------------------------------- CadRun

interface CadRunInput {
  path: string;
  kernel?: string;
  formats?: string[];
  params?: Record<string, unknown>;
}

export function cadRunTool(state: CadState): Tool<CadRunInput> {
  return {
    name: 'CadRun',
    description:
      'Build a CAD script with a CAD kernel and report the bodies it made: size, position, volume, faces, validity, and the files written (STL always; STEP and others on request). ' +
      'Write the script with Write first. The kernel is taken from the script (its extension or imports) unless named.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The CAD script (.py for build123d / CadQuery / smlibpy / smlibquery / FreeCAD, .scad for OpenSCAD).' },
        kernel: { type: 'string', description: 'Kernel to use, e.g. build123d, cadquery, smlibpy, smlibquery, freecad, openscad. Usually not needed.' },
        formats: { type: 'array', items: { type: 'string' }, description: 'Extra formats to write, e.g. ["step"] or ["3mf"]. STL is always written.' },
        params: { type: 'object', description: 'Named values the script can use (for parametric variants).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    isReadOnly: () => false,
    label: (input, ctx) => shortPath(ctx, resolvePath(ctx, input.path)),
    permission: (input, ctx) => {
      const script = resolvePath(ctx, input.path);
      // OpenSCAD cannot run commands or write files, so building with it is always allowed.
      if (path.extname(script).toLowerCase() === '.scad' && (input.kernel ?? 'openscad') === 'openscad') return null;
      return { tool: 'CadRun', kind: 'exec', target: script, description: `Run the CAD script ${shortPath(ctx, script)}` };
    },
    async execute(input, ctx): Promise<ToolResult> {
      const script = resolvePath(ctx, input.path);
      if (!fs.existsSync(script)) return errorResult(`${shortPath(ctx, script)} does not exist. Write the script first.`);
      let kernel: Kernel;
      try {
        kernel = await state.pick(script, input.kernel);
      } catch (err) {
        return errorResult((err as Error).message);
      }
      const formats = [...new Set(['stl', ...(input.formats ?? []).map((f) => f.toLowerCase().replace(/^\./, ''))])];
      const outDir = state.outDir(ctx, script);
      const hash = hashFile(script);
      fs.rmSync(outDir, { recursive: true, force: true });
      ctx.onProgress?.(`Building with ${kernel.label}…`);
      const timeoutMs = (ctx.settings.cad?.timeout ?? 120) * 1000;
      const report = await kernel.build({ script, outDir, formats, params: input.params, signal: ctx.signal, timeoutMs });
      if (!report.ok) return { content: formatError(report, script, kernel, ctx), isError: true, summary: `${kernel.label}: ${report.error?.type ?? 'failed'}` };
      let meshes: Mesh[] = [];
      try {
        meshes = loadMeshes(report.bodies);
        addMeshFormats(report, meshes, formats);
      } catch (err) {
        report.warnings.push(`Could not read the STL output: ${(err as Error).message}`);
      }
      state.setLast({ script, kernel, report, meshes, outDir, formats, params: input.params, hash, by: 'agent' });
      const size = meshes.length ? meshProperties(mergeMeshes(meshes)).size : undefined;
      return {
        content: formatBuild(state.last!, ctx),
        summary: `${report.bodies.length} bod${report.bodies.length === 1 ? 'y' : 'ies'}${size ? `, ${size.map((s) => fmt(s, 1)).join(' x ')} mm` : ''}`,
      };
    },
  };
}

// --------------------------------------------------------------------------- CadRender

interface CadRenderInput {
  views?: ViewName[];
  body?: string;
}

const VIEWS: ViewName[] = ['iso', 'front', 'top', 'right', 'back', 'left', 'bottom', 'iso-back'];

export function cadRenderTool(state: CadState): Tool<CadRenderInput> {
  return {
    name: 'CadRender',
    description:
      'Show the last build as a picture: shaded views (default iso, front, top, right) with outlines and axes. ' +
      'Models that cannot see images get a written description of the shape instead. The PNG is saved next to the build.',
    parameters: {
      type: 'object',
      properties: {
        views: { type: 'array', items: { type: 'string', enum: VIEWS }, description: 'Views to draw, up to 6.' },
        body: { type: 'string', description: 'Only this body (by name).' },
      },
      additionalProperties: false,
    },
    isReadOnly: () => true,
    async execute(input, ctx): Promise<ToolResult> {
      const last = state.last;
      if (!last || last.meshes.length === 0) return errorResult('Nothing to render yet: build a script with CadRun first.');
      const picked = pickBodies(last, input.body);
      if ('error' in picked) return errorResult(picked.error);
      const size = meshProperties(mergeMeshes(picked.meshes)).size;
      const caption = `${picked.names.join(', ')}: ${size.map((s) => fmt(s, 1)).join(' x ')} mm (${last.kernel.label})`;
      const png = renderPreview(picked.meshes, { views: input.views?.slice(0, 6), caption });
      const file = path.join(last.outDir, 'preview.png');
      fs.writeFileSync(file, png);
      const description = describe(picked.meshes, picked.names);
      if (!ctx.session.vision) {
        return { content: `${description}\n\n(The current model cannot see images; the picture is saved at ${shortPath(ctx, file)} for you to open.)`, summary: 'Described the part' };
      }
      return {
        content: `Rendered ${shortPath(ctx, file)}. Check the shape against what was asked for: proportions, holes, features, orientation.\n\n${description}`,
        images: [{ type: 'image', mediaType: 'image/png', data: png.toString('base64') }],
        summary: `Rendered ${(input.views?.length ?? 4)} views`,
      };
    },
  };
}

function pickBodies(last: LastBuild, body?: string): { meshes: Mesh[]; names: string[] } | { error: string } {
  if (!body) return { meshes: last.meshes, names: last.report.bodies.map((b) => b.name) };
  const i = last.report.bodies.findIndex((b) => b.name === body);
  if (i < 0 || !last.meshes[i]) return { error: `No body named "${body}". Bodies: ${last.report.bodies.map((b) => b.name).join(', ')}` };
  return { meshes: [last.meshes[i]!], names: [body] };
}

/**
 * A written description of the shape for models that cannot see the render: size, material,
 * and what the mid-plane cross-sections show (outlines, holes and their diameters).
 */
export function describe(meshes: Mesh[], names: string[]): string {
  const all = mergeMeshes(meshes);
  const p = meshProperties(all);
  const [lo, hi] = p.bbox;
  const lines = [
    `Shape of ${names.join(', ')}:`,
    `- Overall ${p.size.map((s) => fmt(s, 2)).join(' x ')} mm (x, y, z), from (${lo.map((c) => fmt(c)).join(', ')}) to (${hi.map((c) => fmt(c)).join(', ')}).`,
    `- Volume ${fmt(p.volume, 1)} mm³; it fills ${fmt((100 * p.volume) / Math.max(p.size[0] * p.size[1] * p.size[2], 1e-9), 0)}% of its bounding box.`,
    `- ${p.watertight ? 'Closed, watertight surface' : `Open surface: ${p.openEdges} open edges`}; ${p.shells} separate piece${p.shells === 1 ? '' : 's'}.`,
  ];
  for (const axis of ['z', 'x', 'y'] as const) {
    const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    for (const frac of [0.25, 0.5, 0.75]) {
      if (frac !== 0.5 && axis !== 'z') continue;
      const at = lo[k]! + (hi[k]! - lo[k]!) * frac;
      const cut = section(all, axis, at);
      if (!cut.loops.length) continue;
      const outer = cut.loops.filter((l) => l.area > 0);
      const holes = cut.loops.filter((l) => l.area < 0);
      const round = holes.filter((h) => h.circleDiameter);
      const desc = [
        `${outer.length} outline${outer.length === 1 ? '' : 's'} (${outer.map((o) => `${fmt(o.bbox[1][0] - o.bbox[0][0], 1)} x ${fmt(o.bbox[1][1] - o.bbox[0][1], 1)}`).join('; ')})`,
      ];
      if (round.length) desc.push(`${round.length} round hole${round.length === 1 ? '' : 's'}: ${round.map((h) => `⌀${fmt(h.circleDiameter!, 2)} at (${h.centre.map((c) => fmt(c, 1)).join(', ')})`).join('; ')}`);
      if (holes.length > round.length) desc.push(`${holes.length - round.length} other opening${holes.length - round.length === 1 ? '' : 's'}`);
      lines.push(`- Section at ${axis} = ${fmt(at, 2)}: ${desc.join(', ')}; material ${fmt(cut.area, 1)} mm².`);
    }
  }
  return lines.join('\n');
}

// --------------------------------------------------------------------------- CadInspect

interface CadInspectInput {
  what: 'section' | 'thickness' | 'overhangs' | 'describe';
  axis?: 'x' | 'y' | 'z';
  offset?: number;
  angle?: number;
  body?: string;
}

export function cadInspectTool(state: CadState): Tool<CadInspectInput> {
  return {
    name: 'CadInspect',
    description:
      'Measure the last build. what: "section" cuts it with a plane (axis, offset) and lists the outlines and holes with their sizes and centres; ' +
      '"thickness" finds the thinnest wall; "overhangs" finds faces that need support when printed z-up (angle from vertical, default 45); "describe" summarises the shape.',
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['section', 'thickness', 'overhangs', 'describe'] },
        axis: { type: 'string', enum: ['x', 'y', 'z'], description: 'For section: the axis the plane is perpendicular to. Default z.' },
        offset: { type: 'number', description: 'For section: where along the axis, mm. Default: the middle.' },
        angle: { type: 'number', description: 'For overhangs: steepest angle from vertical that prints without support. Default 45.' },
        body: { type: 'string', description: 'Only this body (by name).' },
      },
      required: ['what'],
      additionalProperties: false,
    },
    isReadOnly: () => true,
    async execute(input): Promise<ToolResult> {
      const last = state.last;
      if (!last || last.meshes.length === 0) return errorResult('Nothing to inspect yet: build a script with CadRun first.');
      const picked = pickBodies(last, input.body);
      if ('error' in picked) return errorResult(picked.error);
      const mesh = mergeMeshes(picked.meshes);
      switch (input.what) {
        case 'describe':
          return { content: describe(picked.meshes, picked.names) };
        case 'thickness': {
          const t = wallThickness(mesh);
          return { content: `Thinnest wall: ${fmt(t.min, 3)} mm, at (${t.at.map((c) => fmt(c, 2)).join(', ')}). Measured from ${t.samples} points on the surface.`, summary: `min wall ${fmt(t.min, 2)} mm` };
        }
        case 'overhangs': {
          const angle = input.angle ?? 45;
          const o = overhangs(mesh, angle);
          if (o.area === 0) return { content: `No overhangs steeper than ${angle}° from vertical (printing with z up).`, summary: 'no overhangs' };
          return {
            content: `${fmt(o.area, 1)} mm² (${fmt(o.fraction * 100, 1)}% of the surface) overhangs more than ${angle}° and needs support when printed z-up. Largest regions by height: ${o.regions.map((r) => `z ${fmt(r.z, 1)}: ${fmt(r.area, 1)} mm²`).join('; ')}.`,
            summary: `${fmt(o.area, 1)} mm² overhang`,
          };
        }
        default: {
          const axis = input.axis ?? 'z';
          const k = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
          const p = meshProperties(mesh);
          const at = input.offset ?? (p.bbox[0][k]! + p.bbox[1][k]!) / 2;
          const cut = section(mesh, axis, at);
          if (!cut.loops.length) return { content: `The plane ${axis} = ${fmt(at, 3)} does not cut the part (it spans ${fmt(p.bbox[0][k]!)} to ${fmt(p.bbox[1][k]!)}).` };
          const plane = axis === 'z' ? '(x, y)' : axis === 'x' ? '(y, z)' : '(z, x)';
          const lines = [`Section at ${axis} = ${fmt(at, 3)}: material area ${fmt(cut.area, 2)} mm². Loops, coordinates ${plane}:`];
          for (const l of cut.loops) {
            const kind = l.area > 0 ? 'outline' : 'hole';
            const size = `${fmt(l.bbox[1][0] - l.bbox[0][0], 3)} x ${fmt(l.bbox[1][1] - l.bbox[0][1], 3)}`;
            lines.push(`- ${kind}${l.circleDiameter ? ` (round, ⌀${fmt(l.circleDiameter, 3)})` : ''}: ${size}, centre (${l.centre.map((c) => fmt(c, 3)).join(', ')}), area ${fmt(Math.abs(l.area), 2)} mm²`);
          }
          return { content: lines.join('\n'), summary: `${cut.loops.length} loops at ${axis}=${fmt(at, 2)}` };
        }
      }
    },
  };
}

// --------------------------------------------------------------------------- CadCheck

interface CadCheckInput {
  spec: string;
}

export function cadCheckTool(state: CadState): Tool<CadCheckInput> {
  return {
    name: 'CadCheck',
    description:
      'Check the last build against a part spec (a JSON file): size, volume, number of bodies, holes (with bolt-pattern spacing), and for 3D printing the bed size, thinnest wall and overhangs; for machining, exact solids and STEP output. ' +
      'Also strength (FEA: fixed and loaded faces, material, minimum safety factor, max deflection), assembly (no interference, minimum clearance), mass (grams, CoG bounds, materials per body), balance (CoG as % of the wing MAC) and reference (deviation from a reference mesh). ' +
      'The CAD equivalent of running the tests: keep working until it passes.',
    parameters: {
      type: 'object',
      properties: { spec: { type: 'string', description: 'Path of the spec, e.g. part.spec.json.' } },
      required: ['spec'],
      additionalProperties: false,
    },
    isReadOnly: () => true,
    async execute(input, ctx): Promise<ToolResult> {
      const last = state.last;
      if (!last || last.meshes.length === 0) return errorResult('Nothing to check yet: build a script with CadRun first.');
      const file = resolvePath(ctx, input.spec);
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        return errorResult(`Cannot read ${shortPath(ctx, file)}.`);
      }
      let results;
      try {
        results = runChecks(parseSpec(text), { bodies: last.report.bodies, meshes: last.meshes, caps: last.kernel.caps, kernel: last.kernel.label, baseDir: path.dirname(file) });
      } catch (err) {
        return errorResult((err as Error).message);
      }
      state.spec = file;
      const failed = results.filter((r) => r.status === 'fail').length;
      return {
        content: `Checked ${shortPath(ctx, last.script)} against ${shortPath(ctx, file)}:\n${formatChecks(results)}`,
        isError: failed > 0,
        summary: failed ? `${failed} check${failed === 1 ? '' : 's'} failed` : 'All checks passed',
      };
    },
  };
}

// --------------------------------------------------------------------------- CadExport

interface CadExportInput {
  format: string;
  to?: string;
  body?: string;
}

export function cadExportTool(state: CadState): Tool<CadExportInput> {
  return {
    name: 'CadExport',
    description:
      'Save the last build in a format (step, stl, 3mf, ...) at a path in the project. Rebuilds with that format when it was not written yet. ' +
      'STEP needs a kernel with exact solids (build123d, CadQuery, smlibpy, FreeCAD); OpenSCAD and smlibquery cannot write it.',
    parameters: {
      type: 'object',
      properties: {
        format: { type: 'string', description: 'step, stl, 3mf, brep, ...' },
        to: { type: 'string', description: 'Destination file or directory. Default: next to the script.' },
        body: { type: 'string', description: 'Only this body (by name). Default: every body.' },
      },
      required: ['format'],
      additionalProperties: false,
    },
    isReadOnly: () => false,
    permission: (input, ctx) => {
      const last = state.last;
      const dest = input.to ? resolvePath(ctx, input.to) : last ? path.dirname(last.script) : ctx.cwd;
      return { tool: 'CadExport', kind: 'edit', target: dest, description: `Write ${input.format.toUpperCase()} to ${shortPath(ctx, dest)}` };
    },
    async execute(input, ctx): Promise<ToolResult> {
      let last = state.last;
      if (!last) return errorResult('Nothing to export yet: build a script with CadRun first.');
      const format = input.format.toLowerCase().replace(/^\./, '');
      if (!last.kernel.caps.formats.includes(format)) {
        const hint = format === 'step' ? ' STEP needs exact solids: rewrite the part for build123d, CadQuery, smlibpy or FreeCAD to get one.' : '';
        return errorResult(`${last.kernel.label} cannot write ${format}. It writes: ${last.kernel.caps.formats.join(', ')}.${hint}`);
      }
      // 3MF comes from the mesh already built: no need to run the script again.
      if (format === '3mf') addMeshFormats(last.report, last.meshes, ['3mf']);
      if (!last.report.bodies.every((b) => b.files[format])) {
        // Writing a new format means running the script again: only the content that CadRun ran with approval.
        if (last.kernel.name !== 'openscad' && !state.unchanged()) {
          return errorResult(`${shortPath(ctx, last.script)} changed since it was built. Build it again with CadRun (formats: ["${format}"]), then export.`);
        }
        const formats = [...new Set([...last.formats, format])];
        const report = await last.kernel.build({ script: last.script, outDir: last.outDir, formats, params: last.params, signal: ctx.signal, timeoutMs: (ctx.settings.cad?.timeout ?? 120) * 1000 });
        if (!report.ok) return errorResult(formatError(report, last.script, last.kernel, ctx));
        const meshes = loadMeshes(report.bodies);
        addMeshFormats(report, meshes, formats);
        last = { ...last, report, formats, meshes };
        state.setLast(last);
      }
      const bodies = input.body ? last.report.bodies.filter((b) => b.name === input.body) : last.report.bodies;
      if (bodies.length === 0) return errorResult(`No body named "${input.body}".`);
      const dest = input.to ? resolvePath(ctx, input.to) : path.dirname(last.script);
      const toDir = bodies.length > 1 || (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) || !path.extname(dest);
      const written: string[] = [];
      for (const b of bodies) {
        const src = b.files[format];
        if (!src) continue;
        const target = toDir ? path.join(dest, `${path.basename(last.script, path.extname(last.script))}${bodies.length > 1 ? `-${b.name}` : ''}.${format}`) : dest;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(src, target);
        written.push(shortPath(ctx, target));
      }
      return { content: `Wrote ${written.join(', ')}.`, summary: `Wrote ${written.length} ${format.toUpperCase()} file${written.length === 1 ? '' : 's'}` };
    },
  };
}

export function cadTools(state: CadState): Tool[] {
  const tools: Tool[] = [cadRunTool(state), cadRenderTool(state), cadInspectTool(state), cadCheckTool(state), cadExportTool(state), meshAnalyzeTool(state), partLookupTool(), cadSimulateTool(state), cadDrawingTool(state), cadAssemblyTool(state), cadStackupTool()];
  return [...tools.map((t) => withEvidence(state, t)), cadBoardTool(state)];
}
