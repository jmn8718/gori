import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RATE_LIMIT,
  RATE_PROVIDERS,
  effectiveRateLimits,
  minuteOf,
  parseRateLimits,
  retryAfterSeconds,
} from '../src/rate.js';
import { checkRateLimitConfig } from '../src/config.js';

test('the providers come from the catalog and the default is 60', () => {
  assert.deepEqual(RATE_PROVIDERS, [
    'dart',
    'gmail',
    'instagram',
    'kakao',
    'kakao_search',
    'naver',
    'youtube',
  ]);
  assert.equal(DEFAULT_RATE_LIMIT, 60);
});

test('parseRateLimits defaults to 60 and applies overrides', () => {
  assert.deepEqual(parseRateLimits(undefined), {
    dart: 60,
    gmail: 60,
    instagram: 60,
    kakao: 60,
    kakao_search: 60,
    naver: 60,
    youtube: 60,
  });
  assert.deepEqual(parseRateLimits(''), {
    dart: 60,
    gmail: 60,
    instagram: 60,
    kakao: 60,
    kakao_search: 60,
    naver: 60,
    youtube: 60,
  });
  assert.deepEqual(parseRateLimits('dart:30,gmail:0'), {
    dart: 30,
    gmail: 0,
    instagram: 60,
    kakao: 60,
    kakao_search: 60,
    naver: 60,
    youtube: 60,
  });
  // `google` was Gmail's name before migration 0022: an existing GORI_RATE_LIMITS keeps starting and means Gmail.
  assert.equal(parseRateLimits('google:5').gmail, 5);
  assert.throws(
    () => parseRateLimits('google:5,gmail:6'),
    RangeError,
    'both names for one integration is a duplicate',
  );
  // `naver_search` was removed (0028): an existing GORI_RATE_LIMITS entry for it is ignored, not an error.
  assert.deepEqual(parseRateLimits('naver_search:30,dart:5'), {
    ...parseRateLimits(undefined),
    dart: 5,
  });
});

test('parseRateLimits tolerates spaces and rejects unknown names', () => {
  assert.deepEqual(parseRateLimits(' dart:30 , ,kakao_search:10'), {
    dart: 30,
    gmail: 60,
    instagram: 60,
    kakao: 60,
    kakao_search: 10,
    naver: 60,
    youtube: 60,
  });
  for (const bad of [
    'Naver:30',
    'slack:5',
    'dart',
    'dart:-1',
    'dart:1.5',
    'dart:abc',
    'dart:1,dart:2',
    'dart:2147483648',
    'dart:',
  ]) {
    assert.throws(() => parseRateLimits(bad), RangeError, bad);
  }
});

test('minuteOf and retryAfterSeconds use UTC minutes', () => {
  assert.equal(
    minuteOf(new Date('2026-12-02T10:41:59.999Z')),
    '2026-12-02T10:41',
  );
  assert.equal(retryAfterSeconds(new Date('2026-12-02T10:41:00.000Z')), 60);
  assert.equal(retryAfterSeconds(new Date('2026-12-02T10:41:30.200Z')), 30);
});

test('retryAfterSeconds is never below 1', () => {
  assert.equal(retryAfterSeconds(new Date('2026-12-02T10:41:59.900Z')), 1);
});

test('checkRateLimitConfig names the variable, never the value', () => {
  assert.doesNotThrow(() => checkRateLimitConfig({}));
  assert.doesNotThrow(() =>
    checkRateLimitConfig({ GORI_RATE_LIMITS: 'dart:5' }),
  );
  assert.throws(
    () => checkRateLimitConfig({ GORI_RATE_LIMITS: 'secretish:9' }),
    (error) =>
      error.message ===
        'GORI_RATE_LIMITS must be a comma-separated list of provider:limit (providers: dart, gmail, instagram, kakao, kakao_search, naver, youtube; limits 0 to 2147483647)' &&
      !error.message.includes('secretish'),
  );
});

test('effectiveRateLimits: GORI_RATE_LIMITS, then 60, for every provider', () => {
  const limits = effectiveRateLimits({
    GORI_RATE_LIMITS: 'dart:20,kakao_search:0',
  });
  assert.deepEqual(Object.keys(limits).sort(), [...RATE_PROVIDERS].sort());
  assert.deepEqual(limits.dart, { limit: 20, source: 'env' });
  assert.deepEqual(limits.kakao_search, { limit: 0, source: 'env' });
  assert.deepEqual(limits.gmail, { limit: 60, source: 'builtin' });
  for (const env of [{}, { GORI_RATE_LIMITS: 'kakao_search:5, dart:0' }]) {
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(effectiveRateLimits(env)).map(([p, v]) => [p, v.limit]),
      ),
      parseRateLimits(env.GORI_RATE_LIMITS),
    );
  }
});
