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
import { kernelRegistry, OpenScadKernel } from '../src/cad/kernel.ts';
import { meshFromStl, meshProperties, overhangs, section, wallThickness, type Mesh } from '../src/cad/mesh.ts';
import { renderPreview } from '../src/cad/render.ts';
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
    const reg = kernelRegistry({ cad: { kernels: { freecad: { command: ['freecad-bridge'], label: 'FreeCAD', formats: ['stl', 'step'] } } } });
    for (const n of ['build123d', 'cadquery', 'smlibquery', 'openscad', 'freecad']) assert.ok(reg.has(n), n);
    assert.equal(reg.get('openscad')!.caps.brep, false);
    assert.equal(reg.get('freecad')!.caps.brep, true);
    assert.ok(reg.get('build123d')!.caps.formats.includes('step'));
    assert.ok(!reg.get('smlibquery')!.caps.formats.includes('step'));
  });

  test('the kernel is read from the script', () => {
    const dir = tempProject();
    writeFiles(dir, { 'a.scad': 'cube(1);', 'b.py': 'from build123d import *\nresult = Box(1,1,1)\n', 'c.py': 'import smlibquery as sq\n', 'd.py': 'import cadquery as cq\n' });
    const reg = kernelRegistry({});
    assert.equal(kernelFromScript(path.join(dir, 'a.scad'), reg), 'openscad');
    assert.equal(kernelFromScript(path.join(dir, 'b.py'), reg), 'build123d');
    assert.equal(kernelFromScript(path.join(dir, 'c.py'), reg), 'smlibquery');
    assert.equal(kernelFromScript(path.join(dir, 'd.py'), reg), 'cadquery');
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
