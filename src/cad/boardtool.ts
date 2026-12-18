/**
 * CadBoard: the agent draws its plan on the design board (board.ts), and every other CAD tool's
 * result is recorded there as evidence (withEvidence).
 */
import type { Tool } from '../tools/types.ts';
import { PHASES, type BoardOp } from './board.ts';
import type { CadState } from './tools.ts';

const OPS = ['project', 'phase', 'requirement', 'part', 'link', 'decision', 'prove', 'question', 'note', 'remove', 'answer', 'plan-ready'];

export function cadBoardTool(state: CadState): Tool<{ ops?: BoardOp[]; read?: boolean }> {
  return {
    name: 'CadBoard',
    description:
      'Draw on the design board the user watches (live view, Board tab), and read it. Draw the plan before building anything non-trivial: project (title, goal), requirement (id r1.., text, verify: the check that proves it), part (id, name, source made|bought, material, process, body: the body name in the build), link (from, to part ids; kind fit|fastener|joint|contact|load; label e.g. "608 bearing, 0.1 mm press"), decision (id d1.., title, chose, over[], why, affects[] part ids, verify e.g. "CadSimulate SF ≥ 2"), question (id q1.., text, options[]), plan-ready (stop for approval), phase (spec|model|check|make), note, remove (id), answer (sticker, text: reply to a user sticker). ' +
      'Proof: after running a check, op prove (id of a decision or requirement, by: the tool name or evidence id, claim: pass|fail). The board sets pass/fail from the tool result itself, and red-pens a claim that does not match. Tool results are recorded as evidence e1, e2.. automatically.',
    parameters: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description: 'Changes, applied in order.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: OPS },
              id: { type: 'string' },
              title: { type: 'string' },
              goal: { type: 'string' },
              phase: { type: 'string', enum: PHASES },
              text: { type: 'string' },
              name: { type: 'string' },
              source: { type: 'string', enum: ['made', 'bought'] },
              material: { type: 'string' },
              process: { type: 'string' },
              body: { type: 'string' },
              note: { type: 'string' },
              status: { type: 'string' },
              from: { type: 'string' },
              to: { type: 'string' },
              kind: { type: 'string' },
              label: { type: 'string' },
              chose: { type: 'string' },
              over: { type: 'array', items: { type: 'string' } },
              why: { type: 'string' },
              affects: { type: 'array', items: { type: 'string' } },
              verify: { type: 'string' },
              state: { type: 'string', enum: ['proposed', 'accepted', 'changed', 'rejected'] },
              by: { type: 'string' },
              claim: { type: 'string', enum: ['pass', 'fail'] },
              options: { type: 'array', items: { type: 'string' } },
              sticker: { type: 'string' },
            },
            required: ['op'],
          },
        },
        read: { type: 'boolean', description: 'Return the whole board as text (requirements, parts, decisions with proof, evidence).' },
      },
    },
    normalize(raw) {
      // A single op, or ops sent as a JSON string.
      if (typeof raw.ops === 'string') {
        try {
          raw.ops = JSON.parse(raw.ops);
        } catch {
          // left for validation to report
        }
      }
      if (raw.ops && !Array.isArray(raw.ops) && typeof raw.ops === 'object') raw.ops = [raw.ops];
      if (!raw.ops && typeof raw.op === 'string') {
        const { read, ...op } = raw;
        return { ops: [op], ...(read !== undefined ? { read } : {}) };
      }
      return raw;
    },
    isReadOnly: () => false,
    permission: () => null,
    label: (input) => (input.ops ?? []).map((o) => (o.id ? `${o.op} ${o.id}` : o.op)).join(', ') || 'read',
    async execute(input, ctx) {
      const board = state.boardFor(ctx.session.projectRoot);
      const out: string[] = [];
      const ops = input.ops ?? [];
      if (ops.length) {
        const notes = board.apply(ops);
        out.push(`Board updated (${ops.length} change${ops.length === 1 ? '' : 's'}).`, ...notes);
        if (ops.some((o) => o.op === 'plan-ready')) {
          out.push(
            state.boardWatchers > 0
              ? 'The user is watching the board: stop here and wait for their approval or changes. Say in one line that the plan is on the board.'
              : 'Nobody has the board open, so there is no one to approve: carry on and build.',
          );
        }
      }
      if (input.read || !ops.length) out.push(board.text());
      return { content: out.join('\n'), summary: ops.length ? `${ops.length} board change${ops.length === 1 ? '' : 's'}` : 'read the board' };
    },
  };
}

/** Record every result of a CAD tool on the board, as evidence. */
export function withEvidence<I>(state: CadState, tool: Tool<I>): Tool<I> {
  return {
    ...tool,
    async execute(input, ctx) {
      const result = await tool.execute(input, ctx);
      if (!result.denied) {
        try {
          state.boardFor(ctx.session.projectRoot).record(tool.name, input, result);
        } catch {
          // the board must never break a tool
        }
      }
      return result;
    },
  };
}


