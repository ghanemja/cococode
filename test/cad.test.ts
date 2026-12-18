/**
 * CAD mode: mesh analysis, rendering, specs, kernels and the tools end to end.
 *
 * Kernel tests run against whatever is installed: OpenSCAD when `openscad` is on the PATH, and the
 * Python kernels when COCO_TEST_PYTHON names an interpreter that has them. Missing ones are skipped.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { kernelRegistry, OpenScadKernel, ProtocolKernel } from '../src/cad/kernel.ts';
import { meshFromStl, meshProperties, overhangs, section, wallThickness, type Mesh } from '../src/cad/mesh.ts';
import { applyParams, extractParams } from '../src/cad/params.ts';
import { renderPreview } from '../src/cad/render.ts';
import { LiveViewer, type ViewerState } from '../src/cad/viewer.ts';
import { paintField } from '../src/cad/overlay.ts';
import { formatChecks, runChecks } from '../src/cad/spec.ts';
import { CadState, cadTools, describe as describeShape, kernelFromScript } from '../src/cad/tools.ts';
import { SessionState } from '../src/session/state.ts';
import type { Tool, ToolContext } from '../src/tools/types.ts';
import { tempProject, writeFiles } from './helpers.ts';
import { startMockServer, type MockServer } from './mock-server.ts';

// ------------------------------------------------------------------ synthetic meshes

/** An axis-aligned box as 12 outward-facing triangles. */
function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): number[] {
  const p = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ];
  const quads = [
    [0, 3, 2, 1], // bottom (-z)
    [4, 5, 6, 7], // top
    [0, 1, 5, 4], // -y
    [2, 3, 7, 6], // +y
    [1, 2, 6, 5], // +x
    [3, 0, 4, 7], // -x
  ];
  const out: number[] = [];
  for (const [a, b, c, d] of quads) out.push(...p[a!]!, ...p[b!]!, ...p[c!]!, ...p[a!]!, ...p[c!]!, ...p[d!]!);
  return out;
}

function mesh(values: number[]): Mesh {
  return { tris: Float64Array.from(values), count: values.length / 9 };
}

function binaryStl(m: Mesh): Buffer {
  const buf = Buffer.alloc(84 + m.count * 50);
  buf.writeUInt32LE(m.count, 80);
  for (let i = 0; i < m.count; i++) for (let k = 0; k < 9; k++) buf.writeFloatLE(m.tris[i * 9 + k]!, 84 + i * 50 + 12 + k * 4);
  return buf;
}

describe('mesh analysis', () => {
  const cube = mesh(box(0, 0, 0, 10, 20, 5));

  test('volume, area, size and closure', () => {
    const p = meshProperties(cube);
    assert.ok(Math.abs(p.volume - 1000) < 1e-9);
    assert.ok(Math.abs(p.area - 700) < 1e-9);
    assert.deepEqual(p.size, [10, 20, 5]);
    assert.equal(p.watertight, true);
    assert.equal(p.shells, 1);
  });

  test('binary and ASCII STL both parse', () => {
    assert.equal(meshFromStl(binaryStl(cube)).count, 12);
    const ascii = `solid t\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1 0 0\n   vertex 0 1 0\n  endloop\n endfacet\nendsolid t\n`;
    assert.equal(meshFromStl(Buffer.from(ascii)).count, 1);
  });

  test('an open surface and two pieces are noticed', () => {
    const open = mesh(box(0, 0, 0, 1, 1, 1).slice(0, 9 * 10));
    assert.equal(meshProperties(open).watertight, false);
    assert.equal(meshProperties(mesh([...box(0, 0, 0, 1, 1, 1), ...box(5, 5, 5, 6, 6, 6)])).shells, 2);
  });

  test('a section finds the outline; the bottom face is not an overhang', () => {
    const s = section(cube, 'z', 2.5);
    assert.equal(s.loops.length, 1);
    assert.ok(Math.abs(s.area - 200) < 1e-6, `area ${s.area}`);
    assert.equal(overhangs(cube).area, 0);
  });

  test('a ledge sticking out in the air is an overhang', () => {
    // A T shape: a post with a wide slab on top, its underside overhangs.
    const t = mesh([...box(4, 4, 0, 6, 6, 10), ...box(0, 0, 10, 10, 10, 12)]);
    const o = overhangs(t);
    assert.ok(o.area > 90 && o.area <= 100, `overhang ${o.area}`);
  });

  test('wall thickness measures the thin direction', () => {
    const plate = mesh(box(0, 0, 0, 30, 30, 1.5));
    const t = wallThickness(plate);
    assert.ok(Math.abs(t.min - 1.5) < 1e-6, `min ${t.min}`);
  });

  test('a written description gives size and sections', () => {
    const text = describeShape([cube], ['cube']);
    assert.match(text, /Overall 10 x 20 x 5 mm/);
    assert.match(text, /Section at z/);
  });
});

describe('rendering', () => {
  test('produces a PNG of the expected size', () => {
    const png = renderPreview([mesh(box(0, 0, 0, 10, 20, 5))], { size: 120, caption: 'cube' });
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.readUInt32BE(16), 241); // two 120px tiles and a 1px gap
    assert.equal(png.readUInt32BE(20), 241 + 20); // two rows and the caption strip
  });
});

