// Plugin screens (core plugins.js `dashboard`): config.json lists module paths, the app imports them, adds their nav entries and views.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, tick } from './helpers.js';

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
};
const signedIn = { 'gori-admin-key': ADMIN_KEY };
const emptyRoutes = {
  'GET usage': () => [],
  'GET executions': () => ({ items: [], next_cursor: null }),
  'GET workspaces': () => ({ items: [], next_cursor: null }),
  'GET audit': () => ({ items: [], next_cursor: null }),
};
const modules = [
  '/admin/cloud/index.js',
  'https://evil.test/x.js',
  '//evil.test/y.js',
  '/admin/cloud/broken.js',
];

function setup(hash = '', language = 'en-US') {
  const loaded = [];
  const load = async (url) => {
    loaded.push(url);
    if (url.endsWith('broken.js')) throw new TypeError('failed to fetch');
    return {
      default: {
        nav: [
          {
            route: 'billing',
            icon: 'layers',
            label: { en: 'Billing', ko: '결제' },
          },
        ],
        // Text from the server stays text: the view builds DOM, never HTML.
        views: {
          billing: async (ctx, route) =>
            ctx.document.createTextNode(
              `<b>billing ${route.params.segments.join(',')}</b>`,
            ),
          workspaces: async (ctx) => ctx.document.createTextNode('shadow'),
        },
      },
    };
  };
  return {
    loaded,
    ...boot({
      routes: {
        ...emptyRoutes,
        'GET config.json': () => ({ name: 'Gori', modules }),
      },
      session: signedIn,
      hash,
      language,
      load,
    }),
  };
}

test('a plugin module adds a nav entry and a screen; only same-origin paths are imported and a failing one is left out', async () => {
  const { app, document, loaded } = setup('#/billing/acme');
  await app.start();
  await settle();
  assert.deepEqual(loaded, ['/admin/cloud/index.js', '/admin/cloud/broken.js']);
  const links = [...document.querySelectorAll('.ds-nav .ds-nav__link')];
  assert.deepEqual(links.map((link) => link.getAttribute('href')).slice(-2), [
    '#/audit',
    '#/billing',
  ]);
  assert.equal(links.at(-1).textContent, 'Billing');
  assert.equal(
    document.querySelector('[aria-current=page]').getAttribute('href'),
    '#/billing',
  );
  assert.equal(document.querySelector('h1').textContent, 'Billing');
  assert.match(
    document.querySelector('#main').textContent,
    /<b>billing acme<\/b>/,
  );
  assert.equal(document.querySelector('#main b'), null);
});

test('a plugin view never replaces a core route, and labels follow the language', async () => {
  const { app, document } = setup('#/workspaces', 'ko-KR');
  await app.start();
  await settle();
  assert.doesNotMatch(document.querySelector('#main').textContent, /shadow/);
  assert.equal(
    [...document.querySelectorAll('.ds-nav .ds-nav__link')].at(-1).textContent,
    '결제',
  );
});

test('without modules in config.json nothing is imported', async () => {
  let imported = false;
  const { app, document } = boot({
    routes: emptyRoutes,
    session: signedIn,
    hash: '#/billing',
    load: async () => {
      imported = true;
    },
  });
  await app.start();
  assert.equal(imported, false);
  assert.match(document.querySelector('h1').textContent, /not found/i);
});

test("a module's messages join the catalogs in both languages, and never replace a core string", async () => {
  for (const [language, expected] of [
    ['en-US', 'Billing for acme'],
    ['ko-KR', 'acme 결제'],
  ]) {
    const load = async () => ({
      default: {
        messages: {
          en: { 'billing.lead': 'Billing for {name}', 'nav.audit': 'Hijacked' },
          ko: { 'billing.lead': '{name} 결제' },
          xx: { 'billing.lead': 'ignored' },
        },
        views: {
          billing: async (ctx) =>
            ctx.document.createTextNode(
              ctx.i18n.t('billing.lead', { name: 'acme' }),
            ),
        },
      },
    });
    const { app, document } = boot({
      routes: {
        ...emptyRoutes,
        'GET config.json': () => ({ modules: ['/admin/cloud/index.js'] }),
      },
      session: signedIn,
      hash: '#/billing',
      language,
      load,
    });
    await app.start();
    await settle();
    assert.match(
      document.querySelector('#main').textContent,
      new RegExp(expected),
    );
    assert.doesNotMatch(
      document.querySelector('.ds-nav').textContent,
      /Hijacked/,
    );
  }
});
