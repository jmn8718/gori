import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ADMIN_KEY,
  boot,
  catalog as info,
  fill,
  submit,
  waitFor,
} from './helpers.js';
import { buildHash, parseHash } from '../public/js/router.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';
import builtIn from '../../../packages/integrations/src/index.js';
import {
  tools as catalog,
  useIntegrations,
} from '../../../packages/core/src/catalog.js';

useIntegrations(builtIn);

const quota = {
  limit: null,
  source: null,
  period: '2026-12',
  used: 0,
  remaining: null,
  resets_at: '2027-01-01T00:00:00.000Z',
};
const connection = (over) => ({
  id: 'c1',
  user_id: '',
  provider: 'google',
  integration: 'gmail',
  label: 'work',
  account_ref: 'work@example.com',
  status: 'active',
  oauth_app: 'platform',
  created_at: '2026-11-20T10:00:00.000Z',
  ...over,
});
const tools = [
  {
    id: 'kakao_search.search_places',
    provider: 'kakao_search',
    title: 'Kakao place search',
    summary: 'Search places in Korea by keyword on Kakao Local.',
    description: '카카오 장소 검색',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    id: 'gmail.search_messages',
    provider: 'gmail',
    title: 'Gmail message search',
    summary: 'Search messages in a connected Gmail account (read-only).',
    description: '지메일 메시지 검색',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        max_results: { type: 'integer' },
        connection: { type: 'string' },
      },
      required: ['query'],
    },
  },
  {
    id: 'youtube.search_videos',
    provider: 'youtube',
    title: 'YouTube video search',
    summary: 'Search YouTube videos.',
    description: '유튜브 동영상 검색',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    id: 'instagram.get_profile',
    provider: 'instagram',
    title: 'Instagram profile',
    summary: "The connected account's profile.",
    description: '인스타그램 프로필',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    id: 'gmail.get_message',
    provider: 'gmail',
    title: 'Gmail message',
    summary: 'Read one message from a connected Gmail account (read-only).',
    description: '지메일 메시지 읽기',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
];
const integrations = [
  {
    id: 'kakao_search',
    kind: 'platform_key',
    allowed: true,
    key_source: null,
    uses: 'platform',
    platform_available: true,
  },
  {
    id: 'youtube',
    kind: 'oauth',
    oauth_provider: 'google',
    allowed: true,
    key_source: null,
    uses: 'platform',
    platform_available: true,
  },
  {
    id: 'gmail',
    kind: 'oauth',
    oauth_provider: 'google',
    allowed: true,
    key_source: null,
    uses: 'platform',
    platform_available: true,
  },
  {
    id: 'kakao',
    kind: 'oauth',
    oauth_provider: 'kakao',
    allowed: true,
    key_source: null,
    uses: 'platform',
    platform_available: true,
  },
  {
    id: 'naver',
    kind: 'oauth',
    oauth_provider: 'naver',
    allowed: true,
    key_source: null,
    uses: 'platform',
    platform_available: true,
  },
  {
    id: 'instagram',
    kind: 'oauth',
    oauth_provider: 'instagram',
    allowed: true,
    key_source: null,
    uses: 'platform',
    platform_available: true,
  },
];

