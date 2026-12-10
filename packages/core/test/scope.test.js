import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allowsConnections,
  allowsTool,
  parseScope,
  visibleTools,
} from '../src/scope.js';

test('parseScope accepts tool ids and prefix wildcards, sorted, and null for all tools', () => {
  assert.equal(parseScope(undefined), null);
  assert.equal(parseScope(null), null);
  assert.deepEqual(parseScope(['kakao_search.search_places', 'gmail.*']), [
    'gmail.*',
    'kakao_search.search_places',
  ]);
});

test('parseScope rejects empty, unknown, duplicate and non-string entries', () => {
  for (const bad of [
    [],
    ['nope.tool'],
    ['kakao_search.search_places', 'kakao_search.search_places'],
    [1],
    'gmail.*',
    {},
  ]) {
    assert.throws(() => parseScope(bad), RangeError, JSON.stringify(bad));
  }
});

test('parseScope rejects partial and bare wildcards', () => {
  for (const bad of [['gmail'], ['gmai.*'], ['*'], ['.*'], ['gmail.*.*']])
    assert.throws(() => parseScope(bad), RangeError, bad[0]);
});

test('parseScope errors never echo the entry', () => {
  assert.throws(
    () => parseScope(['secret-looking-entry']),
    (error) => !error.message.includes('secret-looking-entry'),
  );
});

test('allowsTool, allowsConnections and visibleTools follow the scope', () => {
  assert.equal(allowsTool(null, 'gmail.get_message'), true);
  assert.equal(allowsTool(undefined, 'gmail.get_message'), true);
  assert.equal(allowsTool(['gmail.*'], 'gmail.get_message'), true);
  assert.equal(allowsTool(['dart.*'], 'dart.get_company'), true);
  assert.equal(
    allowsTool(['kakao_search.search_places'], 'gmail.get_message'),
    false,
  );
  assert.equal(allowsTool([], 'kakao_search.search_places'), false);
  assert.equal(allowsConnections(null), true);
  assert.equal(allowsConnections(['gmail.search_messages']), true);
  assert.equal(allowsConnections(['kakao_search.*']), false);
  assert.equal(allowsConnections([]), false);
  const all = new Set(['kakao_search', 'dart', 'gmail']);
  assert.deepEqual(
    visibleTools(['dart.*'], all).map((tool) => tool.id),
    [
      'dart.list_disclosures',
      'dart.get_company',
      'dart.get_financial_accounts',
      'dart.get_financial_statements',
      'dart.get_financial_ratios',
      'dart.get_dividends',
      'dart.get_executives',
      'dart.get_employees',
      'dart.get_largest_shareholders',
      'dart.get_capital_changes',
      'dart.get_treasury_stock',
      'dart.get_major_holdings',
      'dart.get_insider_holdings',
    ],
  );
  assert.equal(visibleTools(null, all).length, 25);
  assert.deepEqual(
    visibleTools(null, new Set(['kakao_search'])).map((tool) => tool.id),
    ['kakao_search.search_places', 'kakao_search.search_address'],
  );
  assert.equal(visibleTools(null, new Set()).length, 0);
  assert.equal(allowsConnections(null, new Set(['kakao_search'])), false);
  assert.equal(allowsConnections(null, new Set(['gmail'])), true);
});
