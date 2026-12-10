import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const summary = (id, kind, access, over = {}) => ({
  id,
  kind,
  access,
  platform_configured: false,
  ...over,
});

function setup(hash, { integrations = {} } = {}) {
  const state = {
    list: [
      summary('other_search', 'platform_key', 'public', {
        platform_configured: true,
      }),
      summary('kakao_search', 'platform_key', 'private'),
      summary('dart', 'own_key_only', 'public'),
      summary('google', 'oauth', 'private'),
    ],
    detail: { ...integrations },
    keys: [],
    keyDeletes: 0,
    keySources: [],
    workspace: {
      id: 'w1',
      name: 'Acme',
      quota: { limit: null, source: 'default', used: 0, remaining: null },
      rate_limits: [],
      integrations: [
        {
          id: 'other_search',
          kind: 'platform_key',
          allowed: true,
          key_source: null,
          uses: 'platform',
        },
        {
          id: 'kakao_search',
          kind: 'platform_key',
          allowed: false,
          key_source: null,
          uses: 'none',
        },
        {
          id: 'dart',
          kind: 'own_key_only',
          allowed: true,
          key_source: null,
          uses: 'own',
        },
        {
          id: 'google',
          kind: 'oauth',
          allowed: false,
          key_source: null,
          uses: null,
        },
      ],
    },
  };
  const detail = (id) =>
    state.detail[id] ?? state.list.find((item) => item.id === id);
  const routes = {
    'GET integrations': () => state.list,
    'GET workspaces': () => ({
      items: [
        { id: 'w1', name: 'Acme', created_at: 'now' },
        { id: 'w2', name: 'Beta', created_at: 'now' },
      ],
      next_cursor: null,
    }),
    'GET providers': () => [
      { id: 'other_search', fields: ['clientId', 'clientSecret'] },
      { id: 'kakao_search', fields: ['restApiKey'] },
      { id: 'dart', fields: ['apiKey'] },
    ],
    'GET oauth/providers': () => [
      {
        id: 'google',
        configured: true,
        enabled: true,
        client_id: 'cid',
        scopes: [],
        allowed_scopes: ['openid', 'email'],
        redirect_uri: 'https://g/cb',
      },
    ],
    'GET workspaces/w1': () => state.workspace,
    'GET workspaces/w1/keys': () => [],
    'GET tools': () => [],
    'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
    'GET workspaces/w1/credentials': () => [],
    'GET workspaces/w1/connections': () => [],
    'GET workspaces/w1/oauth-apps': () => [],
    'PUT workspaces/w1/integrations/kakao_search': (url, options) => {
      const body = JSON.parse(options.body);
      state.keySources.push(body);
      return { provider: 'kakao_search', ...body };
    },
    'PUT workspaces/w1/integrations/other_search': (url, options) => {
      const body = JSON.parse(options.body);
      state.keySources.push(body);
      return { provider: 'other_search', ...body };
    },
  };
  for (const id of [
    'other_search',
    'kakao_search',
    'dart',
    'google',
    'youtube',
  ]) {
    routes[`GET integrations/${id}`] = () => detail(id);
    routes[`PUT integrations/${id}/key`] = (url, options) => {
      state.keys.push(JSON.parse(options.body));
      state.detail[id] = { ...detail(id), platform_configured: true };
      return { provider: id };
    };
    routes[`DELETE integrations/${id}/key`] = () => {
      state.keyDeletes += 1;
      return { provider: id };
    };
  }
  return { state, ...boot({ routes, session: signedIn, hash }) };
}

const accessCard = (document) =>
  document.querySelector('[data-section=access]');