describe('specs', () => {
  const caps = { brep: false, formats: ['stl', '3mf'] };
  const cube = mesh(box(0, 0, 0, 10, 20, 5));
  const part = { bodies: [{ name: 'cube', files: { stl: 'cube.stl' } }], meshes: [cube], caps, kernel: 'OpenSCAD' };

  test('passing and failing checks', () => {
    const results = runChecks({ size: { x: 10, y: 20, z: 5 }, volume: { min: 900, max: 1100 }, bodies: 1, print: { bed: [200, 200, 200], minWall: 1 } }, part);
    assert.deepEqual(
      results.filter((r) => r.status !== 'pass').map((r) => r.name),
      [],
      formatChecks(results),
    );
    const bad = runChecks({ size: { x: 12 }, print: { bed: [5, 5, 5] } }, part);
    assert.deepEqual(
      bad.filter((r) => r.status === 'fail').map((r) => r.name),
      ['size x', 'fits the bed'],
    );
  });

  test('machining checks are skipped on a mesh-only kernel', () => {
    const results = runChecks({ target: 'machining' }, part);
    assert.ok(results.some((r) => r.name === 'exact solid' && r.status === 'skip'));
    assert.ok(results.some((r) => r.name === 'step output' && r.status === 'skip'));
  });
});

describe('kernels', () => {
  test('the registry has the built-in kernels and takes extra ones from settings', () => {
    const reg = kernelRegistry({ cad: { kernels: { onshape: { command: ['onshape-bridge'], label: 'Onshape', formats: ['stl', 'step'] } } } });
    for (const n of ['build123d', 'cadquery', 'smlibquery', 'freecad', 'openscad', 'onshape']) assert.ok(reg.has(n), n);
    assert.equal(reg.get('openscad')!.caps.brep, false);
    assert.equal(reg.get('onshape')!.caps.brep, true);
    assert.ok(reg.get('freecad')!.caps.formats.includes('step'));
    assert.ok(reg.get('build123d')!.caps.formats.includes('step'));
    assert.ok(!reg.get('smlibquery')!.caps.formats.includes('step'));
  });

  test('the kernel is read from the script', () => {
    const dir = tempProject();
    writeFiles(dir, { 'a.scad': 'cube(1);', 'b.py': 'from build123d import *\nresult = Box(1,1,1)\n', 'c.py': 'import smlibquery as sq\n', 'd.py': 'import cadquery as cq\n', 'e.py': 'import FreeCAD as App\nimport Part\n' });
    const reg = kernelRegistry({});
    assert.equal(kernelFromScript(path.join(dir, 'a.scad'), reg), 'openscad');
    assert.equal(kernelFromScript(path.join(dir, 'b.py'), reg), 'build123d');
    assert.equal(kernelFromScript(path.join(dir, 'c.py'), reg), 'smlibquery');
    assert.equal(kernelFromScript(path.join(dir, 'd.py'), reg), 'cadquery');
    assert.equal(kernelFromScript(path.join(dir, 'e.py'), reg), 'freecad');
  });

  test("a script's imports win over the default kernel", async () => {
    const dir = tempProject();
    writeFiles(dir, { 'd.py': 'import cadquery as cq\n' });
    const state = new CadState(() => ({ cad: { kernel: 'build123d' } }));
    assert.equal((await state.pick(path.join(dir, 'd.py'))).name, 'cadquery');
    assert.equal((await state.pick(path.join(dir, 'd.py'), 'smlibquery')).name, 'smlibquery');
  });
});

/** A protocol kernel in Node: answers with its pid, crashes on "crash", never answers on "hang". */
const FAKE_SERVE = `
const readline = require('node:readline');
const fs = require('node:fs');
const marker = '@@COCO_CAD_REPORT@@';
const emit = (r) => process.stdout.write('\\n' + marker + '\\n' + JSON.stringify(r) + '\\n');
if (!process.argv.includes('--serve')) { emit({ ok: true, kernel: 'fake', version: 'once-' + process.pid, bodies: [] }); process.exit(0); }
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  const text = fs.readFileSync(req.script, 'utf8');
  if (text.includes('crash')) process.exit(3);
  if (text.includes('hang')) return;
  console.log('printed by the script');
  emit({ ok: true, kernel: 'fake', version: String(process.pid), bodies: [], warnings: [] });
});
`;

describe('kernel worker', () => {
  function fake(dir: string): ProtocolKernel {
    writeFiles(dir, { 'fake.cjs': FAKE_SERVE, 'ok.py': 'fine', 'crash.py': 'crash', 'hang.py': 'hang' });
    const caps = { brep: true, formats: ['stl'] };
    return new ProtocolKernel('fake', 'Fake', 'python', '.py', caps, '', [process.execPath, path.join(dir, 'fake.cjs')], true);
  }

  test('one process serves many builds and is replaced when it crashes or hangs', async () => {
    const dir = tempProject();
    const k = fake(dir);
    const req = (name: string, timeoutMs = 10_000) => k.build({ script: path.join(dir, name), outDir: path.join(dir, 'out'), formats: ['stl'], timeoutMs });
    try {
      const a = await req('ok.py');
      const b = await req('ok.py');
      assert.equal(a.ok, true);
      assert.equal(a.output, 'printed by the script');
      assert.equal(a.version, b.version, 'the same process answered both');

      const crashed = await req('crash.py');
      assert.equal(crashed.ok, false);
      assert.equal(crashed.error?.type, 'KernelFailed');
      assert.match(crashed.error!.message, /exited \(code 3\)/);
      const c = await req('ok.py');
      assert.equal(c.ok, true);
      assert.notEqual(c.version, a.version, 'a new process after the crash');

      const hung = await req('hang.py', 300);
      assert.equal(hung.error?.type, 'Timeout');
      const d = await req('ok.py');
      assert.equal(d.ok, true);
      assert.notEqual(d.version, c.version);

      const [e, f] = await Promise.all([req('ok.py'), req('ok.py')]);
      assert.equal(e.ok && f.ok, true, 'requests made together are answered in turn');
    } finally {
      k.dispose();
    }
  });

  test('a missing interpreter fails at once with a hint', async () => {
    const dir = tempProject();
    writeFiles(dir, { 'ok.py': 'from build123d import *\n' });
    const k = kernelRegistry({ cad: { python: path.join(dir, 'no-such-python') } }).get('build123d')!;
    const started = Date.now();
    const r = await k.build({ script: path.join(dir, 'ok.py'), outDir: path.join(dir, 'out'), formats: ['stl'], timeoutMs: 20_000 });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(r.error?.type, 'KernelFailed');
    assert.match(r.error!.message, /was not found\. Set the Python/);
  });

  test('without serve each build is its own process', async () => {
    const dir = tempProject();
    writeFiles(dir, { 'fake.cjs': FAKE_SERVE, 'ok.py': 'fine' });
    const k = new ProtocolKernel('fake', 'Fake', 'python', '.py', { brep: true, formats: ['stl'] }, '', [process.execPath, path.join(dir, 'fake.cjs')]);
    const r = await k.build({ script: path.join(dir, 'ok.py'), outDir: path.join(dir, 'out'), formats: ['stl'] });
    assert.match(r.version ?? '', /^once-/);
  });
});

