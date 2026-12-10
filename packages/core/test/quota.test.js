import test from 'node:test';
import assert from 'node:assert/strict';
import {
  periodOf,
  nextPeriodStart,
  parseMonthlyLimit,
  effectiveLimit,
  MAX_MONTHLY_LIMIT,
} from '../src/quota.js';

test('periodOf is the UTC month and changes exactly at the boundary', () => {
  assert.equal(periodOf(new Date('2026-12-31T23:59:59Z')), '2026-12');
  assert.equal(periodOf(new Date('2027-01-01T00:00:00Z')), '2027-01');
  assert.equal(periodOf(new Date('2026-03-05T12:00:00+09:00')), '2026-03');
  assert.match(periodOf(), /^\d{4}-\d{2}$/);
});
test('nextPeriodStart is the first instant of the next UTC month', () => {
  assert.equal(
    nextPeriodStart(new Date('2026-12-15T10:00:00Z')).toISOString(),
    '2027-01-01T00:00:00.000Z',
  );
  assert.equal(
    nextPeriodStart(new Date('2026-02-10T10:00:00Z')).toISOString(),
    '2026-03-01T00:00:00.000Z',
  );
  assert.equal(
    nextPeriodStart(new Date('2026-12-31T23:59:59Z')).toISOString(),
    '2027-01-01T00:00:00.000Z',
  );
});
test('parseMonthlyLimit accepts non-negative integers and empty values only', () => {
  assert.equal(parseMonthlyLimit(0), 0);
  assert.equal(parseMonthlyLimit('5'), 5);
  assert.equal(parseMonthlyLimit('1000'), 1000);
  for (const empty of [undefined, null, ''])
    assert.equal(parseMonthlyLimit(empty), null);
  for (const bad of [
    -1,
    '-1',
    '1.5',
    1.5,
    'abc',
    '5 ',
    ' 5',
    '1e3',
    true,
    {},
  ]) {
    assert.throws(
      () => parseMonthlyLimit(bad),
      {
        name: 'RangeError',
        message: 'monthly limit must be a non-negative integer',
      },
      String(bad),
    );
  }
});
test('effectiveLimit: the workspace limit, then GORI_DEFAULT_MONTHLY_CALLS, then none; zero is a real limit', () => {
  const env = { GORI_DEFAULT_MONTHLY_CALLS: '9' };
  assert.deepEqual(effectiveLimit(7, env), { limit: 7, source: 'workspace' });
  assert.deepEqual(effectiveLimit(0, env), { limit: 0, source: 'workspace' });
  assert.deepEqual(effectiveLimit(null, env), { limit: 9, source: 'env' });
  assert.deepEqual(
    effectiveLimit(undefined, { GORI_DEFAULT_MONTHLY_CALLS: '0' }),
    { limit: 0, source: 'env' },
  );
  assert.deepEqual(effectiveLimit(null, {}), { limit: null, source: null });
  assert.deepEqual(effectiveLimit(null, { GORI_DEFAULT_MONTHLY_CALLS: '' }), {
    limit: null,
    source: null,
  });
});
test('parseMonthlyLimit caps at the PostgreSQL integer maximum', () => {
  assert.equal(parseMonthlyLimit(MAX_MONTHLY_LIMIT), 2147483647);
  assert.equal(parseMonthlyLimit('2147483647'), 2147483647);
  for (const big of [2147483648, '2147483648', '9999999999', 1e20])
    assert.throws(() => parseMonthlyLimit(big), RangeError, String(big));
});