test('the Integrations page is in the navigation and lists each integration with its key state and access', async () => {
  const { app, document } = setup('#/integrations');
  await app.start();
  const link = [...document.querySelectorAll('.ds-nav__link')].find(
    (item) => item.getAttribute('href') === '#/integrations',
  );
  assert.ok(link && /Integrations/.test(link.textContent));
  const rows = await waitFor(
    () =>
      document.querySelectorAll('[data-integration]').length === 4 && [
        ...document.querySelectorAll('[data-integration]'),
      ],
  );
  const text = (id) =>
    rows.find((row) => row.dataset.integration === id).textContent;
  assert.match(
    text('other_search'),
    /other_search.*Platform key set.*Public: every workspace/,
  );
  assert.match(text('kakao_search'), /No platform key.*Private: no workspace/);
  assert.match(text('dart'), /Each workspace uses its own key.*Public/);
  const kakao = rows.find((row) => row.dataset.integration === 'kakao_search');
  const view = kakao.querySelector('a[data-action=view-integration]');
  assert.equal(view.getAttribute('href'), '#/integrations/kakao_search');
  assert.ok(view.querySelector('svg'));
  assert.equal(view.getAttribute('aria-label'), 'View Kakao Search');
  assert.equal(kakao.querySelector('h3 a'), null, 'the title is plain text');
});

test('the list is grouped into Platform keys, OAuth apps and Own keys, and a ready integration has a green border', async () => {
  const { app, document } = setup('#/integrations');
  await app.start();
  await waitFor(
    () => document.querySelectorAll('[data-integration]').length === 4,
    'list',
  );
  const groups = [...document.querySelectorAll('[data-group]')].map((group) => [
    group.querySelector('h2').textContent,
    [...group.querySelectorAll('[data-integration]')].map(
      (card) => card.dataset.integration,
    ),
  ]);
  assert.deepEqual(groups, [
    ['Platform keys', ['other_search', 'kakao_search']],
    ['OAuth apps', ['google']],
    ['Own keys', ['dart']],
  ]);
  const ready = [...document.querySelectorAll('.credential-card--ready')].map(
    (card) => card.dataset.integration,
  );
  assert.deepEqual(
    ready,
    ['other_search', 'dart'],
    'other_search has its key, dart needs none; kakao_search and google are not set up',
  );
});

test("YouTube shows Google's app under a shared note, says it is off without its scope, and its card says so", async () => {
  const youtube = summary('youtube', 'oauth', 'public', {
    oauth_provider: 'google',
  });
  const { app, document, state } = setup('#/integrations/youtube', {
    integrations: { youtube },
  });
  state.list.push(youtube);
  await app.start();
  const section = await waitFor(
    () =>
      document.querySelector(
        '[data-section=platform-key] [data-provider=google]',
      ) && document.querySelector('[data-section=platform-key]'),
    'google app',
  );
  assert.match(
    section.querySelector('[data-borrows=google]').textContent,
    /YouTube connects through the Google OAuth app/,
  );
  assert.match(
    section.querySelector('[data-borrows-off]').textContent,
    /YouTube is off/,
  );
  await app.navigate('#/integrations');
  const card = await waitFor(
    () => document.querySelector('[data-integration=youtube]'),
    'youtube card',
  );
  assert.match(card.textContent, /Not enabled in the Google app/);
  assert.ok(!card.classList.contains('credential-card--ready'));
});

test("the access card shows the startup config's access, read-only, in both languages", async () => {
  const { app, document } = setup('#/integrations/kakao_search');
  await app.start();
  const card = await waitFor(() => accessCard(document), 'access card');
  assert.equal(card.querySelector('[data-access]').dataset.access, 'private');
  assert.match(card.textContent, /Private: no workspace.*gori\.config\.js/);
  assert.equal(
    card.querySelector('form, input, button'),
    null,
    'nothing to change here',
  );
  assert.ok(
    ko['integrations.access.public'] &&
      ko['integrations.access.private'] &&
      ko['integrations.access.hint'],
  );
});

test('the platform key field is empty after submit and never rendered back', async () => {
  const { app, document, window, state } = setup('#/integrations/kakao_search');
  await app.start();
  const form = await waitFor(
    () => document.querySelector('[data-section=platform-key] form'),
    'key form',
  );
  const input = form.querySelector('[name=restApiKey]');
  assert.equal(input.type, 'password');
  fill(window, input, 'PLATFORM-SECRET');
  submit(window, form);
  await waitFor(() => state.keys.length === 1, 'put');
  assert.deepEqual(state.keys[0], {
    secrets: { restApiKey: 'PLATFORM-SECRET' },
  });
  assert.equal(input.value, '');
  await waitFor(
    () =>
      /Platform key set/.test(
        document.querySelector('[data-section=platform-key]')?.textContent ??
          '',
      ),
    'refreshed',
  );
  assert.ok(!document.body.textContent.includes('PLATFORM-SECRET'));
  assert.equal(
    document.querySelector('[data-section=platform-key] [name=restApiKey]')
      .value,
    '',
  );
});

