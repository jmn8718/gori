import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createI18n } from '../public/js/i18n.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';

const memoryStorage = (initial = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    data,
  };
};
const catalogs = {
  en: { hello: 'Hello {name}', only_en: 'English only', repeat: '{a} {a} {b}' },
  ko: { hello: '안녕하세요 {name}' },
};
const make = (options = {}) =>
  createI18n({ catalogs, storage: memoryStorage(), languages: [], ...options });

test('the language comes from storage, then the browser, then English', () => {
  assert.equal(make().lang, 'en');
  assert.equal(make({ languages: ['fr-FR', 'ko-KR'] }).lang, 'ko');
  assert.equal(make({ languages: ['en-US', 'ko'] }).lang, 'en');
  assert.equal(
    make({ storage: memoryStorage({ 'gori-lang': 'ko' }), languages: ['en'] })
      .lang,
    'ko',
  );
  assert.equal(
    make({ storage: memoryStorage({ 'gori-lang': 'xx' }), languages: [] }).lang,
    'en',
  );
});

test('setLang persists, ignores unknown languages, and t switches language', () => {
  const storage = memoryStorage();
  const i18n = make({ storage });
  i18n.setLang('ko');
  assert.equal(i18n.lang, 'ko');
  assert.equal(storage.data.get('gori-lang'), 'ko');
  assert.equal(i18n.t('hello', { name: 'A' }), '안녕하세요 A');
  i18n.setLang('xx');
  assert.equal(i18n.lang, 'ko');
});

test('t falls back to English, then to the key, and interpolates', () => {
  const i18n = make({ languages: ['ko'] });
  assert.equal(i18n.t('only_en'), 'English only');
  assert.equal(i18n.t('missing.key'), 'missing.key');
  assert.equal(make().t('repeat', { a: 'x', b: 2 }), 'x x 2');
  assert.equal(make().t('hello'), 'Hello {name}');
  assert.equal(typeof make().t('nope'), 'string');
});

test('dates and numbers use the active language', () => {
  const iso = '2026-11-26T12:00:00.000Z';
  const english = make().formatDate(iso);
  const korean = make({ languages: ['ko'] }).formatDate(iso);
  assert.notEqual(english, korean);
  assert.match(korean, /2026/);
  assert.equal(make().formatNumber(1234567), '1,234,567');
  assert.equal(make().formatDate('not a date'), 'not a date');
});

test('the English and Korean catalogs have identical key sets', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  for (const [key, value] of Object.entries(ko))
    assert.ok(typeof value === 'string' && value.trim(), `ko ${key} is empty`);
});

test('every {placeholder} in English exists in Korean and vice versa', () => {
  const names = (text) =>
    [...text.matchAll(/\{(\w+)\}/g)]
      .map((match) => match[1])
      .sort()
      .join(',');
  for (const key of Object.keys(en))
    assert.equal(names(ko[key] ?? ''), names(en[key]), key);
});

// Source scans: every key used with t('…') exists, and no HTML-inserting APIs are used.
const sourceFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? name === 'vendor'
        ? []
        : sourceFiles(path)
      : path.endsWith('.js')
        ? [path]
        : [];
  });
const jsRoot = new URL('../public/js', import.meta.url).pathname;

test('every translation key used in the source exists in the English catalog', () => {
  const used = new Set();
  for (const file of sourceFiles(jsRoot).filter(
    (f) => !f.includes('/locales/'),
  )) {
    for (const match of readFileSync(file, 'utf8').matchAll(
      /\bt\(\s*['"]([\w.-]+)['"]/g,
    ))
      used.add(match[1]);
  }
  const missing = [...used].filter((key) => !(key in en));
  assert.deepEqual(missing, []);
});

test('no HTML-inserting API is used in public/js', () => {
  for (const file of sourceFiles(jsRoot)) {
    // Usage patterns only: dom.js names the forbidden props in a deny-list, which is not usage.
    assert.doesNotMatch(
      readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''),
      /\.(innerHTML|outerHTML)\b|insertAdjacentHTML\s*\(|document\.write\s*\(/,
      file,
    );
  }
});