function setup(
  mode,
  {
    config,
    hash = '#/workspaces/w1/integrations/gmail',
    connections = [
      connection(),
      connection({ id: 'c2', label: 'home' }),
      connection({ id: 'c3', label: null, status: 'pending' }),
    ],
    policiesFail = false,
    effective = 'required',
    toolList = tools,
    policyList,
  } = {},
) {
  const admin = mode === 'admin';
  const state = {
    connections,
    starts: [],
    renames: [],
    deletes: [],
    keySources: [],
    credentials: [],
    redirects: [],
    signins: [],
    policies: [],
  };
  const routes = {
    'GET workspaces/w1': () =>
      admin
        ? {
            id: 'w1',
            name: 'Acme',
            created_at: '2026-12-01T00:00:00.000Z',
            quota,
            integrations,
          }
        : { id: 'w1', name: 'Acme', quota, integrations },
    'GET workspaces/w1/connections': () => state.connections,
    'GET tools': () => toolList,
    // gmail.get_message stands in for a write tool in the stubbed catalog.
    'GET workspaces/w1/tool-policies': () =>
      policiesFail
        ? new Response('{}', {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        : {
            policies: policyList ?? [
              {
                tool_id: 'gmail.get_message',
                default: effective,
                approval: effective,
              },
            ],
          },
    'PUT workspaces/w1/tool-policies/gmail.get_message': (url, options) => {
      state.policies.push(JSON.parse(options.body));
      return {};
    },
    'PUT workspaces/w1/connections/c1/approval-signin': (url, options) => {
      state.signins.push(JSON.parse(options.body));
      return {};
    },
    'GET providers': () => [{ id: 'kakao_search', fields: ['restApiKey'] }],
    'GET workspaces/w1/credentials': () => [],
    'POST workspaces/w1/credentials': (url, options) => {
      state.credentials.push(JSON.parse(options.body));
      return { id: 'k1', provider: 'kakao_search', label: 'Kakao Search' };
    },
    'GET workspaces/w1/oauth-apps': () => [
      {
        id: 'google',
        configured: false,
        scopes: [],
        allowed_scopes: ['openid', 'email'],
        connections: 0,
      },
      {
        id: 'microsoft',
        configured: false,
        scopes: [],
        allowed_scopes: ['openid', 'email'],
        connections: 0,
      },
    ],
    'PUT workspaces/w1/integrations/gmail': (url, options) => {
      state.keySources.push(JSON.parse(options.body));
      return {};
    },
    'POST workspaces/w1/connections/start': (url, options) => {
      state.starts.push(JSON.parse(options.body));
      return {
        authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
      };
    },
    'PATCH workspaces/w1/connections/c1': (url, options) => {
      state.renames.push(JSON.parse(options.body));
      return { id: 'c1' };
    },
    'DELETE workspaces/w1/connections/c1': () => {
      state.deletes.push('c1');
      return { id: 'c1' };
    },
  };
  if (config) routes['GET config.json'] = config;
  if (!admin)
    routes['GET me'] = () => ({
      user: { id: 'u1', email: 'ana@example.com', name: 'Ana' },
      workspaces: [{ id: 'w1', name: 'Acme' }],
    });
  const booted = boot({
    mode: admin ? undefined : 'member',
    routes,
    hash,
    session: admin ? { 'gori-admin-key': ADMIN_KEY } : {},
    redirect: (url) => state.redirects.push(url),
  });
  return { state, ...booted };
}
const page = (document) =>
  document.querySelector('[data-page=workspace-integration]');
const key = (window, target, name) =>
  target.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: name, bubbles: true }),
  );

test('the workspace integration route parses and builds in both directions', () => {
  assert.deepEqual(parseHash('#/workspaces/w%201/integrations/google'), {
    name: 'workspace-integration',
    params: { id: 'w 1', provider: 'google' },
    query: {},
  });
  assert.equal(
    buildHash('workspace-integration', { id: 'w 1', provider: 'google' }),
    '#/workspaces/w%201/integrations/google',
  );
  assert.equal(parseHash('#/workspaces/w1/other/google').name, 'notfound');
  assert.equal(
    parseHash('#/workspaces/w1/integrations/google/x').name,
    'notfound',
  );
  // The platform-wide page is unchanged.
  assert.equal(parseHash('#/integrations/google').name, 'integration');
});

