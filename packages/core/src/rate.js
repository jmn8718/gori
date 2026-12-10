// Per-provider rate limits: pure helpers, no storage. A workspace's calls to one provider are counted per UTC minute.
import { RATE_PROVIDERS } from './catalog.js';

export { RATE_PROVIDERS };
export const DEFAULT_RATE_LIMIT = 60;
const MAX_RATE_LIMIT = 2147483647;

// GORI_RATE_LIMITS: comma-separated `provider:limit`. Returns only the providers it lists; throws on a bad entry.
function parseRateEntries(value) {
  const limits = {};
  for (const entry of String(value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const match = /^([a-z][a-z0-9_]*):(\d+)$/.exec(entry);
    // `google` was the Gmail integration's id before 0022: kept so an existing GORI_RATE_LIMITS still starts.
    const provider = match?.[1] === 'google' ? 'gmail' : match?.[1];
    // `naver_search` was removed with its tool (0028): its entry is ignored so an existing GORI_RATE_LIMITS still starts.
    const removed = provider === 'naver_search';
    if (
      !match ||
      (!removed && !RATE_PROVIDERS.includes(provider)) ||
      provider in limits
    )
      throw new RangeError('invalid rate limit entry');
    const limit = Number(match[2]);
    if (!Number.isSafeInteger(limit) || limit > MAX_RATE_LIMIT)
      throw new RangeError('invalid rate limit entry');
    if (!removed) limits[provider] = limit;
  }
  return limits;
}

// Unlisted providers keep the default; 0 turns a provider's limit off.
export function parseRateLimits(value) {
  return {
    ...Object.fromEntries(
      RATE_PROVIDERS.map((provider) => [provider, DEFAULT_RATE_LIMIT]),
    ),
    ...parseRateEntries(value),
  };
}

// Each provider's limit and where it comes from: GORI_RATE_LIMITS, then the built-in default.
export function effectiveRateLimits(env = {}) {
  const fromEnv = parseRateEntries(env.GORI_RATE_LIMITS);
  return Object.fromEntries(
    RATE_PROVIDERS.map((provider) => {
      if (provider in fromEnv)
        return [provider, { limit: fromEnv[provider], source: 'env' }];
      return [provider, { limit: DEFAULT_RATE_LIMIT, source: 'builtin' }];
    }),
  );
}

export const minuteOf = (date = new Date()) => date.toISOString().slice(0, 16);

// Whole seconds until the next UTC minute, never 0, for Retry-After.
export const retryAfterSeconds = (date = new Date()) =>
  Math.max(1, Math.ceil((60_000 - (date.getTime() % 60_000)) / 1000));
