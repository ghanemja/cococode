/**
 * CAD kernels, swappable the way model providers are.
 *
 * A kernel takes a script written in its own language (build123d or CadQuery Python, OpenSCAD,
 * smlibquery, ...) and builds it into bodies. Every kernel must produce at least an STL mesh per body,
 * so rendering and mesh checks work the same everywhere; kernels with exact solids (B-rep) also report
 * exact measurements and can export STEP.
 *
 * Two ways to run one:
 * - The protocol: a command that takes `--script PATH --out DIR --formats LIST` (and `--detect`) and
 *   prints a JSON report after the line @@COCO_CAD_REPORT@@. coco's own Python driver speaks it for
 *   build123d, CadQuery, smlibquery and FreeCAD, and any other kernel can be added in settings the
 *   same way. A command that also takes `--serve` is kept running between builds (see KernelWorker).
 * - OpenSCAD, driven through its command line directly.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Settings } from '../config/settings.ts';
import { meshFromStl, meshProperties } from './mesh.ts';

export const REPORT_MARKER = '@@COCO_CAD_REPORT@@';

export type Vec3 = [number, number, number];

export interface KernelCaps {
  /** Exact solids (B-rep). False for mesh-only kernels such as OpenSCAD. */
  brep: boolean;
  /** Formats the kernel can write. Always includes stl. */
  formats: string[];
}

export interface BodyReport {
  name: string;
  volume?: number;
  area?: number;
  bbox?: [Vec3, Vec3];
  /** The kernel considers the solid valid (closed, manifold). */
  valid?: boolean;
  solids?: number;
  faces?: number;
  edges?: number;
  /** Written files by format. */
  files: Record<string, string>;
}

export interface BuildError {
  type: string;
  message: string;
  /** Line in the script, when known. */
  line?: number;
  text?: string;
  traceback?: string;
}

export interface BuildReport {
  ok: boolean;
  kernel: string;
  version?: string;
  bodies: BodyReport[];
  warnings: string[];
  error?: BuildError | null;
  /** What the script printed. */
  output: string;
  elapsedMs: number;
}

export interface BuildRequest {
  script: string;
  outDir: string;
  formats: string[];
  /** Values made available to the script by name. */
  params?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DetectResult {
  available: boolean;
  version?: string;
  /** Why it is unavailable, or extra detail. */
  detail?: string;
}

export interface Kernel {
  name: string;
  label: string;
  /** What the model writes for this kernel. */
  language: string;
  /** File extension for its scripts, with the dot. */
  extension: string;
  caps: KernelCaps;
  /** Short reference the model reads before writing a script (kept small for local models). */
  guide: string;
  detect(signal?: AbortSignal): Promise<DetectResult>;
  build(req: BuildRequest): Promise<BuildReport>;
  /** Stop any background process the kernel keeps. */
  dispose?(): void;
}

/** How a kernel is configured in settings (`cad.kernels.<name>`). Every field is optional for built-in kernels. */
export interface KernelConfig {
  /** Command for a protocol kernel, e.g. ["python3", "/path/driver.py", "--kernel", "mine"]. */
  command?: string[];
  /** Python interpreter for the built-in Python kernels (each may need its own environment). */
  python?: string;
  label?: string;
  language?: string;
  extension?: string;
  brep?: boolean;
  formats?: string[];
  guide?: string;
  /** Keep one process running between builds (`--serve`). On by default for the built-in Python kernels. */
  serve?: boolean;
}

export interface CadSettings {
  /** Kernel to use, or "auto" (the default when unset): chosen per task from what it needs (autokernel.ts). */
  kernel?: string;
  /** Default Python interpreter for the Python kernels. */
  python?: string;
  /** Path of the OpenSCAD executable. */
  openscad?: string;
  kernels?: Record<string, KernelConfig>;
  /** Where build outputs go, relative to the project. Default .coco/cad */
  outputDir?: string;
  /** Seconds a build may take. Default 120. */
  timeout?: number;
  /** Slicer for /slice: a command (with arguments) that takes the 3MF path last. Found automatically when unset. */
  slicer?: string | string[];
}

/** The Python driver that ships with coco (drivers/coco_cad_driver.py). */
export function driverPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/cad and dist/cad are both two levels below the package root.
  return path.resolve(here, '..', '..', 'drivers', 'coco_cad_driver.py');
}

interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runProcess(command: string, args: string[], opts: { cwd?: string; signal?: AbortSignal; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<ProcResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: (err as Error).message, timedOut: false });
      return;
    }
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', kill, { once: true });
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', (err) => {
      stderr += err.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function splitReport(stdout: string): { output: string; report: Record<string, unknown> | undefined } {
  const at = stdout.lastIndexOf(REPORT_MARKER);
  if (at < 0) return { output: stdout, report: undefined };
  const json = stdout.slice(at + REPORT_MARKER.length).trim().split('\n')[0] ?? '';
  try {
    return { output: stdout.slice(0, at).trimEnd(), report: JSON.parse(json) as Record<string, unknown> };
  } catch {
    return { output: stdout, report: undefined };
  }
}

function trimOutput(text: string, max = 4000): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/**
 * One long-lived kernel process (`<command> --serve`), so the kernel is imported once rather than on
 * every build: loading OpenCascade alone takes a second or two. Requests go one at a time. If the
 * process dies, hangs past the timeout or is aborted, it is killed and the next build starts a fresh one.
 */
export class KernelWorker {
  private readonly command: string[];
  private child: ReturnType<typeof spawn> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private stdout = '';
  private stderr = '';
  private onData: (() => void) | undefined;
  private onExit: ((code: number | null, startError?: string) => void) | undefined;

  constructor(command: string[]) {
    this.command = command;
  }

  /** Whether a process is running now. */
  get running(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  private start(): ReturnType<typeof spawn> {
    if (this.child && this.running) return this.child;
    const [cmd, ...args] = this.command;
    const child = spawn(cmd!, [...args, '--serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.stdout = '';
    this.stderr = '';
    // Events from a process that was already replaced (killed after a timeout) are ignored.
    const current = () => this.child === child;
    child.stdout!.on('data', (d: Buffer) => {
      if (!current()) return;
      this.stdout += d.toString('utf8');
      this.onData?.();
    });
    child.stderr!.on('data', (d: Buffer) => {
      if (current()) this.stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      if (!current()) return;
      this.stderr += err.message;
      // A process that could not start (e.g. the interpreter is missing) never sends 'exit'.
      if (child.pid === undefined) {
        this.child = undefined;
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        this.onExit?.(null, missing ? `${cmd} was not found. Set the Python for this kernel in settings (cad.python, or cad.kernels.<name>.python).` : `could not start ${cmd}: ${err.message}`);
      }
    });
    child.stdin!.on('error', () => undefined); // EPIPE when it died; reported through 'exit'.
    child.on('exit', (code) => {
      if (!current()) return;
      this.child = undefined;
      this.onExit?.(code);
    });
    // An idle worker must not keep coco from exiting; its stdin closes with coco and it stops.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr] as unknown as { unref?: () => void }[]) stream?.unref?.();
    return child;
  }

  stop(): void {
    this.child?.kill('SIGKILL');
    this.child = undefined;
  }

  /** Send one request; resolves with what the script printed and the report, or why there is none. */
  request(body: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs: number }): Promise<{ output: string; report?: Record<string, unknown>; failure?: string; timedOut?: boolean }> {
    const job = this.queue.then(() => this.send(body, opts));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private send(body: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs: number }): Promise<{ output: string; report?: Record<string, unknown>; failure?: string; timedOut?: boolean }> {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = this.start();
      } catch (err) {
        resolve({ output: '', failure: (err as Error).message });
        return;
      }
      this.stdout = '';
      this.stderr = '';
      let done = false;
      const finish = (result: { output: string; report?: Record<string, unknown>; failure?: string; timedOut?: boolean }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', abort);
        this.onData = undefined;
        this.onExit = undefined;
        child.unref();
        resolve(result);
      };
      const abort = () => {
        this.stop();
        finish({ output: this.stdout, failure: 'The build was stopped.' });
      };
      const timer = setTimeout(() => {
        this.stop();
        finish({ output: this.stdout, timedOut: true });
      }, opts.timeoutMs);
      opts.signal?.addEventListener('abort', abort, { once: true });
      this.onData = () => {
        const at = this.stdout.indexOf(`\n${REPORT_MARKER}\n`);
        if (at < 0) return;
        const rest = this.stdout.slice(at + REPORT_MARKER.length + 2);
        const end = rest.indexOf('\n');
        if (end < 0) return;
        let report: Record<string, unknown> | undefined;
        try {
          report = JSON.parse(rest.slice(0, end)) as Record<string, unknown>;
        } catch {
          this.stop();
          finish({ output: this.stdout.slice(0, at), failure: 'The kernel sent a report that is not JSON.' });
          return;
        }
        const output = this.stdout.slice(0, at).trimEnd();
        this.stdout = rest.slice(end + 1);
        finish({ output, report });
      };
      this.onExit = (code, startError) => finish({ output: this.stdout, failure: startError ?? `the kernel process exited (code ${code}). ${this.stderr.trim().split('\n').slice(-6).join('\n')}`.trim() });
      child.ref();
      child.stdin!.write(`${JSON.stringify(body)}\n`);
    });
  }
}