test('the locales match and the page never inserts HTML', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  for (const file of ['workspace-integration.js', 'menu.js']) {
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

for (const mode of ['member', 'admin']) {
  test(`${mode}: an OAuth box with accounts says Connected and opens the integration page`, async () => {
    const { app, document, calls } = setup(mode, {
      hash: '#/workspaces/w1?tab=integrations',
    });
    await app.start();
    const google = await waitFor(
      () =>
        document.querySelector(
          '[data-section=integrations] [data-integration=gmail]',
        ),
      'google box',
    );
    assert.equal(google.querySelector('[data-status]').title, 'Connected');
    assert.ok(google.querySelector('[data-status] .ds-badge--ok'));
    assert.equal(
      document.querySelector('[data-integration=kakao_search] [data-status]')
        .title,
      'Connected',
    );
    google.click();
    await waitFor(() => page(document), 'detail page');
    assert.equal(document.querySelector('#page-title').textContent, 'Gmail');
    if (mode === 'member')
      assert.equal(
        calls.filter(({ url }) => String(url).includes('/v1/admin/')).length,
        0,
      );
  });

  test(`${mode}: the page lists this provider's connections and has no key picker`, async () => {
    const { app, document } = setup(mode);
    await app.start();
    const rows = await waitFor(
      () =>
        page(document)?.querySelectorAll(
          '[data-section=connections] [data-connection]',
        ),
      'rows',
    );
    assert.equal(rows.length, 3);
    assert.match(rows[0].textContent, /work/);
    assert.ok(rows[0].querySelector('time'), 'when it was connected');
    assert.equal(page(document).querySelector('select[name=key_source]'), null);
  });

  test(`${mode}: the tools section shows only this provider's tools, filters them and expands a row`, async () => {
    const { app, document, window } = setup(mode);
    await app.start();
    const section = await waitFor(
      () => page(document)?.querySelector('[data-section=tools]'),
      'tools',
    );
    const visible = () =>
      [...section.querySelectorAll('[data-tool]')]
        .filter((row) => !row.hidden)
        .map((row) => row.dataset.tool);
    assert.deepEqual(visible(), ['gmail.search_messages', 'gmail.get_message']);
    fill(window, section.querySelector('input[type=search]'), 'read one');
    assert.deepEqual(visible(), ['gmail.get_message']);
    fill(window, section.querySelector('input[type=search]'), 'zzz');
    assert.deepEqual(visible(), []);
    assert.ok(!section.querySelector('[data-empty]').hidden);
    fill(window, section.querySelector('input[type=search]'), '');
    const row = section.querySelector('[data-tool="gmail.search_messages"]');
    assert.equal(row.open, false);
    row.querySelector('summary').click();
    assert.equal(row.open, true);
    assert.match(
      row.textContent,
      /Search messages in a connected Gmail account/,
    );
    const fields = [...row.querySelectorAll('tbody tr')].map((tr) =>
      [...tr.children].map((cell) => cell.textContent),
    );
    assert.deepEqual(fields, [
      ['query', 'string', 'Required'],
      ['max_results', 'integer', 'Optional'],
      ['connection', 'string', 'Optional'],
    ]);
  });

  test(`${mode}: the ⋯ menu opens with the keyboard state, closes on Escape, and reconnects and disconnects; Rename is in the menu`, async () => {
    const { app, document, window, state } = setup(mode);
    await app.start();
    const row = await waitFor(
      () => page(document)?.querySelector('[data-connection=c1]'),
      'row',
    );
    const button = row.querySelector('button[data-action=connection-menu]');
    const panel = row.querySelector('[data-menu=connection]');
    assert.equal(button.getAttribute('aria-haspopup'), 'menu');
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(button.getAttribute('aria-controls'), panel.id);
    button.click();
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.equal(panel.hidden, false);
    assert.equal(
      document.activeElement,
      panel.querySelector('[role=menuitem]'),
    );
    assert.equal(document.activeElement.dataset.action, 'rename');
    key(window, document.activeElement, 'ArrowDown');
    assert.equal(document.activeElement.dataset.action, 'reconnect');
    key(window, document.activeElement, 'ArrowDown');
    assert.equal(document.activeElement.dataset.action, 'disconnect');
    key(window, document.activeElement, 'Escape');
    assert.equal(panel.hidden, true);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, button);

    row.querySelector('[data-action=rename]').click();
    const form = await waitFor(
      () => document.querySelector('dialog[open] form'),
      'rename dialog',
    );
    fill(window, form.querySelector('[name=label]'), 'office');
    submit(window, form);
    await waitFor(() => state.renames.length === 1, 'patch');
    assert.deepEqual(state.renames[0], { label: 'office' });

    const again = await waitFor(
      () => page(document)?.querySelector('[data-connection=c1]'),
      'rerendered',
    );
    again.querySelector('button[data-action=connection-menu]').click();
    again.querySelector('[data-action=reconnect]').click();
    await waitFor(() => state.redirects.length === 1, 'redirect');
    assert.deepEqual(
      state.starts,
      [{ provider: 'gmail', connection_id: 'c1' }],
      'a reconnect names the connection so the connection limit lets it through',
    );

    again.querySelector('button[data-action=connection-menu]').click();
    again.querySelector('[data-action=disconnect]').click();
    (
      await waitFor(
        () =>
          document.querySelector(
            'dialog[open] [data-action=confirm-disconnect]',
          ),
        'confirm',
      )
    ).click();
    await waitFor(() => state.deletes.length === 1, 'delete');
  });

  test(`${mode}: the header shows the provider and Connect account starts this provider's flow`, async () => {
    const { app, document, state } = setup(mode, { connections: [] });
    await app.start();
    const section = await waitFor(
      () => page(document)?.querySelector('[data-section=connections]'),
      'section',
    );
    assert.match(section.textContent, /No accounts connected yet/);
    assert.equal(
      section.querySelector('[data-action=connect]'),
      null,
      'one Connect button, in the header',
    );
    const header = page(document).querySelector('[data-section=header]');
    assert.equal(header.querySelector('.provider-icon').textContent, 'G');
    assert.equal(
      header.querySelector('.integration-head__name').textContent,
      'Gmail',
    );
    assert.equal(
      header.querySelector('[data-action=read-more]'),
      null,
      'a short description has no Read more',
    );
    const connect = header.querySelector('[data-action=connect]');
    assert.equal(connect.getAttribute('aria-label'), 'Connect account');
    connect.click();
    await waitFor(() => state.redirects.length === 1, 'redirect');
    assert.deepEqual(
      state.starts,
      [{ provider: 'gmail', oauth_app: 'platform' }],
      'no OAuth app permissions known: no picker, the server default',
    );
  });

  test(`${mode}: a key integration connects a key from the own-key row's consent card`, async () => {
    const { app, document, window, state } = setup(mode, {
      hash: '#/workspaces/w1/integrations/kakao_search',
    });
    await app.start();
    const header = await waitFor(
      () => page(document)?.querySelector('[data-section=header]'),
      'header',
    );
    assert.equal(
      page(document).querySelector('[data-section=connections]'),
      null,
      'no OAuth accounts on a key integration',
    );
    assert.match(
      page(document).querySelector('[data-section=key-connections]')
        .textContent,
      /No keys connected yet/,
    );
    assert.equal(
      header.querySelector('[data-action=connect]'),
      null,
      'the platform key is already in use: nothing to switch to',
    );
    assert.match(header.textContent, /In use/);
    page(document)
      .querySelector('[data-section=own-keys] [data-action=add-own-key]')
      .click();
    const dialog = document.querySelector('dialog[open]');
    assert.equal(
      dialog.querySelector('.ds-modal__title').textContent,
      'Gori wants to connect to your Kakao Search',
    );
    const card = dialog.querySelector('form');
    assert.equal(
      card.querySelector('[name=label]').value,
      'Kakao Search',
      'the first key is named after the provider',
    );
    assert.ok(
      card
        .querySelector('[data-action=connect-key]')
        .classList.contains('ds-btn--block'),
    );
    fill(window, card.querySelector('[name=restApiKey]'), 'secret');
    submit(window, card);
    await waitFor(() => state.credentials.length === 1, 'post');
    assert.deepEqual(state.credentials, [
      {
        provider: 'kakao_search',
        label: 'Kakao Search',
        secrets: { restApiKey: 'secret' },
      },
    ]);
    assert.equal(card.querySelector('[name=restApiKey]').value, '', 'cleared');
  });
}

test('members never see access-grant controls; the operator gets a link to the access page', async () => {
  const member = setup('member');
  await member.app.start();
  await waitFor(
    () => page(member.document)?.querySelector('[data-section=tools]'),
    'member page',
  );
  assert.equal(member.document.querySelector('input[name=access]'), null);
  assert.equal(
    member.document.querySelector('main a[href^="#/integrations"]'),
    null,
  );
  assert.equal(member.document.querySelector('[data-action=access]'), null);
  // Members only see integrations they may use, so no Allowed badge either: on an OAuth page the section is left out entirely.
  assert.equal(
    page(member.document).querySelector('[data-section=allowed]'),
    null,
  );

  const admin = setup('admin');
  await admin.app.start();
  const link = await waitFor(
    () => page(admin.document)?.querySelector('[data-action=access]'),
    'access link',
  );
  assert.equal(link.getAttribute('href'), '#/integrations/gmail');
  assert.match(
    page(admin.document).querySelector('[data-section=allowed]').textContent,
    /Allowed/,
  );
});

test('a member opening an integration their workspace may not use gets not found', async () => {
  const { app, document } = setup('member', {
    hash: '#/workspaces/w1/integrations/dart',
  });
  await app.start();
  await waitFor(
    () =>
      /not found|doesn't exist|does not exist/i.test(
        document.querySelector('main').textContent,
      ),
    'not found',
  );
  assert.equal(page(document), null);
});

