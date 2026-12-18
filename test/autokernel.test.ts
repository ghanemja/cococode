/**
 * Kernel auto mode (src/cad/autokernel.ts): the kernel a task needs, from its words.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { chooseKernel, kernelNote, taskNeeds } from '../src/cad/autokernel.ts';
import type { Kernel } from '../src/cad/kernel.ts';

const k = (name: string, brep: boolean, formats: string[]): Kernel => ({ name, label: name, language: name === 'openscad' ? 'openscad' : 'python', extension: name === 'openscad' ? '.scad' : '.py', caps: { brep, formats }, guide: `${name} guide` }) as unknown as Kernel;
const B = k('build123d', true, ['stl', 'step', '3mf']);
const C = k('cadquery', true, ['stl', 'step', 'svg']);
const F = k('freecad', true, ['stl', 'step', 'iges']);
const S = k('openscad', false, ['stl', '3mf']);
const Q = k('smlibquery', true, ['stl', '3mf', 'usda']);
const P = k('smlibpy', true, ['stl', 'step']);
const ALL = [B, C, F, S, Q, P];
const pick = (task: string, list = ALL) => chooseKernel(task, list)!.kernel.name;

describe('kernel auto mode', () => {
  test('each kind of task gets the kernel suited to it', () => {
    assert.equal(pick('a Raspberry Pi 4 case to 3D print'), 'build123d');
    assert.equal(pick('a sheet metal bracket, 2 mm aluminium, bend radius 2 mm, with a flat pattern'), 'freecad');
    assert.equal(pick('a NACA 2412 wing for a 1 m plane'), 'build123d');
    assert.equal(pick('a class-A freeform NURBS surface for a mouse shell'), 'smlibpy');
    assert.equal(pick('export the robot gripper as USD for Isaac Sim'), 'smlibquery');
    assert.equal(pick('a customizer for thingiverse, as an OpenSCAD file'), 'openscad');
    assert.equal(pick('make the flange in cadquery'), 'cadquery');
    assert.equal(pick('a part as IGES for the supplier'), 'freecad');
  });

  test('a hard need rules a kernel out, and says so', () => {
    const c = chooseKernel('a bracket I will send to the machine shop for CNC milling', [S, B])!;
    assert.equal(c.kernel.name, 'build123d');
    assert.ok(c.reasons.some((r) => /STEP/.test(r)));
    assert.ok(c.reasons.some((r) => /not openscad: cannot write STEP/.test(r)));
    // Only OpenSCAD installed: it is still used, with the gap stated.
    const only = chooseKernel('send a STEP file to the vendor', [S])!;
    assert.equal(only.kernel.name, 'openscad');
    assert.ok(only.reasons.some((r) => /no installed kernel can do everything asked/.test(r)));
  });

  test('a simple printed part prefers the general kernel but OpenSCAD is fine alone', () => {
    assert.equal(pick('a 40 mm spacer to print', [S, B]), 'build123d');
    assert.equal(pick('a 40 mm spacer to print', [S]), 'openscad');
    assert.equal(pick('fillet all edges of the 3d printed box', [S, C]), 'cadquery');
  });

  test('"step" as an ordinary word is not STEP', () => {
    assert.deepEqual(taskNeeds('first step: a 30 mm cube, step by step').map((n) => n.id), []);
    assert.deepEqual(taskNeeds('a stepped shaft with a step at 20 mm').map((n) => n.id), []);
    assert.ok(taskNeeds('also export a step file').some((n) => n.id === 'step'));
    assert.ok(taskNeeds('Need it as STEP').some((n) => n.id === 'step'));
  });

  test('the note carries the guide once, only when the kernel changes', () => {
    const c = chooseKernel('sheet metal enclosure with a flat pattern', ALL)!;
    const first = kernelNote(c, B, false);
    assert.match(first, /use freecad for this task.*not build123d/);
    assert.match(first, /freecad guide/);
    assert.doesNotMatch(kernelNote(c, B, true), /freecad guide/);
    assert.doesNotMatch(kernelNote(chooseKernel('a wing loft', ALL)!, B, false), /guide/);
  });
});
