import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatDuration,
  percent,
  relativeTime,
  shortId,
} from '../public/js/format.js';

test('formatDuration picks a readable unit', () => {
  assert.equal(formatDuration(0.4), '<1 ms');
  assert.equal(formatDuration(450), '450 ms');
  assert.equal(formatDuration(1234), '1.2 s');
  assert.equal(formatDuration(null), '—');
});

test('shortId keeps the first eight characters', () => {
  assert.equal(shortId('5cb12cf3-51d7-451d-a05e-03b89af124bd'), '5cb12cf3');
  assert.equal(shortId('abc'), 'abc');
});

test('percent handles a zero total', () => {
  assert.equal(percent(1, 4), '25.0%');
  assert.equal(percent(0, 0), '—');
});

test('relativeTime is locale aware and picks the unit', () => {
  const now = new Date('2026-11-26T12:00:00.000Z');
  assert.equal(
    relativeTime('2026-11-26T11:58:00.000Z', now, 'en'),
    '2 minutes ago',
  );
  assert.equal(relativeTime('2026-11-26T11:58:00.000Z', now, 'ko'), '2분 전');
  assert.equal(
    relativeTime('2026-11-24T12:00:00.000Z', now, 'en'),
    '2 days ago',
  );
  assert.equal(
    relativeTime('2026-11-26T09:00:00.000Z', now, 'en'),
    '3 hours ago',
  );
  assert.equal(
    relativeTime('2026-11-26T11:59:50.000Z', now, 'en'),
    '10 seconds ago',
  );
  assert.equal(relativeTime('not a date', now, 'en'), '');
});
