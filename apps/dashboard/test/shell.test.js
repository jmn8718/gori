import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ADMIN_KEY, boot, json, tick } from './helpers.js';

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

test('index.html has one module script and no inline script or style', () => {
  const html = readFileSync(
    new URL('../public/index.html', import.meta.url),
    'utf8',
  );
  assert.equal((html.match(/<script\b/g) ?? []).length, 1);
  assert.match(html, /<script type="module" src="js\/main\.js"><\/script>/);
  assert.doesNotMatch(html, /<style\b|\sstyle=|\son[a-z]+=/i);
  for (const href of [
    'vendor/tokens.css',
    'vendor/gori.css',
    'vendor/ui.css',
    'css/app.css',
  ])
    assert.ok(html.includes(href), href);
  assert.match(html, /data-accent="gori"/);
});

test('the shell shows navigation, marks the current page and focuses the heading on each route change', async () => {
  const { app, document, window } = boot({
    routes: emptyRoutes,
    session: signedIn,
  });
  await app.start();
  const links = [...document.querySelectorAll('.ds-nav .ds-nav__link')];
  assert.deepEqual(
    links.map((link) => link.getAttribute('href')),
    ['#/', '#/workspaces', '#/integrations', '#/executions', '#/audit'],
  );
  assert.equal(
    document.querySelector('[aria-current=page]').getAttribute('href'),
    '#/',
  );
  assert.equal(document.activeElement, document.querySelector('h1'));
  await app.navigate('#/executions');
  assert.equal(
    document.querySelector('[aria-current=page]').getAttribute('href'),
    '#/executions',
  );
  assert.match(document.querySelector('h1').textContent, /Executions/);
  assert.equal(document.activeElement, document.querySelector('h1'));
  assert.equal(window.location.hash, '#/executions');
});

test('an unknown route shows a not-found page inside the shell', async () => {
  const { app, document } = boot({
    routes: emptyRoutes,
    session: signedIn,
    hash: '#/nope',
  });
  await app.start();
  assert.match(document.querySelector('h1').textContent, /not found/i);
  assert.ok(document.querySelector('.ds-app__sidebar'));
});

test('there is no top bar: the title is for screen readers, sign-out and Settings sit at the foot of the sidebar', async () => {
  const { app, document } = boot({ routes: emptyRoutes, session: signedIn });
  await app.start();
  assert.equal(
    document.querySelector('.ds-app__bar, header'),
    null,
    'no top bar',
  );
  // The page head is visually hidden on wide screens and a sticky bar on small ones (app.css).
  const head = document.querySelector('.ds-app__main .page-head');
  assert.ok(
    head.querySelector('.ds-app__toggle'),
    'the drawer toggle is in the page head',
  );
  assert.equal(
    head.querySelector('#page-title').textContent,
    'Overview',
    'the title sits beside the toggle',
  );
  const foot = document.querySelector('.ds-app__sidebar .sidebar-foot');
  const settings = foot.querySelector('[data-nav=settings]');
  assert.equal(settings.getAttribute('href'), '#/settings');
  assert.equal(settings.textContent, 'Settings');
  assert.equal(
    foot.querySelector('[data-action=signout]').textContent,
    'Sign out',
  );
  assert.equal(
    document.querySelector('[data-action=theme], [data-action=language]'),
    null,
    'no preferences in the shell',
  );
  assert.equal(
    document.querySelector('[data-action=account-menu], [data-menu=account]'),
    null,
    'admin mode has no account menu',
  );
});

test('a 401 from any call returns to sign-in with the expired message and clears the session', async () => {
  const views = {
    overview: async (ctx) => {
      await ctx.api.get('usage');
      return ctx.document.createTextNode('never shown');
    },
    workspaces: async () => document.createTextNode('x'),
    workspace: async () => document.createTextNode('x'),
    executions: async () => document.createTextNode('x'),
    audit: async () => document.createTextNode('x'),
    notfound: async () => document.createTextNode('x'),
  };
  const { app, document, window, text } = boot({
    routes: {
      ...emptyRoutes,
      'GET usage': () => json({ error: 'unauthorized' }, 401),
    },
    session: signedIn,
    views,
  });
  await app.start();
  await settle();
  assert.ok(document.querySelector('input[type=password]'));
  assert.match(text(), /session has expired/i);
  assert.doesNotMatch(text(), /never shown/);
  assert.equal(window.sessionStorage.getItem('gori-admin-key'), null);
});

test('sign out clears the session, shows sign-in and resets the path to home', async () => {
  const { app, document, window } = boot({
    routes: emptyRoutes,
    session: signedIn,
    hash: '#/audit',
  });
  await app.start();
  document.querySelector('[data-action=signout]').click();
  await settle();
  assert.equal(window.sessionStorage.length, 0);
  assert.ok(document.querySelector('input[type=password]'));
  assert.equal(window.location.hash, '#/');
});