test('removing the platform key asks first, then deletes it', async () => {
  const { app, document, state } = setup('#/integrations/other_search');
  await app.start();
  const remove = await waitFor(
    () =>
      document.querySelector(
        '[data-section=platform-key] [data-action=remove]',
      ),
    'remove',
  );
  remove.click();
  const confirm = await waitFor(
    () => document.querySelector('dialog [data-action=confirm-remove]'),
    'confirm',
  );
  assert.equal(state.keyDeletes, 0);
  confirm.click();
  await waitFor(() => state.keyDeletes === 1, 'delete');
});

test('dart shows no platform key form', async () => {
  const { app, document } = setup('#/integrations/dart');
  await app.start();
  await waitFor(() => accessCard(document), 'access card');
  assert.equal(
    document.querySelector('[data-section=platform-key] form'),
    null,
  );
  assert.match(
    document.querySelector('main').textContent,
    /Each workspace uses its own key/,
  );
});

test('google shows the OAuth app form on the page without an enabled toggle', async () => {
  const { app, document } = setup('#/integrations/google');
  await app.start();
  const card = await waitFor(
    () => document.querySelector('[data-provider=google]'),
    'oauth card',
  );
  assert.ok(!/Enabled|Disabled/.test(card.textContent));
  const form = card.querySelector('form');
  assert.equal(
    form.querySelector('[name=client_id]').value.includes('cid'),
    true,
  );
  assert.equal(form.querySelector('[name=enabled]'), null);
  assert.ok(accessCard(document));
});

test('the workspace Integrations tab shows one box per integration with its state, and a box opens the integration page', async () => {
  const { app, document } = setup('#/workspaces/w1?tab=integrations');
  await app.start();
  const section = await waitFor(
    () => document.querySelector('[data-section=integrations]'),
    'section',
  );
  assert.deepEqual(
    [...section.querySelectorAll('.credential-tiles > [data-integration]')].map(
      (box) => box.dataset.integration,
    ),
    ['other_search', 'kakao_search', 'dart', 'google'],
  );
  const box = (id) => section.querySelector(`[data-integration=${id}]`);
  const chip = (id) => box(id).querySelector('[data-status]').title;
  assert.equal(box('other_search').tagName, 'BUTTON');
  assert.equal(
    box('other_search').querySelector('.provider-icon').textContent,
    'O',
  );
  assert.equal(
    box('other_search').querySelector('.credential-tile__name').textContent,
    'other_search',
  );
  assert.deepEqual(
    ['other_search', 'kakao_search', 'dart', 'google'].map(chip),
    ['Connected', '', '', ''],
    'other_search uses the Gori key; the rest have nothing or are off',
  );
  assert.equal(box('dart').getAttribute('aria-label'), 'OpenDART');
  assert.equal(
    section.querySelector('select'),
    null,
    'the key source is on the integration page',
  );
  box('kakao_search').click();
  await waitFor(
    () => document.querySelector('[data-page=workspace-integration]'),
    'integration page',
  );
  assert.equal(
    document.defaultView.location.hash,
    '#/workspaces/w1/integrations/kakao_search',
  );
});

test('an allowed key integration with no key shows no chip; with none enabled the tab says so', async () => {
  const some = setup('#/workspaces/w1?tab=integrations');
  some.state.workspace.integrations = [
    {
      id: 'kakao_search',
      kind: 'platform_key',
      allowed: true,
      key_source: null,
      uses: 'none',
    },
  ];
  await some.app.start();
  assert.equal(
    (
      await waitFor(
        () =>
          some.document.querySelector(
            '[data-integration=kakao_search] [data-status]',
          ),
        'box',
      )
    ).textContent,
    '',
  );
  const none = setup('#/workspaces/w1?tab=integrations');
  none.state.workspace.integrations = [];
  await none.app.start();
  await waitFor(
    () =>
      /No integrations are enabled for this workspace yet/.test(
        none.document.querySelector('main').textContent,
      ),
    'empty state',
  );
  assert.equal(none.document.querySelectorAll('[data-integration]').length, 0);
});

