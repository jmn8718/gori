// An integration the dashboard has never heard of: installed through core's catalog, it appears with its names, description and key
// form from config.json, with no dashboard change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, waitFor } from './helpers.js';
import builtIn from '../../../packages/integrations/src/index.js';
import { useIntegrations } from '../../../packages/core/src/catalog.js';

const acme = {
  id: 'acme_maps',
  kind: 'platform_key',
  name: { en: 'Acme Maps', ko: '에이크미 지도' },
  description: {
    en: 'Find places on Acme Maps.',
    ko: '에이크미 지도에서 장소를 찾습니다.',
  },
  credentials: [
    {
      name: 'token',
      label: { en: 'Access token', ko: '액세스 토큰' },
      hint: {
        en: 'From the Acme console.',
        ko: '에이크미 콘솔에서 발급합니다.',
      },
    },
  ],
  tools: [
    {
      id: 'acme_maps.search',
      access: 'read',
      title: 'Acme place search',
      summary: 'Search places on Acme Maps.',
      description: '에이크미 장소 검색',
      input: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        additionalProperties: false,
      },
      output: { type: 'object', properties: { places: { type: 'array' } } },
      parse: (input) => input,
      run: async () => ({
        status: 200,
        data: { places: [] },
        providerAttempts: 1,
      }),
    },
  ],
};
useIntegrations([...builtIn, acme]);

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const summary = {
  id: 'acme_maps',
  kind: 'platform_key',
  access: 'public',
  platform_configured: false,
};
const routes = {
  'GET integrations': () => [summary],
  'GET integrations/acme_maps': () => ({ ...summary, workspaces: [] }),
  'GET workspaces': () => ({ items: [], next_cursor: null }),
  'GET providers': () => [{ id: 'acme_maps', fields: ['token'] }],
  'GET workspaces/w1': () => ({
    id: 'w1',
    name: 'Space',
    quota: { limit: null, source: 'default', used: 0, remaining: null },
    rate_limits: [],
    integrations: [
      {
        id: 'acme_maps',
        kind: 'platform_key',
        allowed: true,
        key_source: null,
        uses: 'none',
        platform_available: false,
      },
    ],
  }),
  'GET tools': () => [
    {
      id: 'acme_maps.search',
      provider: 'acme_maps',
      title: 'Acme place search',
      summary: 'Search places on Acme Maps.',
      description: '에이크미 장소 검색',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
  'GET workspaces/w1/credentials': () => [],
};

for (const [language, name, label, hint] of [
  ['en-US', 'Acme Maps', 'Access token', 'From the Acme console.'],
  ['ko-KR', '에이크미 지도', '액세스 토큰', '에이크미 콘솔에서 발급합니다.'],
]) {
  test(`${language}: the integrations list and the integration page name it and show its key form`, async () => {
    const { app, document } = boot({
      routes,
      session: signedIn,
      hash: '#/integrations',
      language,
    });
    await app.start();
    const card = await waitFor(
      () => document.querySelector('[data-integration=acme_maps]'),
      'card',
    );
    assert.equal(card.querySelector('h3').textContent, name);
    await app.navigate('#/integrations/acme_maps');
    const form = await waitFor(
      () => document.querySelector('[data-section=platform-key] form'),
      'key form',
    );
    assert.equal(document.getElementById('page-title').textContent, name);
    assert.equal(
      form.querySelector('label[for=platform-acme_maps-token]').textContent,
      label,
    );
  });

  test(`${language}: its workspace page shows its name, description, tools and a labelled key field with its hint`, async () => {
    const { app, document } = boot({
      routes,
      session: signedIn,
      hash: '#/workspaces/w1/integrations/acme_maps',
      language,
    });
    await app.start();
    const page = await waitFor(
      () => document.querySelector('[data-page=workspace-integration]'),
      'page',
    );
    const header = page.querySelector('[data-section=header]');
    assert.equal(
      header.querySelector('.integration-head__name').textContent,
      name,
    );
    assert.equal(
      header.querySelector('.provider-icon').textContent,
      [...name][0].toUpperCase(),
    );
    assert.equal(
      header.querySelector('.integration-head__lead').textContent,
      language === 'en-US'
        ? 'Find places on Acme Maps.'
        : '에이크미 지도에서 장소를 찾습니다.',
    );
    assert.ok(page.querySelector('[data-tool="acme_maps.search"]'));
    page
      .querySelector('[data-section=own-keys] [data-action=add-own-key]')
      .click();
    const field = await waitFor(
      () =>
        document.querySelector('#key-connection-token')?.closest('.ds-field'),
      'key field',
    );
    assert.equal(field.querySelector('label').textContent, label);
    assert.equal(field.querySelector('.ds-field__hint').textContent, hint);
    assert.equal(document.querySelector('#key-connection-label').value, name);
  });
}