test('Korean labels the connected chip', async () => {
  const { app, document } = boot({
    mode: 'member',
    language: 'ko-KR',
    hash: '#/workspaces/w1?tab=integrations',
    routes: {
      'GET me': () => ({
        user: { id: 'u1', email: 'ana@example.com' },
        workspaces: [{ id: 'w1', name: 'Acme' }],
      }),
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        quota,
        integrations,
      }),
      'GET workspaces/w1/connections': () => [connection()],
    },
  });
  await app.start();
  const badge = await waitFor(
    () =>
      document.querySelector('[data-integration=gmail] [data-status]')?.title,
    'badge',
  );
  assert.equal(badge, '연결됨');
});

for (const mode of ['member', 'admin']) {
  test(`${mode}: the OAuth apps section lists only this provider, and the page has no back link`, async () => {
    const { app, document } = setup(mode);
    await app.start();
    const apps = await waitFor(
      () =>
        page(document)?.querySelector(
          '[data-section=oauth-apps] [data-provider]',
        ),
      'oauth apps',
    );
    assert.deepEqual(
      [
        ...page(document).querySelectorAll(
          '[data-section=oauth-apps] [data-provider]',
        ),
      ].map((card) => card.dataset.provider),
      ['google'],
    );
    assert.ok(apps);
    assert.equal(
      page(document).querySelector(
        'a[href="#/workspaces/w1?tab=integrations"]',
      ),
      null,
    );
  });
}

