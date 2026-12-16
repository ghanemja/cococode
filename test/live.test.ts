/**
 * Against the real Claude API. Skipped unless COCO_LIVE=1 and ANTHROPIC_API_KEY are set, because it
 * costs money and needs the network:
 *
 *   COCO_LIVE=1 ANTHROPIC_API_KEY=... node --test test/live.test.ts
 *
 * The CAD case also needs OpenSCAD (or set COCO_LIVE_KERNEL and the kernel's Python in settings).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from '../src/providers/anthropic.ts';
import { tempProject, writeFiles } from './helpers.ts';

const LIVE = process.env.COCO_LIVE === '1' && Boolean(process.env.ANTHROPIC_API_KEY);
const skip = !LIVE && 'set COCO_LIVE=1 and ANTHROPIC_API_KEY to run against the real Claude API';
const CLI = fileURLToPath(new URL('../bin/coco.js', import.meta.url));

function coco(dir: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, COCO_CONFIG_DIR: path.join(dir, '.coco-home'), NO_COLOR: '1', OLLAMA_HOST: '127.0.0.1:1' };
    delete env.ANTHROPIC_BASE_URL; // coco talks to api.anthropic.com itself
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('Claude Haiku, live', { skip }, () => {
  test('the default model is listed and answers', async () => {
    const provider = new AnthropicProvider({ name: 'anthropic', apiKey: process.env.ANTHROPIC_API_KEY });
    const info = await provider.modelInfo(DEFAULT_ANTHROPIC_MODEL);
    assert.ok(info, `${DEFAULT_ANTHROPIC_MODEL} is listed`);
    let text = '';
    for await (const ev of provider.chat({ model: DEFAULT_ANTHROPIC_MODEL, system: '', tools: [], messages: [{ role: 'user', content: 'Reply with the single word: ready' }], maxTokens: 200 })) {
      if (ev.type === 'text') text += ev.text;
    }
    assert.match(text.toLowerCase(), /ready/);
  });

  const kernel = process.env.COCO_LIVE_KERNEL ?? 'openscad';
  const hasKernel = kernel !== 'openscad' || spawnSync('openscad', ['--version']).status === 0;
  test('designs, builds and checks a part in CAD mode', { skip: !hasKernel && 'OpenSCAD is not installed', timeout: 300_000 }, async () => {
    const dir = tempProject();
    writeFiles(dir, {
      'bracket.spec.json': JSON.stringify({
        target: 'print',
        size: { x: 50, y: 30, z: 6, tolerance: 0.2 },
        holes: [{ diameter: 5, count: 2, tolerance: 0.2 }],
        print: { bed: [220, 220, 250], minWall: 1.5 },
      }),
    });
    const res = await coco(dir, [
      '-p',
      'Design a flat mounting plate, 50 x 30 x 6 mm, with two 5 mm through holes 30 mm apart on the long axis. Build it, then check it against bracket.spec.json and fix anything that fails. Finish with a one-line summary.',
      '--cad',
      '--kernel',
      kernel,
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'CadRun',
    ]);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    const out = path.join(dir, '.coco', 'cad');
    assert.ok(fs.existsSync(out), `the model built something:\n${res.stdout}`);
    const stls = fs.readdirSync(out, { recursive: true }).filter((f) => String(f).endsWith('.stl'));
    assert.ok(stls.length > 0);
  });
});