/** A kernel run through the JSON protocol. */
export class ProtocolKernel implements Kernel {
  readonly name: string;
  readonly label: string;
  readonly language: string;
  readonly extension: string;
  readonly caps: KernelCaps;
  readonly guide: string;
  private readonly command: string[];
  private readonly worker: KernelWorker | undefined;

  constructor(name: string, label: string, language: string, extension: string, caps: KernelCaps, guide: string, command: string[], serve = false) {
    this.name = name;
    this.label = label;
    this.language = language;
    this.extension = extension;
    this.caps = caps;
    this.guide = guide;
    this.command = command;
    this.worker = serve ? new KernelWorker(command) : undefined;
  }

  /** Stop the kernel's background process, if it has one. */
  dispose(): void {
    this.worker?.stop();
  }

  async detect(signal?: AbortSignal): Promise<DetectResult> {
    const [cmd, ...args] = this.command;
    if (!cmd) return { available: false, detail: 'no command configured' };
    const res = await runProcess(cmd, [...args, '--detect'], { signal, timeoutMs: 30_000 });
    const { report } = splitReport(res.stdout);
    if (!report) {
      const why = res.stderr.trim().split('\n').at(-1) || `exit code ${res.code}`;
      return { available: false, detail: `${cmd}: ${why}` };
    }
    if (report.ok !== true) {
      const err = report.error as BuildError | undefined;
      return { available: false, detail: err?.message ?? 'not available' };
    }
    return { available: true, version: typeof report.version === 'string' ? report.version : undefined, detail: typeof report.python === 'string' ? `Python ${report.python}` : undefined };
  }

  async build(req: BuildRequest): Promise<BuildReport> {
    const started = Date.now();
    fs.mkdirSync(req.outDir, { recursive: true });
    if (this.worker) return this.buildInWorker(this.worker, req, started);
    const [cmd, ...args] = this.command;
    const argv = [...args, '--script', path.resolve(req.script), '--out', path.resolve(req.outDir), '--formats', req.formats.join(',')];
    if (req.params && Object.keys(req.params).length) argv.push('--params', JSON.stringify(req.params));
    const res = await runProcess(cmd!, argv, { cwd: path.dirname(path.resolve(req.script)), signal: req.signal, timeoutMs: req.timeoutMs ?? 120_000 });
    const { output, report } = splitReport(res.stdout);
    const elapsedMs = Date.now() - started;
    if (!report) {
      const message = res.timedOut
        ? `The build took longer than ${Math.round((req.timeoutMs ?? 120_000) / 1000)}s and was stopped.`
        : `${this.label} did not return a report (exit code ${res.code}). ${trimOutput(res.stderr.trim(), 1500)}`;
      return { ok: false, kernel: this.name, bodies: [], warnings: [], error: { type: res.timedOut ? 'Timeout' : 'KernelFailed', message }, output: trimOutput(output), elapsedMs };
    }
    return this.fromReport(report, output, elapsedMs);
  }

