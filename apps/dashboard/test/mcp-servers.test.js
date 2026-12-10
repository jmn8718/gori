import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const SECRET = 'sk-remote-do-not-leak';
const saved = (over) => ({
  id: 's1',
  slug: 'acme',
  name: 'Acme MCP',
  url: 'https://mcp.example.com/mcp',
  auth: 'api_key',
  header_name: 'Authorization',
  header_prefix: 'Bearer',
  has_key: true,
  tools: [
    {
      id: 'mcp.acme.echo',
      name: 'echo',
      title: 'Echo',
      description: 'Repeat.',
    },
  ],
  created_at: 'now',
  updated_at: 'now',
  ...over,
});

const MCP = {
  id: 'mcp',
  kind: 'custom_mcp',
  allowed: true,
  key_source: null,
  uses: null,
};

function setup({
  servers = [],
  override = {},
  hash = '#/workspaces/w1/integrations/mcp',
  mcp = MCP,
} = {}) {
  const state = { servers, posts: [], patches: [], deletes: [] };
  const routes = {
    'GET workspaces/w1': () => ({
      id: 'w1',
      name: 'Acme',
      created_at: 'now',
      integrations: [
        {
          id: 'kakao_search',
          kind: 'platform_key',
          allowed: true,
          key_source: null,
          uses: 'platform',
        },
        mcp,
      ],
    }),
    'GET workspaces/w1/connections': () => [],
    'GET workspaces/w1/mcp-servers': () => state.servers,
    'POST workspaces/w1/mcp-servers': (url, options) => {
      const body = JSON.parse(options.body);
      state.posts.push(body);
      state.servers = [saved({ name: body.name, auth: body.auth })];
      return { ...state.servers[0], skipped: 0 };
    },
    'PATCH workspaces/w1/mcp-servers/s1': (url, options) => {
      const body = JSON.parse(options.body);
      state.patches.push(body);
      state.servers = [saved(body)];
      return state.servers[0];
    },
    'DELETE workspaces/w1/mcp-servers/s1': () => {
      state.deletes.push('s1');
      state.servers = [];
      return { id: 's1' };
    },
    ...override,
  };
  return { state, ...boot({ routes, session: signedIn, hash }) };
}
const section = (document) =>
  document.querySelector('[data-section=mcp-servers]');
const openAdd = async (document) => {
  (
    await waitFor(
      () => section(document)?.querySelector('[data-action=add-mcp]'),
      'add',
    )
  ).click();
  return waitFor(() => document.querySelector('dialog form'), 'dialog');
};

test('every new string exists in English and Korean', () => {
  for (const key of Object.keys(en).filter(
    (name) =>
      name.startsWith('mcp_servers.') ||
      ['error.name_taken', 'error.mcp_server_unavailable'].includes(name),
  ))
    assert.ok(ko[key], key);
});

test('the Custom MCP page lists one line per server, with a details icon first and no tools or actions, and never a key', async () => {
  const { app, document } = setup({ servers: [saved()] });
  await app.start();
  const row = await waitFor(
    () => section(document)?.querySelector('[data-mcp-server=s1]'),
    'row',
  );
  assert.match(row.textContent, /Acme MCP/);
  assert.match(row.textContent, /API key/);
  assert.ok(
    !row.textContent.includes('mcp.acme.echo'),
    'tools are on the server page',
  );
  assert.equal(
    row.querySelector('[data-action=edit-mcp], [data-action=remove-mcp]'),
    null,
  );
  const open = row.firstElementChild.querySelector('[data-action=open-mcp]');
  assert.equal(open.getAttribute('aria-label'), 'Details of Acme MCP');
  assert.ok(open.querySelector('svg'));
  assert.equal(
    open.getAttribute('href'),
    '#/workspaces/w1/integrations/mcp%3As1',
  );
  assert.ok(!document.body.innerHTML.includes(SECRET));
});

test('adding with an API key sends the Composio-style fields, with Authorization / Bearer by default, and clears the key', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const form = await openAdd(document);
  const keyFields = form.querySelector('[data-auth=api_key]');
  assert.equal(
    keyFields.hidden,
    true,
    'no authentication is the default, so the key fields are hidden',
  );
  fill(window, form.querySelector('[name=name]'), 'Acme MCP');
  fill(window, form.querySelector('[name=url]'), 'https://mcp.example.com/mcp');
  const auth = form.querySelector('[name=auth]');
  auth.value = 'api_key';
  auth.dispatchEvent(new window.Event('change'));
  assert.equal(keyFields.hidden, false);
  fill(window, form.querySelector('[name=api_key]'), SECRET);
  submit(window, form);
  await waitFor(() => state.posts.length === 1, 'post');
  assert.deepEqual(state.posts[0], {
    name: 'Acme MCP',
    url: 'https://mcp.example.com/mcp',
    auth: 'api_key',
    header_name: 'Authorization',
    header_prefix: 'Bearer',
    api_key: SECRET,
  });
  await waitFor(
    () => section(document)?.querySelector('[data-mcp-server=s1]'),
    'listed',
  );
  assert.ok(!document.body.innerHTML.includes(SECRET));
});

