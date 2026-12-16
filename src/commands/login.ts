/**
 * Adding API keys for hosted providers: `coco login [provider]`, `coco logout`, `coco keys`, and the
 * /login, /logout and /keys commands. Keys are checked against the provider before they are saved.
 */
import { credentialsPath, maskKey, removeKey, saveKey, storedKey } from '../config/credentials.ts';
import type { ProviderConfig, Settings } from '../config/settings.ts';
import { createProvider, hostedProviders, isChatModel, ProviderError, PROVIDER_LABELS } from '../providers/index.ts';
import { c } from '../ui/ansi.ts';

export interface KeyCheck {
  /** false: the provider refused the key. undefined: it could not be checked (offline, timeout). */
  valid: boolean | undefined;
  models?: string[];
  error?: string;
}

/** Ask the provider for its models with this key. */
export async function checkKey(name: string, config: ProviderConfig, key: string, timeoutMs = 15_000): Promise<KeyCheck> {
  const provider = createProvider(name, { ...config, apiKey: key });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const models = await provider.listModels(ac.signal);
    return { valid: true, models: models.map((m) => m.id).filter(isChatModel) };
  } catch (err) {
    const status = err instanceof ProviderError ? err.status : undefined;
    const message = (err as Error).message;
    if (status === 401 || status === 403 || /invalid.{0,20}(api )?key|unauthori[sz]ed|authentication/i.test(message)) return { valid: false, error: message };
    return { valid: undefined, error: message };
  } finally {
    clearTimeout(timer);
  }
}

export function findHosted(settings: Settings, name: string): { name: string; label: string; config: ProviderConfig } | undefined {
  const wanted = name.toLowerCase().replace(/^claude$/, 'anthropic').replace(/^google$/, 'gemini').replace(/^grok$/, 'xai');
  return hostedProviders(settings).find((h) => h.name === wanted || h.label.toLowerCase().startsWith(wanted));
}

/** One line per hosted provider: has a key or not, and where it comes from. */
export function keyLines(settings: Settings): string[] {
  const lines: string[] = [];
  for (const h of hostedProviders(settings)) {
    const env = h.config.apiKeyEnv;
    const where =
      h.source === 'saved'
        ? `saved (${maskKey(storedKey(env!)!)})`
        : h.source === 'environment'
          ? `from $${env}`
          : h.source === 'settings'
            ? 'from settings'
            : c.dim(`no key · coco login ${h.name}${env ? ` or set $${env}` : ''}`);
    lines.push(`  ${h.source ? c.green('✓') : c.dim('·')} ${h.label.padEnd(20)} ${where}`);
  }
  return lines;
}

/** Check a key, save it, and describe the outcome. Returns false when the provider refused the key. */
export async function saveCheckedKey(settings: Settings, providerName: string, key: string, print: (line: string) => void): Promise<boolean> {
  const h = findHosted(settings, providerName);
  if (!h?.config.apiKeyEnv) {
    print(c.red(`Unknown provider "${providerName}". Choose one of: ${hostedProviders(settings).map((p) => p.name).join(', ')}.`));
    return false;
  }
  key = key.trim();
  if (!key) {
    print(c.yellow('No key given; nothing saved.'));
    return false;
  }
  print(c.dim(`Checking the key with ${h.label}…`));
  const check = await checkKey(h.name, h.config, key);
  if (check.valid === false) {
    print(c.red(`${h.label} did not accept that key: ${check.error ?? 'unauthorized'}. Nothing was saved.`));
    return false;
  }
  saveKey(h.config.apiKeyEnv, key);
  if (check.valid) print(`${c.green('✓')} Saved your ${h.label} key (${maskKey(key)}) to ${credentialsPath()}. ${check.models?.length ? `${check.models.length} models available.` : ''}`);
  else print(`${c.yellow('!')} Saved your ${h.label} key, but it could not be checked now: ${check.error}`);
  if (process.env[h.config.apiKeyEnv]) print(c.dim(`  Note: $${h.config.apiKeyEnv} is set and is used before the saved key.`));
  return true;
}

export function forgetKey(settings: Settings, providerName: string, print: (line: string) => void): void {
  const h = findHosted(settings, providerName);
  if (!h?.config.apiKeyEnv) {
    print(c.red(`Unknown provider "${providerName}".`));
    return;
  }
  print(removeKey(h.config.apiKeyEnv) ? `Removed the saved ${h.label} key.` : `No saved ${h.label} key.`);
  if (process.env[h.config.apiKeyEnv]) print(c.dim(`  $${h.config.apiKeyEnv} is still set in your environment.`));
}

export { PROVIDER_LABELS };