test('a key integration page shows access, and its header + (only with a platform key) switches to the platform key', async () => {
  const off = setup('#/workspaces/w1/integrations/kakao_search');
  await off.app.start();
  const page = await waitFor(
    () => off.document.querySelector('[data-page=workspace-integration]'),
    'page',
  );
  assert.match(
    page.querySelector('[data-section=allowed]').textContent,
    /Not allowed/,
  );
  assert.equal(
    page.querySelector('select[name=key_source]'),
    null,
    'no key picker',
  );
  assert.equal(
    page.querySelector('[data-section=header] [data-action=connect]'),
    null,
    'not allowed: nothing to switch',
  );
  const { app, document, state } = setup(
    '#/workspaces/w1/integrations/other_search',
  );
  state.workspace.integrations[0] = {
    ...state.workspace.integrations[0],
    uses: 'own',
    platform_available: true,
  };
  await app.start();
  const use = await waitFor(
    () => document.querySelector('[data-section=header] [data-action=connect]'),
    'use the Gori key',
  );
  assert.equal(use.getAttribute('aria-label'), 'Use the Gori key');
  assert.doesNotMatch(
    document.querySelector('[data-section=own-keys]').textContent,
    /In use/,
    'the own-keys row has no status chip',
  );
  use.click();
  await waitFor(() => state.keySources.length === 1, 'put');
  assert.deepEqual(state.keySources, [{ key_source: 'platform' }]);
  const none = setup('#/workspaces/w1/integrations/other_search');
  none.state.workspace.integrations[0] = {
    ...none.state.workspace.integrations[0],
    uses: 'own',
    platform_available: false,
  };
  await none.app.start();
  await waitFor(
    () => none.document.querySelector('[data-section=own-keys]'),
    'own-key row',
  );
  assert.equal(
    none.document.querySelector('[data-section=header] [data-action=connect]'),
    null,
    'no platform key: no +',
  );
});

test('only key integrations offer a key source: OpenDART has nothing to choose, and OAuth pages connect per app instead', async () => {
  const dart = setup('#/workspaces/w1/integrations/dart');
  await dart.app.start();
  // OpenDART only ever uses the workspace's own keys, so its page lists them and offers no choice.
  await waitFor(
    () =>
      dart.document.querySelector(
        '[data-page=workspace-integration] [data-section=key-connections]',
      ),
    'dart keys',
  );
  assert.equal(dart.document.querySelector('select[name=key_source]'), null);
  const google = setup('#/workspaces/w1/integrations/google');
  google.state.workspace.integrations[3].uses = 'platform';
  await google.app.start();
  await waitFor(
    () => google.document.querySelector('[data-page=workspace-integration]'),
    'page',
  );
  assert.equal(
    google.document.querySelector('select[name=key_source]'),
    null,
    'an OAuth page has no key picker',
  );
});

test('the old #/providers hash goes to #/integrations', async () => {
  const { app, document, window } = setup('#/providers');
  await app.start();
  await waitFor(
    () => document.querySelectorAll('[data-integration]').length === 4,
    'list',
  );
  assert.equal(window.location.hash, '#/integrations');
  assert.equal(
    document
      .querySelector('.ds-nav__link[aria-current=page]')
      .getAttribute('href'),
    '#/integrations',
  );
});

test('the catalogs match and the integration views never insert HTML', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  for (const file of [
    'integrations.js',
    'integration.js',
    'workspace-integrations.js',
  ]) {
    const source = readFileSync(
      new URL(`../public/js/views/${file}`, import.meta.url),
      'utf8',
    );
    assert.ok(
      !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source),
      file,
    );
  }
});