test('adding without authentication sends no key fields; an API key server without a key is stopped in the form', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const form = await openAdd(document);
  fill(window, form.querySelector('[name=name]'), 'Open');
  fill(
    window,
    form.querySelector('[name=url]'),
    'https://open.example.com/mcp',
  );
  form.querySelector('[name=auth]').value = 'api_key';
  submit(window, form);
  assert.match(form.textContent, /Enter the API key/);
  assert.equal(state.posts.length, 0);
  form.querySelector('[name=auth]').value = 'none';
  submit(window, form);
  await waitFor(() => state.posts.length === 1, 'post');
  assert.deepEqual(state.posts[0], {
    name: 'Open',
    url: 'https://open.example.com/mcp',
    auth: 'none',
  });
});

test('a refused save explains it in the dialog without the error code, and keeps it open', async () => {
  const { app, document, window } = setup({
    override: {
      'POST workspaces/w1/mcp-servers': () =>
        json(
          { error: 'mcp_server_unavailable', message: 'remote said no' },
          502,
        ),
    },
  });
  await app.start();
  const form = await openAdd(document);
  fill(window, form.querySelector('[name=name]'), 'Acme');
  fill(window, form.querySelector('[name=url]'), 'https://mcp.example.com/mcp');
  submit(window, form);
  await waitFor(
    () =>
      /could not connect to the MCP server/.test(
        form.querySelector('.form-error')?.textContent ?? '',
      ),
    'error',
  );
  assert.equal(form.querySelector('.form-error code'), null, 'no error code');
  assert.ok(document.querySelector('dialog'));
  assert.ok(!form.textContent.includes('remote said no'));
});

test('a rejected URL marks the URL field, explains it under the field and focuses it', async () => {
  const { app, document, window } = setup({
    override: {
      'POST workspaces/w1/mcp-servers': () =>
        json(
          {
            error: 'invalid_input',
            message:
              'url must name a public host, not an IP address or a local name',
          },
          400,
        ),
    },
  });
  await app.start();
  const form = await openAdd(document);
  fill(window, form.querySelector('[name=name]'), 'Acme');
  fill(window, form.querySelector('[name=url]'), 'https://localhost:3002');
  submit(window, form);
  const url = form.querySelector('[name=url]');
  await waitFor(
    () => url.getAttribute('aria-invalid') === 'true',
    'invalid url',
  );
  const note = form.querySelector('[data-field=url] [data-field-error=url]');
  assert.match(note.textContent, /public https address/);
  assert.equal(url.getAttribute('aria-describedby'), note.id);
  assert.equal(document.activeElement, url);
  assert.equal(
    form.querySelector('.form-error').textContent,
    '',
    'nothing generic above the buttons',
  );
  assert.equal(
    form.querySelector('[name=name]').getAttribute('aria-invalid'),
    null,
  );
  fill(window, url, 'https://mcp.example.com/mcp');
  submit(window, form);
  await waitFor(
    () => !form.querySelector('[data-field-error]'),
    'cleared on the next submit',
  );
});

test('the server page edits without a new key, keeping the saved one; remove asks first, then goes back to Custom MCP', async () => {
  const { app, document, window, state } = setup({
    servers: [saved()],
    hash: '#/workspaces/w1/integrations/mcp:s1',
  });
  const header = () =>
    document.querySelector(
      '[data-page=workspace-integration] [data-section=header]',
    );
  await app.start();
  (
    await waitFor(
      () => header()?.querySelector('[data-action=edit-mcp]'),
      'edit',
    )
  ).click();
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  assert.equal(form.querySelector('[name=api_key]').value, '');
  assert.match(form.textContent, /Leave empty to keep the saved key/);
  fill(window, form.querySelector('[name=name]'), 'Renamed');
  submit(window, form);
  await waitFor(() => state.patches.length === 1, 'patch');
  assert.deepEqual(state.patches[0], {
    name: 'Renamed',
    url: 'https://mcp.example.com/mcp',
    auth: 'api_key',
    header_name: 'Authorization',
    header_prefix: 'Bearer',
  });

  await waitFor(() => header()?.textContent.includes('Renamed'), 'renamed');
  assert.equal(
    header()
      .querySelector('[data-action=remove-mcp]')
      .getAttribute('aria-label'),
    'Remove',
  );
  header().querySelector('[data-action=remove-mcp]').click();
  (
    await waitFor(
      () => document.querySelector('dialog [data-action=confirm]'),
      'confirm',
    )
  ).click();
  await waitFor(() => state.deletes.length === 1, 'delete');
  await waitFor(
    () => window.location.hash === '#/workspaces/w1/integrations/mcp',
    'back to the list',
  );
});