test('after a menu action fails, focus returns to the trigger', async () => {
  const { app, document, state } = setup('member');
  state.starts = null;
  await app.start();
  const row = await waitFor(
    () => page(document)?.querySelector('[data-connection=c1]'),
    'row',
  );
  const button = row.querySelector('button[data-action=connection-menu]');
  button.click();
  row.querySelector('[data-action=reconnect]').click();
  await waitFor(
    () =>
      page(document).querySelector('[data-section=connections] .form-error')
        ?.textContent,
    'error shown',
  );
  assert.equal(document.activeElement, button);
});

test('a long description is cut to its first lines with Read more, which expands and collapses it', async () => {
  const { integrations, oauth_providers } = info();
  {
    const { app, document } = setup('admin', {
      connections: [],
      config: () => ({
        integrations: {
          ...integrations,
          gmail: {
            ...integrations.gmail,
            name: { en: 'Gmail', ko: '지메일' },
            description: { en: 'Long. '.repeat(40), ko: '길다. ' },
          },
        },
        oauth_providers,
      }),
    });
    await app.start();
    const header = await waitFor(
      () => page(document)?.querySelector('[data-section=header]'),
      'header',
    );
    const lead = header.querySelector('.integration-head__lead');
    const more = header.querySelector('[data-action=read-more]');
    assert.ok(lead.classList.contains('is-clamped'));
    assert.deepEqual(
      [
        more.textContent,
        more.getAttribute('aria-expanded'),
        more.getAttribute('aria-controls'),
      ],
      ['Read more', 'false', lead.id],
    );
    more.click();
    assert.ok(!lead.classList.contains('is-clamped'));
    assert.deepEqual(
      [more.textContent, more.getAttribute('aria-expanded')],
      ['Show less', 'true'],
    );
    more.click();
    assert.ok(lead.classList.contains('is-clamped'));
  }
});

