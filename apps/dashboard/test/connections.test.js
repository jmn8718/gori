import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, submit, waitFor } from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const G = 'https://www.googleapis.com/auth/';
const [MODIFY, READ, SEND] = [
  'gmail.modify',
  'gmail.readonly',
  'gmail.send',
].map((name) => G + name);
const connection = (over) => ({
  id: 'c1',
  user_id: '',
  provider: 'google',
  integration: 'gmail',
  label: 'work',
  account_ref: 'work@example.com',
  status: 'active',
  scopes: ['openid'],
  last_error_code: null,
  created_at: '2026-11-20T10:00:00.000Z',
  ...over,
});

function setup({
  connections = [connection()],
  googleAllowed = true,
  uses = 'platform',
  hash = '#/workspaces/w1/integrations/gmail',
  startUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
  failRename,
  platformScopes = [],
  ownScopes = [],
  platformEnabled = true,
} = {}) {
  const state = {
    connections,
    starts: [],
    renames: [],
    deletes: [],
    redirects: [],
  };
  const routes = {
    'GET workspaces/w1': () => ({
      id: 'w1',
      name: 'Acme',
      created_at: '2026-11-20T10:00:00.000Z',
      integrations: [
        {
          id: 'gmail',
          kind: 'oauth',
          oauth_provider: 'google',
          allowed: googleAllowed,
          key_source: null,
          uses,
          platform_available: uses === 'platform',
        },
      ],
    }),
    'GET workspaces/w1/connections': () => state.connections,
    'GET workspaces/w1/oauth-apps': () => [
      {
        id: 'google',
        title: 'Google',
        configured: false,
        client_id: null,
        scopes: ['openid', 'email', ...ownScopes],
        allowed_scopes: ['openid'],
        redirect_uri: 'https://gori.example/v1/oauth/callback',
        connections: 0,
      },
    ],
    'GET oauth/providers': () => [
      {
        id: 'google',
        title: 'Google',
        configured: true,
        enabled: platformEnabled,
        scopes: ['openid', 'email', ...platformScopes],
        allowed_scopes: ['openid', 'email', ...platformScopes],
      },
    ],
    'GET tools': () => [
      {
        id: 'gmail.send_email',
        provider: 'gmail',
        title: 'Send email',
        scope: [SEND],
      },
      {
        id: 'gmail.search_messages',
        provider: 'gmail',
        title: 'Search messages',
        scope: [READ],
      },
      {
        id: 'gmail.get_message',
        provider: 'gmail',
        title: 'Read message',
        scope: [READ],
      },
    ],
    'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
    'POST workspaces/w1/connections/start': (url, options) => {
      state.starts.push(JSON.parse(options.body));
      return { authorize_url: startUrl };
    },
    'PATCH workspaces/w1/connections/c1': (url, options) => {
      const body = JSON.parse(options.body);
      state.renames.push(body);
      if (failRename)
        return new Response(
          JSON.stringify({ error: 'label_taken', message: 'x' }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      state.connections = state.connections.map((c) =>
        c.id === 'c1' ? { ...c, ...body } : c,
      );
      return { id: 'c1', label: body.label };
    },
    'DELETE workspaces/w1/connections/c1': () => {
      state.deletes.push('c1');
      state.connections = [];
      return { id: 'c1' };
    },
    'GET workspaces': () => ({ items: [], next_cursor: null }),
  };
  return {
    state,
    ...boot({
      routes,
      session: signedIn,
      hash,
      redirect: (url) => state.redirects.push(url),
    }),
  };
}
const panel = (document) =>
  document.querySelector('[data-section=connections]');
const row = (document, id = 'c1') =>
  panel(document).querySelector(`[data-connection=${id}]`);
const act = (document, action, id = 'c1') => {
  row(document, id)
    .querySelector('button[data-action=connection-menu]')
    .click();
  row(document, id).querySelector(`[data-action=${action}]`).click();
};

test('the integration page lists this provider accounts with label, account status and no Connections tab', async () => {
  const { app, document } = setup({
    connections: [
      connection(),
      connection({
        id: 'c2',
        label: 'home',
        status: 'needs_reauth',
        account_ref: 'home@example.com',
      }),
    ],
  });
  await app.start();
  assert.equal(document.querySelector('[data-tab=connections]'), null);
  const text = panel(document).textContent;
  for (const expected of ['work', 'home', 'Needs reconnecting'])
    assert.ok(text.includes(expected), expected);
  assert.equal(
    row(document, 'c1').querySelector('.ds-badge'),
    null,
    'a healthy account carries no status chip',
  );
});

test('pending, failed and expired accounts get a status badge and never print null', async () => {
  const { app, document } = setup({
    connections: [
      connection({
        id: 'c2',
        label: null,
        account_ref: null,
        status: 'pending',
      }),
      connection({
        id: 'c3',
        label: null,
        account_ref: null,
        status: 'failed',
        status_reason: 'denied',
      }),
      connection({
        id: 'c4',
        label: null,
        account_ref: null,
        status: 'expired',
      }),
    ],
  });
  await app.start();
  const text = panel(document).textContent;
  for (const expected of ['Waiting for approval', 'Failed', 'Expired'])
    assert.ok(text.includes(expected), expected);
  assert.ok(!text.includes('null'));
});

test('labels and accounts are rendered as text, never as HTML', async () => {
  const { app, document } = setup({
    connections: [
      connection({
        label: '<img src=x onerror=alert(1)>',
        account_ref: '<b>bold</b>',
      }),
    ],
  });
  await app.start();
  assert.equal(panel(document).querySelector('img'), null);
  assert.equal(panel(document).querySelector('b'), null);
  assert.ok(
    panel(document).textContent.includes('<img src=x onerror=alert(1)>'),
  );
});

test('Connect starts the flow for this provider and sends the browser to the provider', async () => {
  const { app, document, state } = setup();
  await app.start();
  document.querySelector('[data-section=header] [data-action=connect]').click();
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(
    state.starts,
    [{ provider: 'gmail', oauth_app: 'platform' }],
    'the header connects with the Gori app',
  );
  assert.equal(
    state.redirects[0],
    'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
  );
});

test('an authorize URL that is not https is never followed', async () => {
  const { app, document, state } = setup({ startUrl: 'javascript:alert(1)' });
  await app.start();
  document.querySelector('[data-section=header] [data-action=connect]').click();
  await waitFor(
    () => panel(document).querySelector('.form-error').textContent.length > 0,
    'error',
  );
  assert.deepEqual(state.redirects, []);
});

test('the header Connect (Gori app) is offered only when the provider is allowed and the Gori app is ready', async () => {
  const off = setup({ googleAllowed: false });
  await off.app.start();
  assert.equal(
    off.document.querySelector('[data-section=header] [data-action=connect]'),
    null,
  );
  const unconfigured = setup({ uses: 'none', connections: [] });
  await unconfigured.app.start();
  assert.equal(
    unconfigured.document.querySelector(
      '[data-section=header] [data-action=connect]',
    ),
    null,
  );
  assert.match(
    panel(unconfigured.document).textContent,
    /No accounts connected yet/,
  );
  const own = setup({ uses: 'own', connections: [] });
  await own.app.start();
  assert.equal(
    own.document.querySelector('[data-section=header] [data-action=connect]'),
    null,
    'no Gori app: the header has no +',
  );
  assert.ok(
    own.document.querySelector(
      '[data-section=workspace-key] [data-action=configure]',
    ),
    'the own-app row is always offered',
  );
});

test('Rename sends the new label and shows the updated list; a taken label is reported in the dialog', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  act(document, 'rename');
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  assert.equal(form.querySelector('[name=label]').value, 'work');
  fill(window, form.querySelector('[name=label]'), 'office');
  submit(window, form);
  await waitFor(() => state.renames.length === 1, 'patch');
  assert.deepEqual(state.renames, [{ label: 'office' }]);
  await waitFor(
    () => panel(document).textContent.includes('office'),
    'refreshed list',
  );
  const taken = setup({ failRename: true });
  await taken.app.start();
  act(taken.document, 'rename');
  const dialog = await waitFor(
    () => taken.document.querySelector('dialog form'),
    'dialog',
  );
  submit(taken.window, dialog);
  await waitFor(
    () =>
      dialog.querySelector('.form-error').textContent.includes('label_taken'),
    'error',
  );
  assert.ok(taken.document.querySelector('dialog[open]'));
});

test('Disconnect asks first, then deletes and refreshes', async () => {
  const { app, document, state } = setup();
  await app.start();
  act(document, 'disconnect');
  const confirm = await waitFor(
    () => document.querySelector('dialog [data-action=confirm-disconnect]'),
    'confirm',
  );
  assert.deepEqual(state.deletes, []);
  confirm.click();
  await waitFor(() => state.deletes.length === 1, 'delete');
  await waitFor(
    () => /No accounts connected yet/.test(panel(document).textContent),
    'refreshed list',
  );
});

test('the result of the provider redirect is shown once, and cleared after an action', async () => {
  for (const [value, pattern] of [
    ['connected', /Account connected/],
    ['reconnected', /Account reconnected/],
    ['denied', /access was denied/],
    ['failed', /Connecting failed/],
  ]) {
    const { app, document } = setup({
      hash: `#/workspaces/w1/integrations/gmail?oauth=${value}`,
    });
    await app.start();
    assert.match(
      panel(document).querySelector('[data-notice=oauth]').textContent,
      pattern,
      value,
    );
  }
  const none = setup({
    hash: '#/workspaces/w1/integrations/gmail?oauth=<script>',
  });
  await none.app.start();
  assert.equal(panel(none.document).querySelector('[data-notice=oauth]'), null);

  const { app, document, window, state } = setup({
    hash: '#/workspaces/w1/integrations/gmail?oauth=connected',
  });
  await app.start();
  assert.ok(panel(document).querySelector('[data-notice=oauth]'));
  act(document, 'rename');
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  fill(window, form.querySelector('[name=label]'), 'office');
  submit(window, form);
  await waitFor(
    () =>
      state.renames.length === 1 &&
      panel(document).textContent.includes('office'),
    'refreshed list',
  );
  assert.equal(panel(document).querySelector('[data-notice=oauth]'), null);
  assert.ok(!window.location.hash.includes('oauth='), window.location.hash);
});

// Per-connection permissions: the Gori app allows three of Gmail's five; compose and labels are not offered.
const picker = (document) => document.querySelector('dialog[open] form');
const ticks = (form) =>
  [...form.querySelectorAll('input[type=checkbox][name=scope]')].map((box) => [
    box.value,
    box.checked,
  ]);
const tick = (form, scope, on) => {
  form.querySelector(`input[value="${scope}"]`).checked = on;
};

test('Connect from Gmail asks which permissions, all the app allows ticked, and starts with the chosen ones', async () => {
  const { app, document, window, state } = setup({
    connections: [],
    platformScopes: [MODIFY, READ, SEND],
  });
  await app.start();
  document.querySelector('[data-section=header] [data-action=connect]').click();
  const form = await waitFor(() => picker(document), 'permission dialog');
  assert.equal(
    document.querySelector('dialog[open] .ds-modal__title').textContent,
    'Choose permissions',
  );
  assert.deepEqual(
    ticks(form),
    [
      [MODIFY, true],
      [READ, true],
      [SEND, true],
    ],
    'only what the app allows, all ticked',
  );
  const send = form.querySelector(`input[value="${SEND}"]`).closest('label');
  assert.match(
    send.textContent,
    /Send email/,
    'labelled by the tools it unlocks',
  );
  assert.equal(
    send.querySelector('code').textContent,
    'gmail.send',
    'with its short name',
  );
  assert.match(
    form.querySelector(`input[value="${READ}"]`).closest('label').textContent,
    /Search messages, Read message/,
  );
  assert.equal(state.starts.length, 0, 'nothing starts before Continue');
  tick(form, SEND, false);
  submit(window, form);
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(state.starts, [
    { provider: 'gmail', scopes: [MODIFY, READ], oauth_app: 'platform' },
  ]);
});

test('the permission dialog refuses to continue with nothing ticked', async () => {
  const { app, document, window, state } = setup({
    connections: [],
    platformScopes: [MODIFY, READ, SEND],
  });
  await app.start();
  document.querySelector('[data-section=header] [data-action=connect]').click();
  const form = await waitFor(() => picker(document), 'permission dialog');
  for (const scope of [MODIFY, READ, SEND]) tick(form, scope, false);
  submit(window, form);
  await waitFor(
    () => form.querySelector('.form-error').textContent.length > 0,
    'error',
  );
  assert.match(form.querySelector('.form-error').textContent, /at least one/);
  assert.deepEqual(state.starts, []);
  assert.ok(document.querySelector('dialog[open]'));
});

test('Edit permissions with only unticks narrows with PATCH and starts nothing', async () => {
  const { app, document, window, state } = setup({
    platformScopes: [MODIFY, READ, SEND],
    connections: [
      connection({
        oauth_app: 'platform',
        scopes: ['openid', 'email', MODIFY, READ, SEND],
      }),
    ],
  });
  await app.start();
  act(document, 'permissions');
  const form = await waitFor(() => picker(document), 'permission dialog');
  assert.deepEqual(ticks(form), [
    [MODIFY, true],
    [READ, true],
    [SEND, true],
  ]);
  tick(form, SEND, false);
  submit(window, form);
  await waitFor(() => state.renames.length === 1, 'patch');
  assert.deepEqual(state.renames, [{ scopes: [MODIFY, READ] }]);
  assert.deepEqual(state.starts, []);
  await waitFor(() => !document.querySelector('dialog[open]'), 'closed');
});

test('Edit permissions ticking one the connection lacks signs in again for this connection with the ticked list', async () => {
  const { app, document, window, state } = setup({
    platformScopes: [MODIFY, READ, SEND],
    connections: [
      connection({ oauth_app: 'platform', scopes: ['openid', 'email', READ] }),
    ],
  });
  await app.start();
  act(document, 'permissions');
  const form = await waitFor(() => picker(document), 'permission dialog');
  assert.deepEqual(ticks(form), [
    [MODIFY, false],
    [READ, true],
    [SEND, false],
  ]);
  tick(form, MODIFY, true);
  submit(window, form);
  await waitFor(() => state.redirects.length === 1, 'redirect');
  assert.deepEqual(state.starts, [
    {
      provider: 'gmail',
      connection_id: 'c1',
      scopes: [MODIFY, READ],
      oauth_app: 'platform',
    },
  ]);
  assert.deepEqual(state.renames, []);
});

test("Edit permissions is not offered when the app allows at most one of the integration's permissions", async () => {
  const { app, document } = setup({ platformScopes: [READ] });
  await app.start();
  row(document).querySelector('button[data-action=connection-menu]').click();
  assert.equal(row(document).querySelector('[data-action=permissions]'), null);
});

test('the Gmail page lists only Gmail connections, not a YouTube connection of the same account', async () => {
  const { app, document } = setup({
    connections: [
      connection(),
      connection({ id: 'c2', integration: 'youtube', label: 'tube' }),
    ],
  });
  await app.start();
  assert.ok(row(document, 'c1'));
  assert.equal(row(document, 'c2'), null);
});

test('Reconnect keeps the permissions it holds and uses the app it was made with, even after the workspace sets its own app', async () => {
  // Made with the Gori app, holding gmail.send; the workspace's own app (now the automatic choice) does not allow gmail.send.
  const { app, document, state } = setup({
    uses: 'own',
    platformScopes: [READ, SEND],
    ownScopes: [READ],
    connections: [
      connection({
        oauth_app: 'platform',
        scopes: ['openid', 'email', READ, SEND],
      }),
    ],
  });
  await app.start();
  act(document, 'reconnect');
  await waitFor(() => state.starts.length === 1, 'start');
  assert.deepEqual(state.starts, [
    {
      provider: 'gmail',
      connection_id: 'c1',
      scopes: [READ, SEND],
      oauth_app: 'platform',
    },
  ]);
});

test("Reconnect after the connection's own app was removed sends no app, so the key source falls back to the Gori app", async () => {
  // A removed own app lists no scopes; nothing is kept, so neither scopes nor oauth_app is sent.
  const { app, document, state } = setup({
    platformScopes: [READ, SEND],
    connections: [
      connection({
        oauth_app: 'workspace',
        status: 'needs_reauth',
        scopes: ['openid', 'email', READ, SEND],
      }),
    ],
  });
  await app.start();
  act(document, 'reconnect');
  await waitFor(() => state.starts.length === 1, 'start');
  assert.deepEqual(state.starts, [{ provider: 'gmail', connection_id: 'c1' }]);
});

test('Reconnect of a Gori-app connection while the Gori app is disabled sends no app either', async () => {
  const { app, document, state } = setup({
    uses: 'own',
    platformEnabled: false,
    platformScopes: [READ, SEND],
    ownScopes: [READ],
    connections: [
      connection({
        oauth_app: 'platform',
        scopes: ['openid', 'email', READ, SEND],
      }),
    ],
  });
  await app.start();
  act(document, 'reconnect');
  await waitFor(() => state.starts.length === 1, 'start');
  assert.deepEqual(state.starts, [{ provider: 'gmail', connection_id: 'c1' }]);
});