test('the language switch re-renders in Korean and persists the choice', async () => {
  const { app, document, window } = boot({
    routes: emptyRoutes,
    session: signedIn,
  });
  await app.start();
  assert.match(document.querySelector('.ds-nav').textContent, /Workspaces/);
  await app.navigate('#/settings');
  assert.equal(document.querySelector('h1').textContent, 'Settings');
  assert.equal(
    document.querySelector('[data-nav=settings]').getAttribute('aria-current'),
    'page',
  );
  const select = document.querySelector('select[data-action=language]');
  assert.deepEqual(
    [...select.options].map((option) => [option.value, option.textContent]),
    [
      ['en', 'English'],
      ['ko', '한국어'],
    ],
  );
  assert.equal(
    document.querySelector(`label[for=${select.id}]`).textContent,
    'Language',
  );
  select.value = 'ko';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();
  assert.match(document.querySelector('.ds-nav').textContent, /워크스페이스/);
  assert.equal(window.localStorage.getItem('gori-lang'), 'ko');
  assert.equal(document.documentElement.getAttribute('lang'), 'ko');
  assert.equal(
    document.querySelector('select[data-action=language]').value,
    'ko',
  );
  assert.equal(document.querySelector('h1').textContent, '설정');
});

test('the browser language picks Korean on first visit', async () => {
  const { app, document } = boot({
    routes: emptyRoutes,
    session: signedIn,
    language: 'ko-KR',
  });
  await app.start();
  assert.match(document.querySelector('.ds-nav').textContent, /워크스페이스/);
});

test('the theme choice on Settings persists and sets data-theme', async () => {
  const { app, document, window } = boot({
    routes: emptyRoutes,
    session: signedIn,
    hash: '#/settings',
  });
  await app.start();
  const theme = document.querySelector('select[data-action=theme]');
  assert.deepEqual(
    [...theme.options].map((option) => option.textContent),
    ['Light', 'Dark'],
  );
  for (const value of ['dark', 'light']) {
    theme.value = value;
    theme.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(document.documentElement.getAttribute('data-theme'), value);
    assert.equal(window.localStorage.getItem('gori-theme'), value);
  }
  const { app: second, document: secondDocument } = boot({
    routes: emptyRoutes,
    session: signedIn,
    local: { 'gori-theme': 'dark' },
  });
  await second.start();
  assert.equal(
    secondDocument.documentElement.getAttribute('data-theme'),
    'dark',
  );
});

test('a slow response that resolves after navigating away is never rendered (Review Focus 4)', async () => {
  let release;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const views = {
    overview: async (ctx) => {
      await slow;
      return ctx.document.createTextNode('SLOW OVERVIEW CONTENT');
    },
    workspaces: async (ctx) =>
      ctx.document.createTextNode('FAST WORKSPACES CONTENT'),
    workspace: async () => document.createTextNode('x'),
    executions: async () => document.createTextNode('x'),
    audit: async () => document.createTextNode('x'),
    notfound: async () => document.createTextNode('x'),
  };
  const { app, document, text } = boot({
    routes: emptyRoutes,
    session: signedIn,
    views,
  });
  const first = app.start();
  await settle();
  await app.navigate('#/workspaces');
  release();
  await first;
  await settle();
  assert.match(text(), /FAST WORKSPACES CONTENT/);
  assert.doesNotMatch(text(), /SLOW OVERVIEW CONTENT/);
  assert.equal(
    document.querySelector('[aria-current=page]').getAttribute('href'),
    '#/workspaces',
  );
});

test('a view that fails shows the error code with Retry, and Retry renders again', async () => {
  let attempts = 0;
  const views = {
    overview: async (ctx) => {
      attempts += 1;
      if (attempts === 1) {
        const error = Object.assign(new Error('boom'), {
          name: 'ApiError',
          code: 'internal_error',
          status: 500,
        });
        throw error;
      }
      return ctx.document.createTextNode('RECOVERED');
    },
    workspaces: async () => document.createTextNode('x'),
    workspace: async () => document.createTextNode('x'),
    executions: async () => document.createTextNode('x'),
    audit: async () => document.createTextNode('x'),
    notfound: async () => document.createTextNode('x'),
  };
  const { app, document, text } = boot({
    routes: emptyRoutes,
    session: signedIn,
    views,
  });
  await app.start();
  assert.match(document.querySelector('main').textContent, /internal_error/);
  assert.equal(
    document.querySelector('main code').textContent,
    'internal_error',
  );
  document.querySelector('[data-action=retry]').click();
  await settle();
  assert.match(text(), /RECOVERED/);
});

test('the sidebar brand shows the favicon mark and the platform name from config.json, and is not a link', async () => {
  const { app, document } = boot({
    routes: {
      ...emptyRoutes,
      'GET config.json': () => ({ name: 'Acme Cloud' }),
    },
    session: signedIn,
  });
  await app.start();
  const brand = document.querySelector('.ds-brand');
  assert.notEqual(brand.tagName, 'A');
  assert.equal(brand.querySelector('img').getAttribute('src'), 'favicon.svg');
  assert.equal(
    document.querySelector('link[rel=icon]').getAttribute('href'),
    'favicon.svg',
  );
  assert.equal(brand.textContent, 'Acme Cloud');
  assert.match(document.title, /Acme Cloud/);
});

test('without config.json the brand is Gori', async () => {
  const { app, document } = boot({ routes: emptyRoutes, session: signedIn });
  await app.start();
  assert.equal(document.querySelector('.ds-brand').textContent, 'Gori');
});