test("reconnecting an end user's row sends no connection_id, and a refused sign-in shows the limit notice", async () => {
  const { app, document, state } = setup('admin', {
    connections: [connection({ id: 'c9', user_id: 'u1' })],
  });
  await app.start();
  const row = await waitFor(
    () => page(document)?.querySelector('[data-connection=c9]'),
    'row',
  );
  row.querySelector('button[data-action=connection-menu]').click();
  row.querySelector('[data-action=reconnect]').click();
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(state.starts, [{ provider: 'gmail' }]);
  const refused = setup('member', {
    hash: '#/workspaces/w1/integrations/gmail?oauth=connection_limit_reached',
  });
  await refused.app.start();
  const notice = await waitFor(
    () => refused.document.querySelector('[data-notice=oauth]'),
    'notice',
  );
  assert.match(notice.textContent, /connection limit/);
});

// The Connected accounts box (Composio-style rows, workspace-owned).
const box = (document) =>
  page(document).querySelector('[data-section=connections]');
const row = (document, id) =>
  box(document).querySelector(`[data-connection="${id}"]`);

test("Rename in a connection's ⋯ menu opens its rename dialog, and an active row carries no status chip", async () => {
  const { app, document, window, state } = setup('member');
  await app.start();
  await waitFor(() => box(document), 'box');
  assert.equal(row(document, 'c1').querySelector('.ds-badge'), null);
  assert.equal(
    row(document, 'c1').querySelector(
      '.connection-row__title [data-action=rename]',
    ),
    null,
    'no pencil beside the name',
  );
  const rename = row(document, 'c1').querySelector(
    '[data-menu=connection] [data-action=rename]',
  );
  assert.equal(rename.textContent, 'Rename');
  rename.click();
  const input = await waitFor(
    () => document.querySelector('dialog[open] input[name=label]'),
    'dialog',
  );
  assert.equal(input.value, 'work');
  fill(window, input, 'office');
  submit(window, input.form);
  await waitFor(() => state.renames.length === 1, 'renamed');
  assert.deepEqual(state.renames, [{ label: 'office' }]);
  assert.equal(
    row(document, 'c1').querySelectorAll('[data-action=rename]').length,
    1,
    'rename appears once, in the menu',
  );
});

test('the Connected accounts box has no + account button: the header and the own-app row connect', async () => {
  const { app, document } = setup('member', { connections: [] });
  await app.start();
  await waitFor(() => box(document), 'box');
  assert.equal(
    box(document).querySelector('[data-action=connect-inline]'),
    null,
  );
});

test('end-user connections are grouped under End users with their user id; the group is absent without any', async () => {
  const { app, document } = setup('member', {
    connections: [
      connection(),
      connection({ id: 'c9', user_id: 'user-42', label: 'Ana mail' }),
      connection({
        id: 'c8',
        user_id: 'user-7',
        label: null,
        account_ref: null,
        status: 'pending',
      }),
    ],
  });
  await app.start();
  await waitFor(() => box(document), 'box');
  const groups = [...box(document).querySelectorAll('h3')].map(
    (heading) => heading.textContent,
  );
  assert.deepEqual(groups, ['Workspace', 'End users']);
  assert.match(row(document, 'c9').textContent, /user-42/);
  assert.match(
    row(document, 'c8').textContent,
    /c8/,
    'a pending row without a label shows its id',
  );
  assert.equal(
    row(document, 'c8').querySelector('[data-action=rename]'),
    null,
    'only an active or needs-reauth connection offers Rename',
  );
  const only = setup('member', { connections: [connection()] });
  await only.app.start();
  await waitFor(() => box(only.document), 'box');
  assert.deepEqual(
    [...box(only.document).querySelectorAll('h3')].map(
      (heading) => heading.textContent,
    ),
    ['Workspace'],
  );
});

