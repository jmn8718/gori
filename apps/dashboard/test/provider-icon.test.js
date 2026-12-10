import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { providerIcon } from '../public/js/views/common.js';

const { window } = new JSDOM('<!doctype html><body></body>');
globalThis.document = window.document;
const ctx = {
  i18n: { lang: 'en', t: (key) => key },
  catalog: {
    integrations: { kakao_search: { name: { en: 'Kakao', ko: '카카오' } } },
    oauth_providers: {},
  },
};

test("providerIcon draws the provider's capital initial, hidden from screen readers", () => {
  const icon = providerIcon(ctx, 'kakao_search');
  assert.equal(icon.textContent, 'K');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  assert.ok(icon.classList.contains('provider-icon'));
  const named = providerIcon(ctx, 'mcp:s1', {
    name: 'zeta server',
    size: 'sm',
  });
  assert.equal(named.textContent, 'Z');
  assert.ok(named.classList.contains('provider-icon--sm'));
});