// ------------------------------------------------------------------ real kernels

const HAS_OPENSCAD = spawnSync('openscad', ['--version'], { encoding: 'utf8' }).status === 0;
const PYTHON = process.env.COCO_TEST_PYTHON;
const hasPython = (mod: string) => Boolean(PYTHON) && spawnSync(PYTHON!, ['-I', '-c', `import ${mod}`]).status === 0;

function ctxFor(dir: string, vision = false): ToolContext {
  const session = new SessionState({ cwd: dir, settings: {} });
  session.vision = vision;
  return { cwd: dir, signal: new AbortController().signal, settings: {}, session, toolCallId: 't', depth: 0 };
}

function tool(tools: Tool[], name: string): Tool {
  return tools.find((t) => t.name === name)!;
}

const PLATE_SCAD = `$fn = 96;
w = 60; d = 40; t = 8; hole = 6;
difference() {
  translate([-w/2, -d/2, 0]) cube([w, d, t]);
  for (x = [-20, 20], y = [-10, 10]) translate([x, y, -1]) cylinder(h = t + 2, d = hole);
}
`;

describe('OpenSCAD kernel', { skip: !HAS_OPENSCAD && 'openscad is not installed' }, () => {
  test('builds, measures, renders, checks and reports errors with the line', async () => {
    const dir = tempProject();
    writeFiles(dir, {
      'plate.scad': PLATE_SCAD,
      'plate.spec.json': JSON.stringify({ target: 'print', size: { x: 60, y: 40, z: 8, tolerance: 0.05 }, holes: [{ diameter: 6, count: 4, tolerance: 0.05 }], print: { bed: [220, 220, 250], minWall: 2 } }),
      'broken.scad': 'cube([1, 2, 3]);\ncube([1,;\n',
    });
    const state = new CadState(() => ({}));
    const tools = cadTools(state);
    const ctx = ctxFor(dir);
    const run = await tool(tools, 'CadRun').execute({ path: 'plate.scad' }, ctx);
    assert.ok(!run.isError, run.content);
    assert.match(run.content, /size 60 x 40 x 8 mm/);
    assert.equal(tool(tools, 'CadRun').permission!({ path: 'plate.scad' }, ctx), null, 'OpenSCAD builds need no approval');

    const check = await tool(tools, 'CadCheck').execute({ spec: 'plate.spec.json' }, ctx);
    assert.ok(!check.isError, check.content);
    assert.match(check.content, /All \d+ checks passed/);

    const render = await tool(tools, 'CadRender').execute({}, ctx);
    assert.match(render.content, /4 round holes/);
    assert.ok(fs.existsSync(path.join(dir, '.coco', 'cad', 'plate', 'preview.png')));
    const seen = await tool(tools, 'CadRender').execute({}, ctxFor(dir, true));
    assert.equal(seen.images?.[0]?.mediaType, 'image/png');

    const section = await tool(tools, 'CadInspect').execute({ what: 'section', axis: 'z' }, ctx);
    assert.equal((section.content.match(/round, ⌀(5\.99\d|6)\)/g) ?? []).length, 4, section.content);

    const step = await tool(tools, 'CadExport').execute({ format: 'step' }, ctx);
    assert.ok(step.isError);
    assert.match(step.content, /cannot write step/);
    const stl = await tool(tools, 'CadExport').execute({ format: 'stl', to: 'out/plate.stl' }, ctx);
    assert.ok(!stl.isError, stl.content);
    assert.ok(fs.existsSync(path.join(dir, 'out', 'plate.stl')));

    const broken = await tool(tools, 'CadRun').execute({ path: 'broken.scad' }, ctx);
    assert.ok(broken.isError);
    assert.match(broken.content, /line 2/i);
  });

  test('the kernel reports its version', async () => {
    const status = await new OpenScadKernel().detect();
    assert.equal(status.available, true);
  });
});

const PLATE_B123D = `from build123d import *
w, d, t, hole = 60, 40, 8, 6
with BuildPart() as p:
    Box(w, d, t)
    with Locations((0, 0, t / 2)):
        with GridLocations(40, 20, 2, 2):
            Hole(radius=hole / 2)
result = p.part
`;

