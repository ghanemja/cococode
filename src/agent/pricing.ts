/**
 * Estimated API cost from token counts. This is the one place prices live; they are list
 * prices per million tokens for the default Claude models and are an ESTIMATE only (no batch,
 * long-context or regional pricing; Haiku 5.5's higher rate above 100K-token prompts is ignored
 * because coco plans Haiku sessions around a 100K window). Local models are free.
 *
 * Cache writes (5-minute TTL) bill at 1.25x input; cache reads at the model's read rate
 * (0.1x input unless the model has its own, e.g. 0.05x on Opus/Sonnet 5.5).
 */
export interface ModelPrice {
  /** USD per million uncached input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
  /** USD per million tokens read from the prompt cache. */
  cacheRead: number;
  /** USD per million tokens written to the prompt cache (5-minute TTL). */
  cacheWrite: number;
}

function price(input: number, output: number, readMultiplier = 0.1): ModelPrice {
  return { input, output, cacheRead: input * readMultiplier, cacheWrite: input * 1.25 };
}

/** Matched by prefix against the model id, so dated ids (claude-haiku-5-5-20261001) resolve too. */
export const PRICES: Record<string, ModelPrice> = {
  'claude-haiku-5-5': price(0.1, 0.5),
  'claude-sonnet-5-5': price(2, 10, 0.05),
  'claude-opus-5-5': price(4, 20, 0.05),
  'claude-fable-5-2': price(8, 40, 0.025),
};

export function priceFor(model: string | undefined): ModelPrice | undefined {
  if (!model) return undefined;
  const id = model.replace(/^anthropic\//, '');
  const key = Object.keys(PRICES).find((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}@`));
  return key ? PRICES[key] : undefined;
}

export interface TokenCounts {
  /** All prompt tokens, cached or not. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Estimated USD for these counts, or undefined when the model has no known price. */
export function estimateCost(model: string | undefined, t: TokenCounts): number | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const read = t.cacheReadTokens ?? 0;
  const write = t.cacheWriteTokens ?? 0;
  const uncached = Math.max(0, t.inputTokens - read - write);
  return (uncached * p.input + read * p.cacheRead + write * p.cacheWrite + t.outputTokens * p.output) / 1e6;
}

/** Share of prompt tokens served from the cache, 0..1. */
export function cachedShare(t: TokenCounts): number {
  return t.inputTokens > 0 ? (t.cacheReadTokens ?? 0) / t.inputTokens : 0;
}

export function formatUsd(usd: number): string {
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
}
