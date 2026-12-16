/**
 * API keys: saving them with `coco login`, where they are read from, and the model picker's view
 * of hosted providers.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkKey } from '../src/commands/login.ts';
import { credentialsPath, loadCredentials, maskKey, removeKey, saveKey } from '../src/config/credentials.ts';
import { hostedProviders, isChatModel, keySource, providerApiKey } from '../src/providers/index.ts';
import { tempProject } from './helpers.ts';

const GOOD = 'sk-test-good-key-1234';
let server: http.Server;
let baseUrl = '';

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      if (req.headers.authorization !== `Bearer ${GOOD}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gpt-test' }, { id: 'text-embedding-3-small' }, { id: 'tts-1' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
after(() => server.close());

function withConfigDir<T>(fn: (dir: string) => T): T {
  const dir = tempProject();
  const saved = { home: process.env.COCO_CONFIG_DIR, key: process.env.OPENAI_API_KEY };
  process.env.COCO_CONFIG_DIR = dir;
  delete process.env.OPENAI_API_KEY;
  try {
    return fn(dir);
  } finally {
    if (saved.home === undefined) delete process.env.COCO_CONFIG_DIR;
    else process.env.COCO_CONFIG_DIR = saved.home;
    if (saved.key !== undefined) process.env.OPENAI_API_KEY = saved.key;
  }
}

describe('saved keys', () => {
  test('are written readable only by the user and can be removed', () => {
    withConfigDir(() => {
      saveKey('OPENAI_API_KEY', `  ${GOOD}\n`);
      assert.equal(loadCredentials().OPENAI_API_KEY, GOOD);
      if (process.platform !== 'win32') assert.equal(fs.statSync(credentialsPath()).mode & 0o777, 0o600);
      assert.equal(removeKey('OPENAI_API_KEY'), true);
      assert.equal(removeKey('OPENAI_API_KEY'), false);
      assert.deepEqual(loadCredentials(), {});
    });
  });

  test('settings win over the environment, which wins over a saved key', () => {
    withConfigDir(() => {
      const config = { type: 'openai' as const, baseUrl, apiKeyEnv: 'OPENAI_API_KEY', hosted: true };
      assert.equal(providerApiKey(config), undefined);
      saveKey('OPENAI_API_KEY', 'saved');
      assert.equal(providerApiKey(config), 'saved');
      assert.equal(keySource(config), 'saved');
      process.env.OPENAI_API_KEY = 'from-env';
      assert.equal(providerApiKey(config), 'from-env');
      assert.equal(keySource(config), 'environment');
      assert.equal(providerApiKey({ ...config, apiKey: 'from-settings' }), 'from-settings');
      delete process.env.OPENAI_API_KEY;
      const listed = hostedProviders({}).find((h) => h.name === 'openai');
      assert.equal(listed?.source, 'saved');
      assert.equal(hostedProviders({})[0]!.name, 'anthropic', 'Claude is listed first');
    });
  });

  test('a key is shown masked', () => {
    assert.equal(maskKey('sk-ant-api03-abcdefghijklmnop'), 'sk-ant…mnop');
    assert.equal(maskKey('short'), '•••••');
  });
});

describe('checking a key', () => {
  test('a good key lists chat models only; a bad one is refused; an unreachable server is "unknown"', async () => {
    const config = { type: 'openai' as const, baseUrl, apiKeyEnv: 'OPENAI_API_KEY', hosted: true };
    const good = await checkKey('openai', config, GOOD);
    assert.equal(good.valid, true);
    assert.deepEqual(good.models, ['gpt-test']);
    const bad = await checkKey('openai', config, 'sk-wrong');
    assert.equal(bad.valid, false);
    const offline = await checkKey('openai', { ...config, baseUrl: 'http://127.0.0.1:1/v1' }, GOOD, 3000);
    assert.equal(offline.valid, undefined);
  });

  test('non-chat models are filtered out of pickers', () => {
    for (const id of ['claude-haiku-5-5', 'gpt-5', 'gemini-2.5-pro', 'grok-4', 'deepseek-chat']) assert.ok(isChatModel(id), id);
    for (const id of ['text-embedding-3-large', 'whisper-1', 'tts-1-hd', 'dall-e-3', 'omni-moderation-latest', 'gpt-image-1']) assert.ok(!isChatModel(id), id);
  });
});

const CLI = fileURLToPath(new URL('../bin/coco.js', import.meta.url));

function coco(dir: string, args: string[], input: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, COCO_CONFIG_DIR: path.join(dir, 'home'), NO_COLOR: '1' };
    delete env.OPENAI_API_KEY;
    const child = spawn(process.execPath, [CLI, ...args], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

describe('coco login', () => {
  test('checks the key, saves a good one, refuses a bad one, and keys/logout report it', async () => {
    const dir = tempProject();
    fs.mkdirSync(path.join(dir, '.coco'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.coco', 'settings.json'), JSON.stringify({ providers: { openai: { type: 'openai', baseUrl, apiKeyEnv: 'OPENAI_API_KEY', hosted: true } } }));

    const bad = await coco(dir, ['login', 'openai'], 'sk-wrong\n');
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /did not accept that key/);
    assert.ok(!fs.existsSync(path.join(dir, 'home', 'credentials.json')));

    const good = await coco(dir, ['login', 'openai'], `${GOOD}\n`);
    assert.equal(good.code, 0, good.stderr);
    assert.match(good.stdout, /Saved your OpenAI key \(sk-tes…1234\)/);
    assert.ok(!good.stdout.includes(GOOD), 'the key itself is never printed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'home', 'credentials.json'), 'utf8')).OPENAI_API_KEY, GOOD);

    const keys = await coco(dir, ['keys'], '');
    assert.match(keys.stdout, /✓ OpenAI\s+saved \(sk-tes…1234\)/);
    assert.match(keys.stdout, /· Anthropic \(Claude\)\s+no key/);

    const out = await coco(dir, ['logout', 'openai'], '');
    assert.match(out.stdout, /Removed the saved OpenAI key/);
  });
});