  private async buildInWorker(worker: KernelWorker, req: BuildRequest, started: number): Promise<BuildReport> {
    const timeoutMs = req.timeoutMs ?? 120_000;
    const body: Record<string, unknown> = { script: path.resolve(req.script), out: path.resolve(req.outDir), formats: req.formats };
    if (req.params && Object.keys(req.params).length) body.params = req.params;
    const res = await worker.request(body, { signal: req.signal, timeoutMs });
    const elapsedMs = Date.now() - started;
    if (!res.report) {
      const message = res.timedOut ? `The build took longer than ${Math.round(timeoutMs / 1000)}s and was stopped.` : `${this.label} failed: ${trimOutput(res.failure ?? 'no report', 1500)}`;
      return { ok: false, kernel: this.name, bodies: [], warnings: [], error: { type: res.timedOut ? 'Timeout' : 'KernelFailed', message }, output: trimOutput(res.output), elapsedMs };
    }
    return this.fromReport(res.report, res.output, elapsedMs);
  }

  private fromReport(report: Record<string, unknown>, output: string, elapsedMs: number): BuildReport {
    return {
      ok: report.ok === true,
      kernel: this.name,
      version: typeof report.version === 'string' ? report.version : undefined,
      bodies: Array.isArray(report.bodies) ? (report.bodies as BodyReport[]) : [],
      warnings: Array.isArray(report.warnings) ? (report.warnings as string[]) : [],
      error: (report.error as BuildError | null | undefined) ?? null,
      output: trimOutput(output),
      elapsedMs,
    };
  }
}

/** OpenSCAD through its command line. Meshes only: measurements come from the mesh. */
export class OpenScadKernel implements Kernel {
  readonly name = 'openscad';
  readonly label = 'OpenSCAD';
  readonly language = 'openscad';
  readonly extension = '.scad';
  readonly caps: KernelCaps = { brep: false, formats: ['stl', '3mf', 'off', 'amf'] };
  readonly guide = OPENSCAD_GUIDE;

  private readonly exe: string;

  constructor(exe = 'openscad') {
    this.exe = exe;
  }

  async detect(signal?: AbortSignal): Promise<DetectResult> {
    const res = await runProcess(this.exe, ['--version'], { signal, timeoutMs: 15_000 });
    const text = `${res.stdout}\n${res.stderr}`;
    const version = /OpenSCAD version\s+(\S+)/.exec(text)?.[1];
    if (res.code !== 0 && !version) return { available: false, detail: `${this.exe}: ${text.trim().split('\n').at(-1) || 'not found'}` };
    return { available: true, version };
  }