test('an integration page has no back link, and the key and access cards are spaced and padded', async () => {
  const { app, document } = setup('#/integrations/other_search');
  await app.start();
  const access = await waitFor(
    () => document.querySelector('[data-section=access]'),
    'access',
  );
  assert.ok(
    !/All integrations/.test(document.querySelector('main').textContent),
  );
  assert.ok(
    !/Workspaces without their own key use this one|Off by default/.test(
      document.querySelector('main').textContent,
    ),
    'no hint lines under the card titles',
  );
  assert.ok(
    access.classList.contains('credential-card'),
    'the access card has the card padding',
  );
  assert.ok(
    access.parentElement.classList.contains('card-stack'),
    'the cards are spaced apart',
  );
  assert.equal(
    document.querySelector('[data-section=platform-key]').parentElement,
    access.parentElement,
  );
  const head = document.querySelector('[data-section=platform-key] .card-head');
  assert.equal(head.querySelector('h2').textContent, 'Platform key');
  assert.ok(
    head.querySelector('.ds-badge, .ds-chip, [class*=badge]'),
    'the key state sits beside the title',
  );
  assert.equal(access.querySelectorAll('h2').length, 1, 'one Access heading');
});

// All / Connected, tool counts and active counts on the workspace's Integrations tab.
const listed = (document) =>
  [
    ...document.querySelectorAll(
      '[data-section=integrations] .credential-tiles > [data-integration]',
    ),
  ]
    .filter((box) => !box.hidden)
    .map((box) => box.dataset.integration);

test('each card shows its tool count, and a key integration with saved keys or the Gori key is Connected, with a check', async () => {
  const { app, document } = boot({
    session: signedIn,
    hash: '#/workspaces/w1?tab=integrations',
    routes: {
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        quota: { limit: null, source: 'default', used: 0, remaining: null },
        rate_limits: [],
        integrations: [
          {
            id: 'kakao_search',
            kind: 'platform_key',
            allowed: true,
            key_source: 'own',
            uses: 'own',
          },
          {
            id: 'other_search',
            kind: 'platform_key',
            allowed: true,
            key_source: null,
            uses: 'platform',
          },
        ],
      }),
      'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
      'GET tools': () => [
        { id: 'kakao_search.search_places', provider: 'kakao_search' },
        { id: 'other_search.search_news', provider: 'other_search' },
        { id: 'other_search.other', provider: 'other_search' },
      ],
      'GET workspaces/w1/credentials': () => [
        { id: 'k1', provider: 'kakao_search', label: 'A' },
        { id: 'k2', provider: 'kakao_search', label: 'B' },
      ],
    },
  });
  await app.start();
  const box = (id) => document.querySelector(`[data-integration=${id}]`);
  await waitFor(
    () => box('kakao_search')?.querySelector('[data-meta]'),
    'meta',
  );
  assert.equal(
    box('kakao_search').querySelector('[data-meta]').textContent,
    '1 tool',
  );
  assert.equal(
    box('other_search').querySelector('[data-meta]').textContent,
    '2 tools',
  );
  assert.equal(
    box('kakao_search').querySelector('[data-status]').title,
    'Connected',
  );
  assert.equal(
    box('kakao_search').querySelector('[data-status]').textContent,
    '',
    'the check alone, no text',
  );
  assert.ok(
    box('kakao_search').querySelector('[data-status] .ds-badge--ok svg'),
    'a check icon',
  );
  assert.equal(
    box('kakao_search').getAttribute('aria-label'),
    'Kakao Search, Connected',
  );
  assert.equal(
    box('kakao_search').querySelector('.credential-tile__text [data-status]'),
    null,
    'the chip sits beside the text, on the right',
  );
  assert.equal(
    box('other_search').querySelector('[data-status]').title,
    'Connected',
    'the Gori key in use',
  );
});