test('the Integrations tab opens Custom MCP from a button beside the filter, with a tile per server; a failing server list leaves the other tiles', async () => {
  const { app, document } = setup({
    servers: [
      saved(),
      saved({
        id: 's2',
        name: 'Open MCP',
        auth: 'dcr_oauth',
        has_key: false,
        tools: [],
      }),
    ],
    hash: '#/workspaces/w1?tab=integrations',
  });
  await app.start();
  const button = await waitFor(
    () => document.querySelector('.integrations-bar [data-action=custom-mcp]'),
    'custom mcp button',
  );
  assert.equal(button.textContent, 'Custom MCP');
  assert.equal(button.getAttribute('href'), '#/workspaces/w1/integrations/mcp');
  assert.ok(
    button.previousElementSibling.matches('.integrations-filter'),
    'on the filter row, after it',
  );
  assert.equal(
    document.querySelector('[data-integration=mcp]'),
    null,
    'no Custom MCP tile',
  );
  const group = (name) =>
    document.querySelector(`[data-section=integrations] [data-group=${name}]`);
  assert.equal(
    group('builtin').querySelector('h3'),
    null,
    'the built-in group has no title',
  );
  assert.equal(group('builtin').getAttribute('aria-label'), 'Built-in');
  assert.deepEqual(
    [...group('builtin').querySelectorAll('[data-integration]')].map(
      (tile) => tile.dataset.integration,
    ),
    ['kakao_search'],
  );
  assert.equal(
    group('custom').querySelector('h3').textContent,
    'Custom MCP servers',
  );
  assert.deepEqual(
    [...group('custom').querySelectorAll('[data-integration]')].map(
      (tile) => tile.dataset.integration,
    ),
    ['mcp:s1', 'mcp:s2'],
  );
  document.querySelector('[data-filter=connected]').click();
  assert.equal(
    group('custom').hidden,
    false,
    'the API key server is connected',
  );
  assert.equal(
    group('builtin').hidden,
    false,
    'kakao_search uses the Gori key',
  );
  assert.match(
    document.querySelector('[data-integration="mcp:s1"]').textContent,
    /Acme MCP.*1 tool/,
  );
  assert.equal(
    document.querySelector('[data-integration="mcp:s2"] [data-status]')
      .textContent,
    '',
    'an OAuth server with no account',
  );

  const failing = setup({
    hash: '#/workspaces/w1?tab=integrations',
    override: {
      'GET workspaces/w1/mcp-servers': () =>
        json({ error: 'internal_error' }, 500),
    },
  });
  await failing.app.start();
  await waitFor(
    () =>
      failing.document.querySelector('[data-integration=kakao_search]') &&
      failing.document.querySelector('[data-action=custom-mcp]'),
    'tiles',
  );
});

test('with Custom MCP off, the operator sees why on its page and no server tiles', async () => {
  const off = { ...MCP, allowed: false };
  const page = setup({ servers: [saved()], mcp: off });
  await page.app.start();
  await waitFor(
    () =>
      page.document
        .querySelector('[data-page=workspace-integration]')
        ?.textContent.includes('not enabled'),
    'notice',
  );
  assert.equal(section(page.document), null);
  const tab = setup({
    servers: [saved()],
    mcp: off,
    hash: '#/workspaces/w1?tab=integrations',
  });
  await tab.app.start();
  await waitFor(
    () => tab.document.querySelector('[data-action=custom-mcp]'),
    'button',
  );
  assert.equal(tab.document.querySelector('[data-integration="mcp:s1"]'), null);
});