  async build(req: BuildRequest): Promise<BuildReport> {
    const started = Date.now();
    fs.mkdirSync(req.outDir, { recursive: true });
    const base = path.basename(req.script, path.extname(req.script)).replace(/[^\w-]/g, '_') || 'model';
    const defines: string[] = [];
    for (const [k, v] of Object.entries(req.params ?? {})) {
      if (/^[A-Za-z_]\w*$/.test(k)) defines.push('-D', `${k}=${JSON.stringify(v)}`);
    }
    const warnings: string[] = [];
    const files: Record<string, string> = {};
    let output = '';
    for (const fmt of ['stl', ...req.formats.filter((f) => f !== 'stl')]) {
      if (!this.caps.formats.includes(fmt)) {
        warnings.push(`OpenSCAD cannot export ${fmt}${fmt === 'step' ? ' (it builds meshes, not exact solids; use a B-rep kernel such as build123d for STEP)' : ''}.`);
        continue;
      }
      const out = path.resolve(req.outDir, `${base}.${fmt}`);
      const res = await runProcess(this.exe, ['-o', out, ...defines, path.resolve(req.script)], {
        cwd: path.dirname(path.resolve(req.script)),
        signal: req.signal,
        timeoutMs: req.timeoutMs ?? 120_000,
      });
      const log = res.stderr;
      if (fmt === 'stl') output = log.split('\n').filter((l) => /^ECHO:/.test(l)).join('\n');
      const error = openscadError(log, res.code, res.timedOut);
      if (error) return { ok: false, kernel: this.name, bodies: [], warnings, error, output: trimOutput(output), elapsedMs: Date.now() - started };
      for (const line of log.split('\n')) if (/^WARNING:/.test(line)) warnings.push(line.replace(/^WARNING:\s*/, ''));
      files[fmt] = out;
    }
    const body: BodyReport = { name: base, files };
    try {
      const mesh = meshFromStl(fs.readFileSync(files.stl!));
      const props = meshProperties(mesh);
      Object.assign(body, { volume: props.volume, area: props.area, bbox: props.bbox, valid: props.watertight, solids: props.shells });
    } catch (err) {
      warnings.push(`Could not read the STL: ${(err as Error).message}`);
    }
    return { ok: true, kernel: this.name, bodies: [body], warnings: [...new Set(warnings)], error: null, output: trimOutput(output), elapsedMs: Date.now() - started };
  }
}

function openscadError(log: string, code: number | null, timedOut: boolean): BuildError | undefined {
  if (timedOut) return { type: 'Timeout', message: 'OpenSCAD took too long and was stopped.' };
  const err = log.split('\n').find((l) => /^(ERROR|Parser error)/i.test(l));
  if (err) {
    const line = /line (\d+)/i.exec(err)?.[1];
    return { type: 'OpenSCADError', message: err.replace(/^ERROR:\s*/, ''), line: line ? Number(line) : undefined };
  }
  if (/Current top level object is empty/i.test(log)) return { type: 'NoResult', message: 'The script produced no geometry (the top-level object is empty).' };
  if (code !== 0) return { type: 'OpenSCADError', message: log.trim().split('\n').slice(-3).join('\n') || `exit code ${code}` };
  return undefined;
}

// ----------------------------------------------------------------------------- guides

const RESULT_RULE = 'Assign the finished part to `result` (or call show_object(part, name="...") for several named parts). Units are millimetres.';

const BUILD123D_GUIDE = `build123d (Python, exact B-rep solids on OpenCascade; exports STEP and STL).
${RESULT_RULE}
from build123d import *
with BuildPart() as p:
    Box(60, 40, 8)                                   # centred on the origin
    with Locations((0, 0, 4)):                       # top face is at z = 4
        with GridLocations(40, 20, 2, 2):
            Hole(radius=3)                           # through holes
    fillet(p.edges().filter_by(Axis.Z), radius=4)    # round the vertical edges
result = p.part
Algebra style also works: result = Box(60, 40, 8) - Cylinder(3, 8)
Sketch + extrude: with BuildSketch(): Circle(10); then extrude(amount=5). Revolve: revolve(axis=Axis.Z).
Selectors: .faces().sort_by(Axis.Z)[-1] is the top face; .edges().filter_by(Axis.Z) the vertical edges.`;

const CADQUERY_GUIDE = `CadQuery (Python, exact B-rep solids on OpenCascade; exports STEP and STL).
${RESULT_RULE}
import cadquery as cq
result = (cq.Workplane("XY").box(60, 40, 8)           # centred on the origin
          .faces(">Z").workplane()
          .rect(40, 20, forConstruction=True).vertices().hole(6)
          .edges("|Z").fillet(4))
Use .circle(r).extrude(h), .polygon(n, d), .cboreHole(d, cbd, cbdepth), .shell(-2), .union(), .cut().`;

