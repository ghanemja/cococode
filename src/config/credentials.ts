/**
 * API keys saved with `coco login`, kept apart from settings.json so they are never committed or
 * shared with a settings file. Stored in the user config directory as credentials.json, readable
 * only by the user (mode 600), keyed by the environment variable the provider reads
 * (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...). An environment variable or a key in settings wins over
 * a stored one.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { configDir } from './paths.ts';

export function credentialsPath(): string {
  return path.join(configDir(), 'credentials.json');
}

export function loadCredentials(): Record<string, string> {
  try {
    const data = JSON.parse(fs.readFileSync(credentialsPath(), 'utf8')) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(data)) if (typeof v === 'string' && v) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function write(creds: Record<string, string>): void {
  const file = credentialsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // not supported on this filesystem
  }
}

export function storedKey(envName: string): string | undefined {
  return loadCredentials()[envName];
}

export function saveKey(envName: string, key: string): void {
  write({ ...loadCredentials(), [envName]: key.trim() });
}

/** Returns whether there was a key to remove. */
export function removeKey(envName: string): boolean {
  const creds = loadCredentials();
  if (!(envName in creds)) return false;
  delete creds[envName];
  write(creds);
  return true;
}

/** A key shown safely: its first few and last four characters. */
export function maskKey(key: string): string {
  if (key.length <= 12) return '•'.repeat(key.length);
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}