test('the agent card links a member to Agents, the operator to Keys, and stays closed once closed', async () => {
  const member = setup('member');
  await member.app.start();
  const card = await waitFor(
    () => page(member.document)?.querySelector('[data-section=use-from-agent]'),
    'card',
  );
  assert.equal(
    card.querySelector('a').getAttribute('href'),
    '#/workspaces/w1?tab=agents',
  );
  card.querySelector('[data-action=dismiss]').click();
  assert.equal(
    page(member.document).querySelector('[data-section=use-from-agent]'),
    null,
  );
  await member.app.rerender?.();
  member.window.location.hash = '#/workspaces/w1/integrations/kakao_search';
  await waitFor(
    () =>
      page(member.document)?.querySelector('[data-section=key-connections]'),
    'key page',
  );
  assert.equal(
    page(member.document).querySelector('[data-section=use-from-agent]'),
    null,
  );
  const admin = setup('admin');
  await admin.app.start();
  const adminCard = await waitFor(
    () => page(admin.document)?.querySelector('[data-section=use-from-agent]'),
    'card',
  );
  assert.equal(
    adminCard.querySelector('a').getAttribute('href'),
    '#/workspaces/w1?tab=keys',
  );
});

test('the YouTube page lists its own connections, connects as youtube, and offers the Google app choice and own credentials', async () => {
  const { app, document, state } = setup('member', {
    hash: '#/workspaces/w1/integrations/youtube',
    connections: [
      connection(),
      connection({ id: 'c2', integration: 'youtube' }),
    ],
  });
  await app.start();
  const box = await waitFor(
    () => page(document)?.querySelector('[data-section=connections]'),
    'box',
  );
  assert.ok(
    box.querySelector('[data-connection=c2]'),
    'the YouTube connection is listed',
  );
  assert.equal(
    box.querySelector('[data-connection=c1]'),
    null,
    'the Gmail connection of the same account is not',
  );
  assert.equal(
    page(document).querySelector('[data-section=borrows]'),
    null,
    'no note: the page offers the choice itself',
  );
  assert.equal(page(document).querySelector('select[name=key_source]'), null);
  const own = await waitFor(
    () =>
      page(document).querySelector(
        '[data-section=workspace-key] [data-provider=google] [data-action=configure]',
      ),
    'own credentials button',
  );
  assert.equal(
    own.getAttribute('aria-label'),
    'Configure your own credentials',
  );
  assert.deepEqual(
    [...page(document).querySelectorAll('[data-tool]')].map(
      (row) => row.dataset.tool,
    ),
    ['youtube.search_videos'],
  );
  page(document)
    .querySelector('[data-section=header] [data-action=connect]')
    .click();
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(state.starts, [
    { provider: 'youtube', oauth_app: 'platform' },
  ]);
});

test('the Instagram page lists its own accounts, connects with Instagram and says which accounts work', async () => {
  const ig = connection({
    id: 'c9',
    provider: 'instagram',
    integration: 'instagram',
    label: 'gori.shop',
    account_ref: '17841400000000001',
  });
  const { app, document, state } = setup('member', {
    hash: '#/workspaces/w1/integrations/instagram',
    connections: [ig, connection()],
  });
  await app.start();
  const box = await waitFor(
    () => page(document)?.querySelector('[data-section=connections]'),
    'box',
  );
  assert.ok(
    box.querySelector('[data-connection=c9]'),
    'the Instagram account is listed',
  );
  assert.equal(
    box.querySelector('[data-connection=c1]'),
    null,
    'Google accounts are not',
  );
  assert.equal(page(document).querySelector('[data-section=borrows]'), null);
  assert.match(page(document).textContent, /Business or Creator/);
  assert.deepEqual(
    [...page(document).querySelectorAll('[data-tool]')].map(
      (row) => row.dataset.tool,
    ),
    ['instagram.get_profile'],
  );
  page(document)
    .querySelector('[data-section=header] [data-action=connect]')
    .click();
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(state.starts, [
    { provider: 'instagram', oauth_app: 'platform' },
  ]);
});

const IG = { hash: '#/workspaces/w1/integrations/instagram' };
test('a Google connection row shows a note instead of the approval sign-in switch', async () => {
  const { app, document } = setup('member');
  await app.start();
  const row = await waitFor(
    () => document.querySelector('[data-connection=c1]'),
    'row',
  );
  assert.equal(row.querySelector('input[role=switch]'), null);
  assert.match(row.textContent, /Google cannot force a fresh sign-in/);
});