describe('build123d kernel', { skip: !hasPython('build123d') && 'set COCO_TEST_PYTHON to a Python with build123d' }, () => {
  test('builds exact solids and exports STEP', async () => {
    const dir = tempProject();
    writeFiles(dir, { 'plate.py': PLATE_B123D, 'plate.spec.json': JSON.stringify({ target: ['print', 'machining'], size: { x: 60, y: 40, z: 8 }, holes: [{ diameter: 6, count: 4 }], machining: { formats: ['step'] } }) });
    const state = new CadState(() => ({ cad: { python: PYTHON } }));
    const tools = cadTools(state);
    const ctx = ctxFor(dir);
    const run = await tool(tools, 'CadRun').execute({ path: 'plate.py', formats: ['step'] }, ctx);
    assert.ok(!run.isError, run.content);
    assert.match(run.content, /build123d/);
    assert.match(run.content, /volume 18295\.2/);
    const check = await tool(tools, 'CadCheck').execute({ spec: 'plate.spec.json' }, ctx);
    assert.ok(!check.isError, check.content);
    const step = await tool(tools, 'CadExport').execute({ format: 'step', to: 'plate.step' }, ctx);
    assert.ok(!step.isError, step.content);
    assert.match(fs.readFileSync(path.join(dir, 'plate.step'), 'utf8').slice(0, 200), /ISO-10303/);
  });

  test('a script error points at the line', async () => {
    const dir = tempProject();
    writeFiles(dir, { 'bad.py': 'from build123d import *\nx = Box(1, 1, 1)\ny = x.no_such_method()\n' });
    const tools = cadTools(new CadState(() => ({ cad: { python: PYTHON } })));
    const res = await tool(tools, 'CadRun').execute({ path: 'bad.py' }, ctxFor(dir));
    assert.ok(res.isError);
    assert.match(res.content, /AttributeError/);
    assert.match(res.content, />\s+3\s+y = x.no_such_method/);
  });
});

describe('smlibquery kernel', { skip: !hasPython('smlibquery') && 'set COCO_TEST_PYTHON to a Python with smlibquery' }, () => {
  test('builds on SMLib and reports that it cannot write STEP', async () => {
    const dir = tempProject();
    writeFiles(dir, { 'plate.py': 'import smlibquery as sq\nresult = sq.Workplane("XY").box(60, 40, 8).faces(">Z").workplane().hole(6)\n' });
    const tools = cadTools(new CadState(() => ({ cad: { python: PYTHON } })));
    const ctx = ctxFor(dir);
    const run = await tool(tools, 'CadRun').execute({ path: 'plate.py', formats: ['step'] }, ctx);
    assert.ok(!run.isError, run.content);
    assert.match(run.content, /smlibquery/);
    assert.match(run.content, /cannot export step/);
    const section = await tool(tools, 'CadInspect').execute({ what: 'section' }, ctx);
    assert.match(section.content, /round, ⌀(5\.99\d|6)\)/);
  });
});

// ------------------------------------------------------------------ end to end

const CLI = fileURLToPath(new URL('../bin/coco.js', import.meta.url));
let servers: MockServer[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
});