test('All and Connected filter the cards with their counts, and the choice is kept in the link', async () => {
  const { app, document, window } = boot({
    session: signedIn,
    hash: '#/workspaces/w1?tab=integrations',
    routes: {
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        quota: { limit: null, source: 'default', used: 0, remaining: null },
        rate_limits: [],
        integrations: [
          {
            id: 'other_search',
            kind: 'platform_key',
            allowed: true,
            key_source: null,
            uses: 'platform',
          },
          {
            id: 'kakao_search',
            kind: 'platform_key',
            allowed: true,
            key_source: 'own',
            uses: 'own',
          },
          {
            id: 'dart',
            kind: 'own_key_only',
            allowed: true,
            key_source: null,
            uses: 'none',
          },
        ],
      }),
      'GET tools': () => [],
      'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
      'GET workspaces/w1/credentials': () => [
        { id: 'k1', provider: 'kakao_search', label: 'A' },
      ],
    },
  });
  await app.start();
  const filter = (name) =>
    waitFor(() => document.querySelector(`[data-filter=${name}]`), name);
  assert.equal((await filter('all')).textContent, 'All3');
  assert.equal((await filter('connected')).textContent, 'Connected2');
  assert.equal((await filter('all')).getAttribute('aria-pressed'), 'true');
  (await filter('connected')).click();
  assert.deepEqual(listed(document), ['other_search', 'kakao_search']);
  assert.equal(
    (await filter('connected')).getAttribute('aria-pressed'),
    'true',
  );
  assert.match(window.location.hash, /show=connected/);
});

test('a link with show=connected opens on Connected; a failed key list still shows the cards without counts', async () => {
  const { app, document } = boot({
    session: signedIn,
    hash: '#/workspaces/w1?tab=integrations&show=connected',
    routes: {
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        quota: { limit: null, source: 'default', used: 0, remaining: null },
        rate_limits: [],
        integrations: [
          {
            id: 'other_search',
            kind: 'platform_key',
            allowed: true,
            key_source: null,
            uses: 'platform',
          },
          {
            id: 'dart',
            kind: 'own_key_only',
            allowed: true,
            key_source: null,
            uses: 'none',
          },
        ],
      }),
      'GET tools': () => [],
      'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
      'GET workspaces/w1/credentials': () =>
        json({ error: 'internal_error' }, 500),
    },
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-integration=dart]'),
    'cards',
  );
  assert.deepEqual(
    listed(document),
    ['other_search'],
    'the Gori key in use counts as connected',
  );
  assert.equal(
    document.querySelector('[data-integration=dart] [data-status]').textContent,
    '',
  );
});

test('an OAuth card is Connected only by active connections to its own integration, not by the same Google account on another', async () => {
  const { app, document } = boot({
    session: signedIn,
    hash: '#/workspaces/w1?tab=integrations',
    routes: {
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        quota: { limit: null, source: 'default', used: 0, remaining: null },
        rate_limits: [],
        integrations: [
          {
            id: 'gmail',
            kind: 'oauth',
            oauth_provider: 'google',
            allowed: true,
            key_source: null,
            uses: 'platform',
          },
          {
            id: 'youtube',
            kind: 'oauth',
            oauth_provider: 'google',
            allowed: true,
            key_source: null,
            uses: 'platform',
          },
        ],
      }),
      'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
      'GET tools': () => [{ id: 'youtube.search_videos', provider: 'youtube' }],
      'GET workspaces/w1/credentials': () => [],
      'GET workspaces/w1/connections': () => [
        {
          id: 'c1',
          user_id: '',
          provider: 'google',
          integration: 'youtube',
          label: 'work',
          status: 'active',
        },
        {
          id: 'c2',
          user_id: '',
          provider: 'google',
          integration: 'gmail',
          label: 'old',
          status: 'pending',
        },
      ],
    },
  });
  await app.start();
  const box = (id) => document.querySelector(`[data-integration=${id}]`);
  await waitFor(
    () => box('youtube')?.querySelector('[data-status]')?.title === 'Connected',
    'chip',
  );
  assert.notEqual(
    box('gmail').querySelector('[data-status]').title,
    'Connected',
    'a pending Gmail connection and an active YouTube one leave Gmail unconnected',
  );
});

test('the operator dashboard has no Approvals tab: ?tab=approvals opens the overview (#77)', async () => {
  const { app, document } = setup('#/workspaces/w1?tab=approvals');
  await app.start();
  await waitFor(
    () => document.querySelector('.workspace-tabs [aria-current=page]'),
    'tabs',
  );
  assert.equal(document.querySelector('[data-tab=approvals]'), null);
  assert.equal(
    document.querySelector('.workspace-tabs [aria-current=page]').dataset.tab,
    'overview',
  );
});