test('adding a DCR OAuth server sends no key fields and says tools come after the first connection', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const form = await openAdd(document);
  fill(window, form.querySelector('[name=name]'), 'Acme');
  fill(window, form.querySelector('[name=url]'), 'https://mcp.example.com/mcp');
  const auth = form.querySelector('[name=auth]');
  auth.value = 'dcr_oauth';
  auth.dispatchEvent(new window.Event('change'));
  assert.equal(form.querySelector('[data-auth=dcr_oauth]').hidden, false);
  assert.equal(form.querySelector('[data-auth=api_key]').hidden, true);
  submit(window, form);
  await waitFor(() => state.posts.length === 1, 'post');
  assert.deepEqual(state.posts[0], {
    name: 'Acme',
    url: 'https://mcp.example.com/mcp',
    auth: 'dcr_oauth',
  });
});

test('a DCR OAuth server without tools yet says they are listed after the first connection', async () => {
  const { app, document } = setup({
    servers: [saved({ auth: 'dcr_oauth', has_key: false, tools: [] })],
    hash: '#/workspaces/w1/integrations/mcp:s1',
  });
  await app.start();
  const header = await waitFor(
    () =>
      document.querySelector(
        '[data-page=workspace-integration] [data-section=header]',
      ),
    'header',
  );
  assert.equal(
    header.querySelector('.ds-badge'),
    null,
    'the server card carries no chip',
  );
  assert.match(
    document.querySelector('[data-page=workspace-integration]').textContent,
    /Listed after the first account connects/,
  );
});

test('a DCR server has its own page: connecting asks for a name, and its connections cannot be reconnected in place', async () => {
  const state = { starts: [], redirects: [] };
  const routes = {
    'GET workspaces/w1': () => ({
      id: 'w1',
      name: 'Acme',
      created_at: 'now',
      integrations: [MCP],
    }),
    'GET workspaces/w1/connections': () => [
      {
        id: 'c1',
        user_id: 'u1',
        provider: 'mcp:s1',
        label: 'work',
        account_ref: null,
        status: 'active',
        scopes: [],
        created_at: 'now',
        oauth_app: 'mcp',
      },
      {
        id: 'c2',
        user_id: 'u1',
        provider: 'google',
        label: 'other',
        account_ref: 'a@x',
        status: 'active',
        scopes: [],
        created_at: 'now',
        oauth_app: 'platform',
      },
    ],
    'GET workspaces/w1/mcp-servers': () => [
      saved({ auth: 'dcr_oauth', has_key: false, provider: 'mcp:s1' }),
    ],
    'POST workspaces/w1/connections/start': (url, options) => {
      state.starts.push(JSON.parse(options.body));
      return { authorize_url: 'https://auth.example.com/authorize?state=x' };
    },
  };
  const { app, document, window } = boot({
    routes,
    session: signedIn,
    hash: '#/workspaces/w1/integrations/mcp%3As1?oauth=connected',
    redirect: (url) => state.redirects.push(url),
  });
  await app.start();
  const panel = await waitFor(
    () => document.querySelector('[data-section=connections]'),
    'panel',
  );
  assert.match(panel.textContent, /Account connected/);
  assert.ok(
    panel.querySelector('[data-connection=c1]') &&
      !panel.querySelector('[data-connection=c2]'),
    "only this server's connections",
  );
  assert.match(
    document.querySelector('[data-section=tools]').textContent,
    /mcp\.acme\.echo/,
  );
  panel
    .querySelector('[data-connection=c1] button[data-action=connection-menu]')
    .click();
  assert.ok(
    !document.querySelector('[data-connection=c1] [data-action=reconnect]'),
  );
  panel.querySelector('[data-action=connect-inline]').click();
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  submit(window, form);
  assert.match(form.textContent, /Enter a name/);
  assert.equal(state.starts.length, 0);
  fill(window, form.querySelector('[name=label]'), 'personal');
  submit(window, form);
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(state.starts, [{ provider: 'mcp:s1', label: 'personal' }]);
});

test("the server list links each server to its page; an API key server's page has tools and no connections", async () => {
  const { app, document } = setup({
    servers: [saved({ auth: 'dcr_oauth', has_key: false, tools: [] })],
  });
  await app.start();
  const link = await waitFor(
    () => section(document)?.querySelector('[data-action=open-mcp]'),
    'link',
  );
  assert.equal(
    link.getAttribute('href'),
    '#/workspaces/w1/integrations/mcp%3As1',
  );
  const keyed = setup({
    servers: [saved()],
    hash: '#/workspaces/w1/integrations/mcp%3As1',
  });
  await keyed.app.start();
  await waitFor(
    () =>
      keyed.document
        .querySelector('[data-section=tools]')
        ?.textContent.includes('mcp.acme.echo'),
    'tools',
  );
  assert.equal(
    keyed.document.querySelector('[data-section=connections]'),
    null,
  );
});