function coco(dir: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, COCO_CONFIG_DIR: path.join(dir, '.coco-home'), CLAUDE_CONFIG_DIR: path.join(dir, '.claude-home'), NO_COLOR: '1', OLLAMA_HOST: '127.0.0.1:1' };
    for (const key of ['COCO_MODEL', 'COCO_PROVIDER', 'COCO_BASE_URL', 'COCO_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete env[key];
    const child = spawn('node', [CLI, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`coco timed out.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 60_000);
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('coco --cad', { skip: !HAS_OPENSCAD && 'openscad is not installed' }, () => {
  test('a model writes a part, builds it and checks it against the spec', async () => {
    const server = await startMockServer([
      { toolCalls: [{ name: 'Write', arguments: { file_path: 'plate.scad', content: PLATE_SCAD } }] },
      { toolCalls: [{ name: 'Write', arguments: { file_path: 'plate.spec.json', content: JSON.stringify({ size: { x: 60, y: 40, z: 8 }, holes: [{ diameter: 6, count: 4 }] }) } }] },
      { toolCalls: [{ name: 'CadRun', arguments: { path: 'plate.scad' } }] },
      { toolCalls: [{ name: 'CadCheck', arguments: { spec: 'plate.spec.json' } }] },
      { text: 'Made a 60 x 40 x 8 mm plate with four 6 mm holes; all checks pass.' },
    ]);
    servers.push(server);
    const dir = tempProject();
    const res = await coco(dir, ['-p', 'make a mounting plate', '--cad', '--kernel', 'openscad', '--permission-mode', 'acceptEdits', '--base-url', server.url, '--model', 'mock-model']);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /all checks pass/);
    const system = server.requests[0]!.body.messages[0].content as string;
    assert.match(system, /You are coco, a CAD agent/);
    assert.match(system, /Active kernel: OpenSCAD/);
    const tools = (server.requests[0]!.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
    for (const name of ['CadRun', 'CadRender', 'CadInspect', 'CadCheck', 'CadExport']) assert.ok(tools.includes(name), name);
    const checkResult = (server.requests[4]!.body.messages as { role: string; content: string }[]).filter((m) => m.role === 'tool').at(-1)!;
    assert.match(checkResult.content, /All \d+ checks passed/);
  });
});

const CQ_PYTHON = process.env.COCO_TEST_CADQUERY_PYTHON;
const hasCadQuery = Boolean(CQ_PYTHON) && spawnSync(CQ_PYTHON!, ['-I', '-c', 'import cadquery']).status === 0;

describe('CadQuery kernel in its own Python', { skip: !hasCadQuery && 'set COCO_TEST_CADQUERY_PYTHON to a Python with cadquery' }, () => {
  test('the per-kernel python setting is used, and STEP comes out', async () => {
    const dir = tempProject();
    writeFiles(dir, {
      'plate.py': 'import cadquery as cq\nresult = cq.Workplane("XY").box(60, 40, 8).faces(">Z").workplane().rarray(40, 20, 2, 2).hole(6)\nshow_object(result, name="plate")\n',
      'plate.spec.json': JSON.stringify({ target: 'machining', size: { x: 60, y: 40, z: 8 }, holes: [{ diameter: 6, count: 4 }] }),
    });
    // The shared python has no cadquery (or none at all); only the per-kernel one does.
    const settings = { cad: { python: '/nonexistent/python', kernels: { cadquery: { python: CQ_PYTHON } } } };
    const state = new CadState(() => settings);
    const tools = cadTools(state);
    const ctx = ctxFor(dir);
    const run = await tool(tools, 'CadRun').execute({ path: 'plate.py', formats: ['step'] }, ctx);
    assert.ok(!run.isError, run.content);
    assert.match(run.content, /CadQuery 2\./);
    assert.match(run.content, /- plate: size 60 x 40 x 8 mm/);
    const check = await tool(tools, 'CadCheck').execute({ spec: 'plate.spec.json' }, ctx);
    assert.ok(!check.isError, check.content);
    const step = await tool(tools, 'CadExport').execute({ format: 'step', to: 'plate.step' }, ctx);
    assert.ok(!step.isError, step.content);
    assert.match(fs.readFileSync(path.join(dir, 'plate.step'), 'utf8').slice(0, 200), /ISO-10303/);
  });
});

const FC_PYTHON = process.env.COCO_TEST_FREECAD_PYTHON;
const hasFreeCad = Boolean(FC_PYTHON) && spawnSync(FC_PYTHON!, ['-I', path.resolve('drivers/coco_cad_driver.py'), '--kernel', 'freecad', '--detect'], { encoding: 'utf8' }).stdout?.includes('"ok": true');

describe('FreeCAD kernel', { skip: !hasFreeCad && 'set COCO_TEST_FREECAD_PYTHON to FreeCAD\'s Python' }, () => {
  test('builds with the Part workbench and exports STEP', async () => {
    const dir = tempProject();
    writeFiles(dir, {
      'plate.py': 'import FreeCAD as App\nimport Part\nplate = Part.makeBox(60, 40, 8, App.Vector(-30, -20, 0))\nfor x in (-20, 20):\n    for y in (-10, 10):\n        plate = plate.cut(Part.makeCylinder(3, 8, App.Vector(x, y, 0)))\nresult = plate\n',
      'plate.spec.json': JSON.stringify({ target: ['print', 'machining'], size: { x: 60, y: 40, z: 8 }, holes: [{ diameter: 6, count: 4 }] }),
    });
    const state = new CadState(() => ({ cad: { kernels: { freecad: { python: FC_PYTHON } } } }));
    try {
      const tools = cadTools(state);
      const ctx = ctxFor(dir);
      const run = await tool(tools, 'CadRun').execute({ path: 'plate.py', formats: ['step'] }, ctx);
      assert.ok(!run.isError, run.content);
      assert.match(run.content, /FreeCAD 1\./);
      assert.match(run.content, /volume 18295\.2/);
      const check = await tool(tools, 'CadCheck').execute({ spec: 'plate.spec.json' }, ctx);
      assert.ok(!check.isError, check.content);
    } finally {
      state.dispose();
    }
  });
});

describe('coco doctor --cad', () => {
  test('lists the kernels even when no model is set up', async () => {
    const dir = tempProject();
    writeFiles(dir, { '.coco/settings.json': JSON.stringify({ cad: { python: path.join(dir, 'no-python') } }) });
    const res = await coco(dir, ['doctor', '--cad']);
    assert.match(res.stdout, /CAD kernels/);
    assert.match(res.stdout, /build123d: .*was not found|build123d: /);
    assert.match(res.stdout, /to add it: pip install build123d/);
    if (HAS_OPENSCAD) assert.match(res.stdout, /✓ OpenSCAD/);
  });
});

// ------------------------------------------------------------------ parameters and the live viewer

describe('script parameters', () => {
  test('top-level numbers, tuples and range comments become parameters', () => {
    const py = 'from build123d import *\nwidth = 80  # [40:160]\nw, d = 60, 40.5\nhole = 5.5  # [3:0.5:12] bolt size\n_private = 3\n  indented = 4\nname = "x"\nresult = Box(width, d, 1)\n';
    const ps = extractParams(py, 'python');
    assert.deepEqual(ps.map((p) => p.name), ['width', 'w', 'd', 'hole']);
    assert.deepEqual([ps[0]!.min, ps[0]!.max], [40, 160]);
    assert.deepEqual([ps[3]!.min, ps[3]!.step, ps[3]!.max, ps[3]!.note], [3, 0.5, 12, 'bolt size']);
    assert.equal(ps[2]!.value, 40.5);
    const scad = extractParams('w = 60; // [10:200]\n$fn = 64;\nt = 2.4;\ncube([w, 10, t]);\n', 'openscad');
    assert.deepEqual(scad.map((p) => [p.name, p.value]), [['w', 60], ['t', 2.4]]);
  });

  test('values are written back in place, comments and other text untouched', () => {
    const py = 'width = 80  # [40:160]\nw, d = 60, 40\nresult = 1\n';
    assert.equal(applyParams(py, { width: 120, d: 45.5 }, 'python'), 'width = 120  # [40:160]\nw, d = 60, 45.5\nresult = 1\n');
    assert.equal(applyParams('t = 2; // thick\n', { t: 3 }, 'openscad'), 't = 3; // thick\n');
  });
});

describe('live viewer', () => {
  /** A kernel that "builds" a box whose size is its params, so a rebuild is visible without CAD software. */
  const BOX_KERNEL = `
const fs = require('node:fs'); const path = require('node:path');
const a = process.argv; const get = (k) => a[a.indexOf(k) + 1];
const p = a.includes('--params') ? JSON.parse(get('--params')) : {};
const text = fs.readFileSync(get('--script'), 'utf8');
const num = (n, d) => p[n] ?? Number((new RegExp('^' + n + ' = ([\\\\d.]+)', 'm').exec(text) || [])[1] ?? d);
const [x, y, z] = [num('w', 10), num('d', 10), num('h', 10)];
const q = [[0,0,0],[x,0,0],[x,y,0],[0,y,0],[0,0,z],[x,0,z],[x,y,z],[0,y,z]];
const quads = [[0,3,2,1],[4,5,6,7],[0,1,5,4],[2,3,7,6],[1,2,6,5],[3,0,4,7]];
const buf = Buffer.alloc(84 + 12 * 50); buf.writeUInt32LE(12, 80); let o = 84;
for (const [i,j,k,l] of quads) for (const t of [[i,j,k],[i,k,l]]) { o += 12; for (const v of t) for (const c of q[v]) { buf.writeFloatLE(c, o); o += 4; } o += 2; }
const out = get('--out'); fs.mkdirSync(out, { recursive: true }); const stl = path.join(out, 'box.stl'); fs.writeFileSync(stl, buf);
process.stdout.write('\\n@@COCO_CAD_REPORT@@\\n' + JSON.stringify({ ok: true, kernel: 'box', bodies: [{ name: 'box', files: { stl } }], warnings: [] }) + '\\n');
`;

  async function setup() {
    const dir = tempProject();
    writeFiles(dir, { 'box.cjs': BOX_KERNEL, 'part.py': 'w = 20  # [5:100]\nd = 10\nh = 5\n', 'part.spec.json': JSON.stringify({ size: { x: 20 } }) });
    const settings = { cad: { kernel: 'box', kernels: { box: { command: [process.execPath, path.join(dir, 'box.cjs')], formats: ['stl'] } } } };
    const state = new CadState(() => settings);
    const tools = cadTools(state);
    const ctx = ctxFor(dir);
    const run = await tool(tools, 'CadRun').execute({ path: 'part.py' }, ctx);
    assert.ok(!run.isError, run.content);
    await tool(tools, 'CadCheck').execute({ spec: 'part.spec.json' }, ctx);
    const viewer = new LiveViewer(state, dir);
    const url = new URL(await viewer.start());
    const call = (p: string, init?: RequestInit) => fetch(`${url.origin}${p}${p.includes('?') ? '&' : '?'}t=${url.searchParams.get('t')}`, init);
    return { dir, state, viewer, url, call };
  }

  test('serves the build, rebuilds from sliders, re-runs the checks, and saves to the script', async () => {
    const { dir, state, viewer, call } = await setup();
    try {
      const page = await call('/');
      assert.match(await page.text(), /live view/);
      const s = (await (await call('/api/state')).json()) as ViewerState;
      assert.deepEqual(s.bodies[0]!.size, [20, 10, 5]);
      assert.deepEqual(s.params.map((p) => [p.name, p.current, p.min, p.max]), [['w', 20, 5, 100], ['d', 10, 1, 30], ['h', 5, 1, 15]]);
      assert.equal(s.checks?.[0]?.status, 'pass');
      assert.equal((await call('/api/file/0/stl')).status, 200);
      assert.equal((await call('/api/file/0/step')).status, 404);

      const seen: number[] = [];
      state.onBuild((last) => seen.push(last.meshes.length));
      const r = await call('/api/rebuild', { method: 'POST', body: JSON.stringify({ values: { w: 42 } }) });
      const after = (await r.json()) as ViewerState;
      assert.equal(r.status, 200);
      assert.deepEqual(after.bodies[0]!.size, [42, 10, 5]);
      assert.equal(after.by, 'viewer');
      assert.equal(after.checks?.find((c) => c.name === 'size x')?.status, 'fail');
      assert.deepEqual(seen, [1], 'listeners hear about viewer rebuilds');

      assert.equal((await call('/api/save', { method: 'POST', body: JSON.stringify({ values: { w: 42 } }) })).status, 200);
      assert.equal(fs.readFileSync(path.join(dir, 'part.py'), 'utf8'), 'w = 42  # [5:100]\nd = 10\nh = 5\n');
      assert.equal(state.unchanged(), true, 'saving keeps the script approved');

      assert.equal((await call('/api/rebuild', { method: 'POST', body: '{"values":{"w":"rm -rf"}}' })).status, 400);
      const sliced = await call('/api/slice', { method: 'POST' });
      assert.ok([200, 404].includes(sliced.status), 'opens the slicer, or says none was found');
      assert.ok(fs.existsSync(path.join(dir, '.coco', 'cad', 'part', 'part.3mf')));
    } finally {
      viewer.close();
    }
  });

  test('serves a colour map on refined geometry, and drops it when the part is rebuilt', async () => {
    const { state, viewer, call } = await setup();
    try {
      assert.equal(await (await call('/api/overlay')).json(), null);
      const painted = paintField(state.last!.meshes, (p) => p[0]);
      state.setOverlay({ label: 'x', unit: 'mm', values: painted.values, geometry: painted.geometry, min: 0, max: 20, scale: 'sequential', forBuild: state.last!.meshes });
      const o = (await (await call('/api/overlay')).json()) as { label: string; bodies: { values: string; geometry: string }[] };
      assert.equal(o.label, 'x');
      const g = Buffer.from(o.bodies[0]!.geometry, 'base64'), v = Buffer.from(o.bodies[0]!.values, 'base64');
      assert.equal(g.length, v.length * 3);
      assert.ok(g.length / 36 > 12, 'more triangles than the 12 of the box');
      await call('/api/rebuild', { method: 'POST', body: JSON.stringify({ values: { w: 30 } }) });
      assert.equal(await (await call('/api/overlay')).json(), null, 'a rebuild drops the stale map');
    } finally {
      viewer.close();
    }
  });

  test('refuses to rebuild a script that changed since the approved build, and strangers', async () => {
    const { dir, viewer, url, call } = await setup();
    try {
      fs.appendFileSync(path.join(dir, 'part.py'), 'import os  # not approved\n');
      const r = await call('/api/rebuild', { method: 'POST', body: JSON.stringify({ values: { w: 30 } }) });
      assert.equal(r.status, 409);
      assert.match(((await r.json()) as { error: string }).error, /changed since it was last built/);
      assert.equal((await fetch(`${url.origin}/api/state?t=wrong`)).status, 403);
      const foreignOrigin = await call('/api/rebuild', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{"values":{"w":1}}' });
      assert.equal(foreignOrigin.status, 403);
    } finally {
      viewer.close();
    }
  });
});

describe('opencad', () => {
  test('is coco under its own name, in CAD mode', async () => {
    const dir = tempProject();
    const res = await new Promise<{ stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/opencad.js', import.meta.url)), 'doctor'], {
        cwd: dir,
        env: { ...process.env, COCO_CONFIG_DIR: path.join(dir, 'home'), NO_COLOR: '1', OLLAMA_HOST: '127.0.0.1:1', ANTHROPIC_API_KEY: '' },
      });
      let stdout = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d));
      child.on('close', () => resolve({ stdout }));
    });
    assert.match(res.stdout, /^opencad doctor/);
    assert.match(res.stdout, /CAD kernels/, 'CAD mode without --cad');
  });
});

const SMLIBPY_PYTHON = process.env.COCO_TEST_SMLIBPY_PYTHON;
const hasSmlibpy = Boolean(SMLIBPY_PYTHON) && spawnSync(SMLIBPY_PYTHON!, ['-I', '-c', 'import smlibpy']).status === 0;

describe('smlibpy kernel', { skip: !hasSmlibpy && 'set COCO_TEST_SMLIBPY_PYTHON to a Python with smlibpy' }, () => {
  test('builds on SMLib, exports STEP, and its show() is captured', async () => {
    const dir = tempProject();
    writeFiles(dir, {
      'plate.py': 'from smlibpy import *\nplate = Box(60, 40, 8)\nplate -= GridLocations(40, 20, 2, 2) * Cylinder(3, 8)\nshow(plate)\n',
      'plate.spec.json': JSON.stringify({ target: ['print', 'machining'], size: { x: 60, y: 40, z: 8 }, holes: [{ diameter: 6, count: 4 }] }),
    });
    const state = new CadState(() => ({ cad: { kernels: { smlibpy: { python: SMLIBPY_PYTHON } } } }));
    try {
      const tools = cadTools(state);
      const ctx = ctxFor(dir);
      const run = await tool(tools, 'CadRun').execute({ path: 'plate.py', formats: ['step'] }, ctx);
      assert.ok(!run.isError, run.content);
      assert.match(run.content, /smlibpy \(SMLib\) 0\./);
      assert.match(run.content, /volume 18295\.2/);
      assert.match(run.content, /\.step/);
      const check = await tool(tools, 'CadCheck').execute({ spec: 'plate.spec.json' }, ctx);
      assert.ok(!check.isError, check.content);
    } finally {
      state.dispose();
    }
  });
});

describe('3MF', () => {
  test('is a valid zip whose model holds the welded mesh in millimetres', async () => {
    const { threeMf } = await import('../src/cad/threemf.ts');
    const buf = threeMf([{ name: 'cube <1>', mesh: mesh(box(0, 0, 0, 10, 20, 5)) }]);
    const dir = tempProject();
    fs.writeFileSync(path.join(dir, 'c.3mf'), buf);
    const unzip = spawnSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(",".join(z.namelist())); print(z.read("3D/3dmodel.model").decode())', path.join(dir, 'c.3mf')], { encoding: 'utf8' });
    assert.equal(unzip.status, 0, unzip.stderr);
    const [names, xml] = [unzip.stdout.split('\n')[0], unzip.stdout];
    assert.equal(names, '[Content_Types].xml,_rels/.rels,3D/3dmodel.model');
    assert.match(xml, /unit="millimeter"/);
    assert.match(xml, /name="cube &lt;1&gt;"/);
    assert.equal((xml.match(/<vertex /g) ?? []).length, 8, 'corners welded');
    assert.equal((xml.match(/<triangle /g) ?? []).length, 12);
  });

  test('every kernel offers it: made from the mesh when the kernel cannot write it', async () => {
    const dir = tempProject();
    writeFiles(dir, { 'box.cjs': `
const fs = require('node:fs'); const path = require('node:path'); const a = process.argv; const get = (k) => a[a.indexOf(k) + 1];
const out = get('--out'); fs.mkdirSync(out, { recursive: true }); const stl = path.join(out, 'b.stl');
fs.writeFileSync(stl, 'solid b\\n' + [[0,0,0],[1,0,0],[0,1,0]].map(() => '').join('') + 'facet normal 0 0 1\\nouter loop\\nvertex 0 0 0\\nvertex 1 0 0\\nvertex 0 1 0\\nendloop\\nendfacet\\nendsolid b\\n');
const warnings = get('--formats').includes('3mf') ? ['box cannot export 3mf.'] : [];
process.stdout.write('\\n@@COCO_CAD_REPORT@@\\n' + JSON.stringify({ ok: true, kernel: 'box', bodies: [{ name: 'b', files: { stl } }], warnings }) + '\\n');
`, 'p.py': 'x = 1\n' });
    const state = new CadState(() => ({ cad: { kernel: 'box', kernels: { box: { command: [process.execPath, path.join(dir, 'box.cjs')] } } } }));
    const tools = cadTools(state);
    const ctx = ctxFor(dir);
    assert.ok(state.registry().get('box')!.caps.formats.includes('3mf'));
    const run = await tool(tools, 'CadRun').execute({ path: 'p.py', formats: ['3mf'] }, ctx);
    assert.ok(!run.isError, run.content);
    assert.doesNotMatch(run.content, /cannot export 3mf/);
    assert.match(run.content, /b\.3mf/);
    // and on export after a build without it
    await tool(tools, 'CadRun').execute({ path: 'p.py' }, ctx);
    const exp = await tool(tools, 'CadExport').execute({ format: '3mf', to: 'out.3mf' }, ctx);
    assert.ok(!exp.isError, exp.content);
    assert.ok(fs.existsSync(path.join(dir, 'out.3mf')));
  });
});

describe('slicer hand-off', () => {
  test('writes one 3MF of the build and opens it with the slicer from settings', async () => {
    const { findSlicers, openInSlicer, writeBuild3mf } = await import('../src/cad/slicer.ts');
    const dir = tempProject();
    writeFiles(dir, { 'record.cjs': "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'opened.txt'), process.argv.slice(2).join('\\n'));\n" });
    const slicers = findSlicers({ slicer: [process.execPath, path.join(dir, 'record.cjs'), '--arrange'] });
    assert.equal(slicers[0]!.command[0], process.execPath, 'the configured slicer comes first');
    const stl = path.join(dir, 'out', 'a.stl');
    fs.mkdirSync(path.dirname(stl), { recursive: true });
    fs.writeFileSync(stl, binaryStl(mesh(box(0, 0, 0, 10, 10, 10))));
    const last = { script: path.join(dir, 'part.py'), outDir: path.join(dir, 'out'), meshes: [mesh(box(0, 0, 0, 10, 10, 10))], report: { bodies: [{ name: 'a', files: { stl } }] } } as unknown as Parameters<typeof writeBuild3mf>[0];
    const file = writeBuild3mf(last);
    assert.equal(path.basename(file), 'part.3mf');
    assert.equal((await openInSlicer(slicers[0]!, file)).ok, true);
    for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, 'opened.txt')); i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'opened.txt'), 'utf8').split('\n'), ['--arrange', file]);
    assert.equal((await openInSlicer({ name: 'x', command: [path.join(dir, 'no-such-slicer')] }, file)).ok, false);
  });
});

// ------------------------------------------------------------------ opencad bench

describe('opencad bench', () => {
  // Every task is checked by `opencad bench --oracle` (test/bench.test.ts runs a few); this one goes
  // through CadRun and the build record the agent runs leave behind.
  test('a reference solution built with CadRun passes its task', { skip: !hasPython('build123d') && 'set COCO_TEST_PYTHON to a Python with build123d' }, async () => {
    const { benchTasks, lastBuild, scoreBuild } = await import('../src/cad/bench.ts');
    for (const task of benchTasks().filter((t) => ['plate', 'nema17', 'box-lid'].includes(t.id))) {
      const dir = tempProject();
      fs.copyFileSync(path.resolve('bench/reference', `${task.id}.py`), path.join(dir, `${task.id}.py`));
      const state = new CadState(() => ({ cad: { python: PYTHON } }));
      try {
        const run = await tool(cadTools(state), 'CadRun').execute({ path: `${task.id}.py`, formats: ['step'] }, ctxFor(dir));
        assert.ok(!run.isError, `${task.id}: ${run.content}`);
        const bad = scoreBuild(lastBuild(dir)!, task.spec).filter((c) => c.status !== 'pass');
        assert.deepEqual(bad, [], task.id);
      } finally {
        state.dispose();
      }
    }
  });

  test('a mesh kernel does not pass a task that needs STEP', async () => {
    const { formatBench } = await import('../src/cad/bench.ts');
    const table = formatBench([{ id: 'nema17', passed: false, checks: [{ name: 'step output', status: 'skip', detail: '' }], seconds: 3, turns: 4, inputTokens: 10, outputTokens: 5 }], 'm');
    assert.match(table, /0\/1 parts pass/);
    assert.match(table, /step output \(not possible with this kernel\)/);
  });

  test('runs the agent on a task and scores its build itself', { skip: !HAS_OPENSCAD && 'openscad is not installed' }, async () => {
    const SPACER = '$fn = 128;\ndifference() {\n  cylinder(h = 10, d = 12);\n  translate([0, 0, -1]) cylinder(h = 12, d = 5.2);\n}\n';
    const server = await startMockServer([
      { toolCalls: [{ name: 'Write', arguments: { file_path: 'spacer.scad', content: SPACER } }] },
      { toolCalls: [{ name: 'CadRun', arguments: { path: 'spacer.scad' } }] },
      { toolCalls: [{ name: 'CadCheck', arguments: { spec: 'task.spec.json' } }] },
      { text: 'Done: all checks pass.' },
    ]);
    servers.push(server);
    const dir = tempProject();
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, COCO_CONFIG_DIR: path.join(dir, 'home'), NO_COLOR: '1', OLLAMA_HOST: '127.0.0.1:1' };
      delete env.ANTHROPIC_API_KEY;
      const child = spawn(process.execPath, [CLI, 'bench', '--tasks', 'spacer', '--kernel', 'openscad', '--base-url', server.url, '--model', 'mock-model', '--out', path.join(dir, 'r.json')], { cwd: dir, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d));
      child.stderr.on('data', (d: Buffer) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /1\/1 parts pass/);
    assert.match(res.stdout, /\| spacer \| simple \| pass \| 4 \|/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'r.json'), 'utf8'));
    assert.equal(saved.results[0].kernel, 'openscad');
    assert.ok(saved.results[0].checks.length >= 4);
  });

  test('an unknown task is refused', async () => {
    const { runBench } = await import('../src/cad/bench.ts');
    await assert.rejects(runBench({ agentArgs: [], tasks: ['nope'] }), /Unknown task: nope/);
  });
});