const SMLIBQUERY_GUIDE = `smlibquery (Python, CadQuery-style calls on NVIDIA SMLib exact NURBS solids; exports STL, not STEP).
${RESULT_RULE}
import smlibquery as sq
result = sq.Workplane("XY").box(60, 40, 8).faces(">Z").workplane().hole(6)
Supported: Workplane("XY") only, .workplane(offset=), .faces(">Z"/"<Z"), .center, .moveTo, .pushPoints,
.circle(r), .rect(w, h), .polygon(n, d) (d = across corners), .extrude(d), .loft(), .box, .cylinder(h, r),
.hole(d, depth=None), .cutBlind(-d), .cutThruAll(), .union/.cut/.intersect, .translate, .rotate.
No fillets, loops or branches: the script is checked before it runs, and unsupported calls are refused with a fix.`;

const SMLIBPY_GUIDE = `smlibpy (Python, build123d-style algebra on NVIDIA SMLib exact NURBS solids; exports STEP and STL).
${RESULT_RULE}
from smlibpy import *
plate = Box(60, 40, 8)                                        # centred on the origin
plate = plate.fillet(plate.edges().parallel_to(Z), 4)         # round the vertical edges
plate -= GridLocations(40, 20, 2, 2) * Cylinder(3, 8)         # four through holes
plate -= Rectangle(20, 10).on(plate.faces().top()).extrude(-2)  # a pocket in the top face
result = plate
Shapes are values: + fuses, - cuts, & intersects; every operation returns a new part. Also Cone, Sphere,
Circle(r).extrude(h), PolarLocations(r, n), CounterBoreHole, .chamfer(edges, d), .shell(faces, t), .mirror().`;

const FREECAD_GUIDE = `FreeCAD Part workbench (Python, exact B-rep solids on OpenCascade; exports STEP, STL, IGES).
${RESULT_RULE}
import FreeCAD as App
import Part
plate = Part.makeBox(60, 40, 8, App.Vector(-30, -20, 0))    # corner at the given point
for x in (-20, 20):
    for y in (-10, 10):
        plate = plate.cut(Part.makeCylinder(3, 8, App.Vector(x, y, 0)))
result = plate
Round edges with shape.makeFillet(radius, edges). Also Part.makeCylinder(r, h, pos, dir), Part.makeSphere, Part.makeCone, .fuse(), .common(), .extrude(App.Vector(0,0,h)) on a face,
Part.Face(Part.Wire(edges)), shape.revolve(base, axis, 360). No GUI: do not import FreeCADGui.`;

const OPENSCAD_GUIDE = `OpenSCAD (.scad, constructive solid geometry; builds meshes: STL and 3MF, no STEP).
Units are millimetres. The top-level objects are the result.
$fn = 64;                                   // smoothness of circles
difference() {
    cube([60, 40, 8], center = true);
    for (x = [-20, 20], y = [-10, 10]) translate([x, y, 0]) cylinder(h = 10, d = 6, center = true);
}
Use union(), difference(), intersection(), translate(), rotate(), linear_extrude(), rotate_extrude(), hull(), minkowski().
Put dimensions in variables at the top of the file.`;

interface Builtin {
  label: string;
  language: string;
  extension: string;
  caps: KernelCaps;
  guide: string;
}