test('a connection row has a Fast approval sign-in switch, off by default, that saves quick', async () => {
  const { app, document, state } = setup('member', {
    ...IG,
    connections: [
      connection({ provider: 'instagram', integration: 'instagram' }),
    ],
  });
  await app.start();
  const row = await waitFor(
    () => document.querySelector('[data-connection=c1]'),
    'row',
  );
  const box = row.querySelector('input[role=switch]');
  assert.equal(box.checked, false);
  assert.match(row.textContent, /Fast approval sign-in/);
  box.click();
  await waitFor(() => state.signins.length, 'request');
  assert.deepEqual(state.signins, [{ approval_signin: 'quick' }]);
  await waitFor(() => !box.disabled, 'saved');
  box.click();
  await waitFor(() => state.signins.length === 2, 'second request');
  assert.deepEqual(state.signins[1], { approval_signin: 'restricted' });
});

test('a connection already on quick shows the switch on', async () => {
  const { app, document } = setup('member', {
    ...IG,
    connections: [
      connection({
        provider: 'instagram',
        integration: 'instagram',
        approval_signin: 'quick',
      }),
    ],
  });
  await app.start();
  const box = (
    await waitFor(() => document.querySelector('[data-connection=c1]'), 'row')
  ).querySelector('input[role=switch]');
  assert.equal(box.checked, true);
});

test('a write on a saved key asks a workspace member instead of the account owner', async () => {
  const { app, document } = setup('member', {
    policyList: [
      {
        tool_id: 'gmail.get_message',
        default: 'required',
        approval: 'required',
        approver: 'members',
      },
    ],
  });
  await app.start();
  const write = await waitFor(
    () => document.querySelector('[data-tool="gmail.get_message"]'),
    'tool',
  );
  assert.match(write.textContent, /Ask a workspace member before running/);
});

test('only the tools the server lists as write tools get the approval switch, on by default', async () => {
  const { app, document, state } = setup('member');
  await app.start();
  const write = await waitFor(
    () => document.querySelector('[data-tool="gmail.get_message"]'),
    'tool',
  );
  const box = write.querySelector('input[role=switch]');
  assert.equal(box.checked, true);
  assert.match(write.textContent, /Ask the account owner before running/);
  assert.equal(
    document.querySelector(
      '[data-tool="gmail.search_messages"] input[role=switch]',
    ),
    null,
  );
  box.click();
  await waitFor(() => state.policies.length, 'request');
  assert.deepEqual(state.policies, [{ approval: 'none' }]);
});

test('every write tool of the real catalog gets its approval switch on its integration page', async () => {
  const writes = catalog.filter((tool) => tool.access === 'write');
  assert.ok(
    writes.some((tool) => tool.id === 'gmail.send_email') &&
      writes.some((tool) => tool.id === 'kakao.send_to_me') &&
      writes.some((tool) => tool.id === 'instagram.create_post'),
  );
  for (const provider of new Set(writes.map((tool) => tool.provider))) {
    const own = writes.filter((tool) => tool.provider === provider);
    const { app, document } = setup('member', {
      hash: `#/workspaces/w1/integrations/${provider}`,
      toolList: catalog,
      policyList: own.map((tool) => ({
        tool_id: tool.id,
        default: 'none',
        approval: 'none',
      })),
    });
    await app.start();
    await waitFor(
      () => document.querySelector(`[data-tool="${own[0].id}"]`),
      provider,
    );
    for (const tool of own)
      assert.ok(
        document.querySelector(`[data-tool="${tool.id}"] input[role=switch]`),
        tool.id,
      );
  }
});

test('a failing tool-policies call still renders the page, with accounts and no policy switches', async () => {
  const { app, document } = setup('member', { policiesFail: true });
  await app.start();
  await waitFor(() => document.querySelector('[data-connection=c1]'), 'row');
  assert.equal(document.querySelector('input[role=switch][data-tool]'), null);
  assert.equal(
    document.querySelector(
      '[data-tool="gmail.get_message"] input[role=switch]',
    ),
    null,
  );
});

test('the approval switch shows the effective value, so a workspace default of never reads as off', async () => {
  const { app, document } = setup('member', { effective: 'none' });
  await app.start();
  const write = await waitFor(
    () => document.querySelector('[data-tool="gmail.get_message"]'),
    'tool',
  );
  assert.equal(write.querySelector('input[role=switch]').checked, false);
});
