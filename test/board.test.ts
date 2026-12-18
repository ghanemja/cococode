/**
 * The design board (src/cad/board.ts, CadBoard, the viewer's Board tab): ops, verdicts from tool
 * results, proofs held to the numbers, the red pen, steering from the browser, and persistence.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { Board, measure, parseThreshold, verdictOf } from '../src/cad/board.ts';
import { cadBoardTool, withEvidence } from '../src/cad/boardtool.ts';
import { CadState } from '../src/cad/tools.ts';
import { LiveViewer } from '../src/cad/viewer.ts';
import type { Tool } from '../src/tools/types.ts';
import { makeContext } from './helpers.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
const mass = (g: number, mac: number, verdict: string) => ({
  content: `Mass properties.\nTotal: ${g} g, CoG (279, 0, 28).\nBalance on wing: ... CoG at ${mac}% MAC (aim 25-33%).\n${verdict}`,
  summary: `${g} g`,
});

describe('verdicts and numbers from tool results', () => {
  test('each tool is judged by its own words', () => {
    assert.equal(verdictOf('CadSimulate', 'PASS: safety factor 3.71 (target 2)', '', false), 'pass');
    assert.equal(verdictOf('CadSimulate', 'MARGINAL: safety factor 1.9', '', false), 'warn');
    assert.equal(verdictOf('CadCheck', '2 checks failed', '', false), 'fail');
    assert.equal(verdictOf('CadAssembly', 'no interference, 0 tight', '', false), 'pass');
    assert.equal(verdictOf('CadAssembly', '2 interfering, 0 tight', '', false), 'fail');
    assert.equal(verdictOf('CadAssembly', '', mass(1087, 38, 'Tail-heavy: it will pitch up.').content, false), 'fail');
    assert.equal(verdictOf('CadRun', 'anything', '', true), 'fail');
  });

  test('measure reads mass, % MAC, safety factor and deflection', () => {
    assert.deepEqual(measure('CadAssembly', '', mass(1086.82, 28, 'Balanced.').content), { mass: 1086.82, mac: 28 });
    assert.deepEqual(measure('CadSimulate', 'PASS: safety factor 3.71 (target 2), max deflection 0.66 mm', ''), { sf: 3.71, deflection: 0.66 });
    assert.deepEqual(measure('CadAssembly', '2 interfering, 0 tight', ''), { interfering: 2 });
  });

  test('thresholds in plain words', () => {
    assert.deepEqual(parseThreshold('All-up weight under 1.2 kg'), { metric: 'mass', max: 1200, text: 'mass ≤ 1200 g' });
    assert.deepEqual(parseThreshold('CadSimulate SF ≥ 2'), { metric: 'sf', min: 2, text: 'SF ≥ 2' });
    assert.deepEqual(parseThreshold('Balances at 25-33% of the mean aerodynamic chord'), { metric: 'mac', min: 25, max: 33, text: '25-33% MAC' });
    assert.equal(parseThreshold('deflection < 0.5 mm')?.max, 0.5);
    assert.equal(parseThreshold('CadAssembly interference'), undefined);
  });
});

describe('the board', () => {
  test('a plan, then proofs from evidence, with the red pen on a wrong claim', () => {
    const b = new Board();
    const notes = b.apply([
      { op: 'project', title: 'Trainer', goal: 'flies' },
      { op: 'requirement', id: 'r1', text: 'Balances at 25-33% MAC', verify: 'CadAssembly mass' },
      { op: 'requirement', id: 'r2', text: 'Under 1.2 kg', verify: 'CadAssembly mass' },
      { op: 'part', id: 'bat', name: 'Battery', body: 'battery', source: 'bought' },
      { op: 'decision', id: 'd1', title: 'Battery', chose: 'x = 330', over: ['nose bay'], why: 'short nose', affects: ['bat'] },
      { op: 'plan-ready' },
    ]);
    assert.ok(notes.some((n) => /decision d1: name the check/.test(n)), 'a decision without a check is flagged');
    assert.equal(b.data.waiting, true);

    b.record('CadRun', {}, { content: '- battery: size 105 x 34 x 24 mm\n', summary: '1 body' });
    assert.equal(b.data.waiting, false);
    assert.equal(b.data.parts[0]!.status, 'modelled');
    assert.equal(b.data.phase, 'model');

    b.record('CadAssembly', {}, mass(1087, 38, 'Tail-heavy: it will pitch up and stall.'));
    const red = b.apply([{ op: 'decision', id: 'd1', verify: 'CadAssembly mass' }, { op: 'prove', id: 'd1', claim: 'pass' }, { op: 'prove', id: 'r1' }, { op: 'prove', id: 'r2' }]);
    const d1 = b.data.decisions[0]!;
    assert.equal(d1.proof, 'fail');
    assert.match(d1.redPen ?? '', /Claimed pass, but CadAssembly \(e2\)/);
    assert.ok(red.some((n) => n.startsWith('Red pen on d1')));
    assert.equal(b.data.parts[0]!.status, 'failed');
    assert.equal(b.data.requirements[0]!.status, 'failed');
    assert.match(b.data.requirements[0]!.measured ?? '', /mac 38% MAC, needs 25-33% MAC/);
    // Balance failed, but the weight requirement is held to its own number and passes.
    assert.equal(b.data.requirements[1]!.status, 'met');
    assert.match(b.data.requirements[1]!.measured ?? '', /mass 1087 g, needs mass ≤ 1200 g/);

    b.record('CadAssembly', {}, mass(1087, 28, 'Balanced: inside the usual range.'));
    b.apply([{ op: 'prove', id: 'd1', claim: 'pass' }, { op: 'prove', id: 'r1' }]);
    assert.equal(d1.proof, 'pass');
    assert.equal(d1.redPen, undefined);
    assert.equal(b.data.parts[0]!.status, 'checked');
    assert.equal(b.data.requirements[0]!.status, 'met');
  });

  test('"CadAssembly mass" finds the mass result, not a later interference check', () => {
    const b = new Board();
    b.apply([{ op: 'requirement', id: 'r1', text: 'Balanced', verify: 'CadAssembly mass' }]);
    b.record('CadAssembly', {}, mass(900, 30, 'Balanced: inside the usual range.'));
    b.record('CadAssembly', {}, { content: 'INTERFERING (1)', summary: '1 interfering, 0 tight' });
    b.apply([{ op: 'prove', id: 'r1' }]);
    assert.equal(b.data.requirements[0]!.status, 'met');
    assert.equal(b.data.requirements[0]!.proof, 'e1');
  });

  test('a proof needs a result first', () => {
    const b = new Board();
    b.apply([{ op: 'requirement', id: 'r1', text: 'SF ≥ 2', verify: 'CadSimulate' }]);
    const notes = b.apply([{ op: 'prove', id: 'r1' }]);
    assert.ok(notes.some((n) => /no tool result for "CadSimulate" yet/.test(n)));
    assert.equal(b.data.requirements[0]!.status, 'open');
  });

  test('stickers become messages for the agent; approve accepts the plan', () => {
    const b = new Board();
    b.apply([
      { op: 'part', id: 'wing', name: 'Wing' },
      { op: 'decision', id: 'd1', title: 'Wing', chose: 'shoulder', over: ['low'], why: 'stable', affects: ['wing'], verify: 'CadAssembly interference' },
      { op: 'question', id: 'q1', text: 'Gear?', options: ['none', 'fixed'] },
      { op: 'plan-ready' },
    ]);
    const why = b.steer({ target: 'wing', kind: 'why' });
    assert.ok('message' in why && /On part wing "Wing", the user asks why \(s1\)/.test(why.message));
    const use = b.steer({ target: 'd1', kind: 'use', text: 'low' });
    assert.ok('message' in use && /wants "low" instead/.test(use.message));
    assert.equal(b.data.decisions[0]!.state, 'changed');
    b.steer({ target: 'q1', kind: 'answer', text: 'none' });
    assert.equal(b.data.questions[0]!.answer, 'none');
    assert.ok('error' in b.steer({ target: 'nope', kind: 'why' }));
    assert.ok('error' in b.steer({ target: 'wing', kind: 'explode' }));
    const ok = b.steer({ kind: 'approve', text: 'go' });
    assert.ok('message' in ok && /approved the plan: go/.test(ok.message));
    assert.equal(b.data.waiting, false);
    b.apply([{ op: 'answer', sticker: 's1', text: 'Tips carry little load.' }]);
    assert.equal(b.data.stickers[0]!.reply, 'Tips carry little load.');
  });

  test('kept in board.json and decisions.md, and read back', () => {
    const dir = tmp();
    const b = Board.open(dir);
    b.apply([{ op: 'project', title: 'Bracket' }, { op: 'decision', id: 'd1', title: 'Material', chose: 'PETG', over: ['PLA'], why: 'creep', affects: [], verify: 'CadSimulate SF ≥ 2' }]);
    b.record('CadSimulate', {}, { content: '', summary: 'PASS: safety factor 3.71 (target 2), max deflection 0.66 mm' });
    assert.ok(fs.existsSync(path.join(dir, 'board.json')));
    assert.match(fs.readFileSync(path.join(dir, 'decisions.md'), 'utf8'), /### d1: Material/);
    const again = Board.open(dir);
    assert.equal(again.data.title, 'Bracket');
    again.record('CadSimulate', {}, { content: '', summary: 'FAIL: safety factor 0.5 (target 2)' });
    assert.equal(again.data.evidence.at(-1)!.id, 'e2', 'evidence ids continue');
  });
});

describe('CadBoard and evidence on every CAD tool', () => {
  test('tool results land on the board; plan-ready waits only when someone is watching', async () => {
    const dir = tmp();
    const state = new CadState(() => ({}));
    const ctx = makeContext(dir);
    const fake: Tool<{ x?: number }> = { name: 'CadSimulate', description: '', parameters: { type: 'object' }, isReadOnly: () => true, execute: async () => ({ content: 'ok', summary: 'PASS: safety factor 4 (target 2), max deflection 0.1 mm' }) };
    await withEvidence(state, fake).execute({}, ctx);
    const board = state.boardFor(dir);
    assert.equal(board.data.evidence[0]!.tool, 'CadSimulate');
    assert.equal(board.data.evidence[0]!.values?.sf, 4);

    const tool = cadBoardTool(state);
    const raw = tool.normalize!({ op: 'requirement', id: 'r1', text: 'Strong enough', verify: 'CadSimulate SF ≥ 2' });
    await tool.execute(raw as never, ctx);
    const r = await tool.execute({ ops: [{ op: 'prove', id: 'r1' }, { op: 'plan-ready' }] }, ctx);
    assert.match(r.content, /r1: pass \(SF 4, needs SF ≥ 2/);
    assert.match(r.content, /Nobody has the board open/);
    state.boardWatchers = 1;
    const w = await tool.execute({ ops: [{ op: 'plan-ready' }] }, ctx);
    assert.match(w.content, /stop here and wait/);
    assert.ok(fs.existsSync(path.join(dir, '.coco', 'cad', 'board.json')));
  });

  test('the viewer serves the board and passes stickers to the agent', async () => {
    const dir = tmp();
    const state = new CadState(() => ({}));
    state.boardFor(dir).apply([{ op: 'part', id: 'p1', name: 'Plate' }]);
    const viewer = new LiveViewer(state, dir);
    const url = new URL(await viewer.start());
    const sent: string[] = [];
    viewer.onSteer = (m) => sent.push(m);
    try {
      const t = url.searchParams.get('t');
      const get = await fetch(`${url.origin}/api/board?t=${t}`).then((r) => r.json() as Promise<{ parts: { id: string; thumb: number | null }[]; listening: boolean }>);
      assert.equal(get.parts[0]!.id, 'p1');
      assert.equal(get.parts[0]!.thumb, null);
      assert.equal(get.listening, true);
      const post = await fetch(`${url.origin}/api/board/steer?t=${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: 'p1', kind: 'lighter', text: 'pockets' }) });
      assert.equal(post.status, 200);
      assert.match(sent[0]!, /On part p1 "Plate", the user wants this lighter.*pockets/);
      const bad = await fetch(`${url.origin}/api/board/steer?t=${t}`, { method: 'POST', body: '{"kind":"why","target":"zz"}' });
      assert.equal(bad.status, 409);
      const noToken = await fetch(`${url.origin}/api/board`);
      assert.equal(noToken.status, 403);
    } finally {
      viewer.close();
    }
  });
});