const PYTHON_KERNELS: Record<string, Builtin> = {
  build123d: { label: 'build123d', language: 'python', extension: '.py', caps: { brep: true, formats: ['stl', 'step', '3mf', 'brep', 'gltf'] }, guide: BUILD123D_GUIDE },
  cadquery: { label: 'CadQuery', language: 'python', extension: '.py', caps: { brep: true, formats: ['stl', 'step', 'brep', 'amf', '3mf', 'svg'] }, guide: CADQUERY_GUIDE },
  smlibquery: { label: 'smlibquery (SMLib)', language: 'python', extension: '.py', caps: { brep: true, formats: ['stl', '3mf', 'usda', 'smb'] }, guide: SMLIBQUERY_GUIDE },
  smlibpy: { label: 'smlibpy (SMLib)', language: 'python', extension: '.py', caps: { brep: true, formats: ['stl', 'step', '3mf', 'glb', 'obj'] }, guide: SMLIBPY_GUIDE },
  freecad: { label: 'FreeCAD', language: 'python', extension: '.py', caps: { brep: true, formats: ['stl', 'step', '3mf', 'brep', 'iges', 'obj'] }, guide: FREECAD_GUIDE },
};

/** Kernels in the order they are preferred when none is named. */
export const KERNEL_ORDER = ['build123d', 'smlibpy', 'smlibquery', 'cadquery', 'freecad', 'openscad'];

/** Every kernel coco knows: the built-in ones, then any defined in settings. */
export function kernelRegistry(settings: Settings): Map<string, Kernel> {
  const cad = settings.cad ?? {};
  const configs = cad.kernels ?? {};
  const kernels = new Map<string, Kernel>();
  for (const [name, b] of Object.entries(PYTHON_KERNELS)) {
    const cfg = configs[name] ?? {};
    const command = cfg.command ?? [cfg.python ?? defaultPython(name, cad), '-I', driverPath(), '--kernel', name];
    kernels.set(name, new ProtocolKernel(name, cfg.label ?? b.label, b.language, b.extension, b.caps, cfg.guide ?? b.guide, command, cfg.serve ?? true));
  }
  const scadCfg = configs.openscad;
  kernels.set('openscad', scadCfg?.command ? protocolFromConfig('openscad', scadCfg) : new OpenScadKernel(cad.openscad ?? 'openscad'));
  // Kernels coco does not ship (smlibpy, FreeCAD, a commercial CAD bridge, ...) are added by command.
  for (const [name, cfg] of Object.entries(configs)) {
    if (!kernels.has(name) && cfg.command?.length) kernels.set(name, protocolFromConfig(name, cfg));
  }
  return kernels;
}

/** FreeCAD ships its own Python; elsewhere the configured one, else python3. */
function defaultPython(name: string, cad: CadSettings): string {
  if (name === 'freecad') {
    for (const p of ['/usr/lib/freecad/bin/python', '/Applications/FreeCAD.app/Contents/Resources/bin/python', 'C:/Program Files/FreeCAD 1.0/bin/python.exe']) {
      if (fs.existsSync(p)) return p;
    }
  }
  return cad.python ?? 'python3';
}

function protocolFromConfig(name: string, cfg: KernelConfig): Kernel {
  const formats = cfg.formats?.length ? cfg.formats : ['stl'];
  return new ProtocolKernel(
    name,
    cfg.label ?? name,
    cfg.language ?? 'python',
    cfg.extension ?? '.py',
    // 3MF is made from the STL when the kernel cannot write it (threemf.ts).
    { brep: cfg.brep ?? formats.includes('step'), formats: [...new Set(['stl', ...formats, '3mf'])] },
    cfg.guide ?? `${cfg.label ?? name}: ${RESULT_RULE}`,
    cfg.command!,
    cfg.serve ?? false,
  );
}

export interface KernelStatus {
  kernel: Kernel;
  status: DetectResult;
}

/** Check which kernels are installed. */
export async function detectKernels(settings: Settings, signal?: AbortSignal): Promise<KernelStatus[]> {
  const registry = kernelRegistry(settings);
  const names = [...KERNEL_ORDER.filter((n) => registry.has(n)), ...[...registry.keys()].filter((n) => !KERNEL_ORDER.includes(n))];
  return Promise.all(
    names.map(async (n) => {
      const kernel = registry.get(n)!;
      const status = await kernel.detect(signal).catch((err: Error) => ({ available: false, detail: err.message }));
      return { kernel, status };
    }),
  );
}
