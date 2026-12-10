import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const SECRET = 'OWN-APP-SECRET-do-not-leak';
const REDIRECT = 'https://gori.example/v1/oauth/callback';
const app = (over) => ({
  id: 'google',
  title: 'Google',
  configured: false,
  client_id: null,
  scopes: [],
  allowed_scopes: ['openid', 'email', GMAIL],
  redirect_uri: REDIRECT,
  connections: 0,
  ...over,
});

function setup({
  initial = app(),
  hash = '#/workspaces/w1/integrations/gmail',
  override = {},
} = {}) {
  const state = { app: initial, puts: [], deletes: 0, keySources: [] };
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
        {
          id: 'gmail',
          kind: 'oauth',
          oauth_provider: 'google',
          allowed: true,
          key_source: null,
          uses: state.app.configured ? 'own' : 'platform',
          platform_available: true,
        },
      ],
    }),
    'GET workspaces/w1/keys': () => [],
    'GET tools': () => [],
    'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
    'GET providers': () => [{ id: 'kakao_search', fields: ['restApiKey'] }],
    'GET workspaces/w1/credentials': () => [],
    'GET workspaces/w1/oauth-apps': () => [
      state.app,
      app({ id: 'microsoft', title: 'Microsoft' }),
    ],
    'PUT workspaces/w1/oauth-apps/google': (url, options) => {
      const body = JSON.parse(options.body);
      state.puts.push(body);
      state.app = app({
        configured: true,
        client_id: body.client_id,
        scopes: ['openid', 'email', ...(body.scopes ?? [])],
        connections: 0,
      });
      return { ...state.app, reconnect: 0 };
    },
    'DELETE workspaces/w1/oauth-apps/google': () => {
      state.deletes += 1;
      state.app = app();
      return { provider: 'google', reconnect: 0 };
    },
    'PUT workspaces/w1/integrations/gmail': (url, options) => {
      const body = JSON.parse(options.body);
      state.keySources.push(body);
      return { provider: 'gmail', ...body };
    },
    'GET workspaces/w1/connections': () => [
      {
        id: 'c1',
        user_id: '',
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        account_ref: 'work@x',
        status: 'active',
        status_reason: null,
        scopes: ['openid'],
        last_error_code: null,
        created_at: 'now',
        oauth_app: 'workspace',
      },
    ],
    'GET oauth/providers': () => [
      {
        id: 'google',
        title: 'Google',
        configured: true,
        enabled: true,
        client_id: 'gori',
        scopes: [],
        allowed_scopes: ['openid', 'email'],
        redirect_uri: REDIRECT,
      },
    ],
    ...override,
  };
  return { state, ...boot({ routes, session: signedIn, hash }) };
}
const section = (document) =>
  document.querySelector('[data-section=oauth-apps]');
const card = (document) =>
  section(document)?.querySelector('[data-provider=google]');
// The box's button opens the workspace's own app form in a modal.
const openConfigure = async (document) => {
  card(document).querySelector('[data-action=configure]').click();
  return waitFor(() => document.querySelector('dialog[open] form'), 'dialog');
};

test('the integration page has an OAuth apps section with the Google app form and the redirect URI', async () => {
  const { app: started, document } = setup();
  await started.start();
  const google = await waitFor(() => card(document), 'card');
  assert.equal(
    google.querySelector('[data-status]'),
    null,
    'the own-app row has no status chip',
  );
  const form = await openConfigure(document);
  assert.equal(form.querySelector('[data-redirect-uri]').textContent, REDIRECT);
  assert.equal(
    google.querySelector('form'),
    null,
    'the form is in the modal, not on the page',
  );
  assert.equal(
    google.querySelector('[data-action=configure]').getAttribute('aria-label'),
    'Configure your own credentials',
  );
  assert.equal(
    google.querySelector('[data-action=connect-own]'),
    null,
    'no Connect until the app is configured',
  );
});

test('saving a workspace app sends it to the workspace route and never renders the secret', async () => {
  const { app: started, document, window, state } = setup();
  await started.start();
  await waitFor(() => card(document), 'card');
  const form = await openConfigure(document);
  fill(window, form.querySelector('[name=client_id]'), 'own-cid');
  fill(window, form.querySelector('[name=client_secret]'), SECRET);
  form.querySelector('input[name=scope]').checked = true;
  submit(window, form);
  await waitFor(() => state.puts.length === 1, 'put');
  assert.deepEqual(state.puts[0], {
    client_id: 'own-cid',
    client_secret: SECRET,
    scopes: [GMAIL],
  });
  assert.equal(form.querySelector('[name=client_secret]').value, '');
  await waitFor(() => !document.querySelector('dialog[open]'), 'modal closed');
  await waitFor(
    () =>
      card(document)
        ?.querySelector('[data-action=configure]')
        ?.getAttribute('aria-label') === 'Edit your credentials',
    'refreshed',
  );
  assert.equal(
    card(document).querySelector('[data-status]'),
    null,
    'a set app has no status chip either',
  );
  assert.ok(!document.body.textContent.includes(SECRET));
});

test('a different client id with connected accounts asks first and sends nothing until confirmed', async () => {
  const {
    app: started,
    document,
    window,
    state,
  } = setup({
    initial: app({ configured: true, client_id: 'old-cid', connections: 2 }),
  });
  await started.start();
  await waitFor(() => card(document), 'card');
  const form = await openConfigure(document);
  fill(window, form.querySelector('[name=client_id]'), 'new-cid');
  fill(window, form.querySelector('[name=client_secret]'), SECRET);
  submit(window, form);
  const warning = await waitFor(
    () => form.querySelector('[data-confirm]:not([hidden])'),
    'warning',
  );
  assert.match(warning.textContent, /2/);
  assert.equal(state.puts.length, 0);
  submit(window, form);
  await waitFor(() => state.puts.length === 1, 'put');
  assert.deepEqual(
    [state.puts[0].client_id, state.puts[0].client_secret],
    ['new-cid', SECRET],
    'the typed secret is kept for the confirmed save',
  );
});

test('once configured, the own-app row connects with the workspace app', async () => {
  const starts = [];
  const { app: started, document } = setup({
    initial: app({ configured: true, client_id: 'own-cid' }),
    override: {
      'POST workspaces/w1/connections/start': (url, options) => {
        starts.push(JSON.parse(options.body));
        return {
          authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s',
        };
      },
    },
  });
  await started.start();
  const connect = await waitFor(
    () => card(document)?.querySelector('[data-action=connect-own]'),
    'connect',
  );
  assert.equal(
    card(document)
      .querySelector('[data-action=configure]')
      .getAttribute('aria-label'),
    'Edit your credentials',
  );
  connect.click();
  await waitFor(() => starts.length === 1, 'start');
  assert.deepEqual(starts, [{ provider: 'gmail', oauth_app: 'own' }]);
});

test('the same client id saves without asking', async () => {
  const {
    app: started,
    document,
    window,
    state,
  } = setup({
    initial: app({ configured: true, client_id: 'old-cid', connections: 2 }),
  });
  await started.start();
  await waitFor(() => card(document), 'card');
  const form = await openConfigure(document);
  submit(window, form);
  await waitFor(() => state.puts.length === 1, 'put');
});

test('removing a workspace app with connected accounts names how many need reconnecting', async () => {
  const {
    app: started,
    document,
    state,
  } = setup({
    initial: app({ configured: true, client_id: 'old-cid', connections: 2 }),
  });
  await started.start();
  await waitFor(() => card(document), 'card');
  // The modal lifts the form's buttons into its footer.
  (await openConfigure(document))
    .closest('dialog')
    .querySelector('[data-action=remove]')
    .click();
  const confirm = await waitFor(
    () => document.querySelector('dialog [data-action=confirm-remove]'),
    'confirm',
  );
  const text = document.querySelector('dialog[open]').textContent;
  assert.match(text, /2/);
  assert.ok(
    !/until the app is configured again/.test(text),
    'a workspace app does not come back by re-adding it',
  );
  confirm.click();
  await waitFor(() => state.deletes === 1, 'delete');
});

test('an OAuth integration page has no key picker: each Connect button says which app it uses', async () => {
  const { app: started, document } = setup();
  await started.start();
  await waitFor(() => card(document), 'own-app row');
  assert.equal(document.querySelector('select[name=key_source]'), null);
});

test('a failing OAuth apps request shows the error in its section and leaves the rest of the page usable', async () => {
  const { app: started, document } = setup({
    override: {
      'GET workspaces/w1/oauth-apps': () =>
        json({ error: 'internal_error' }, 500),
    },
  });
  await started.start();
  await waitFor(
    () =>
      section(document)?.querySelector('code')?.textContent ===
      'internal_error',
    'error in the OAuth apps section',
  );
  assert.ok(
    document.querySelector('[data-section=header] [data-action=connect]'),
    'the Gori app can still be connected',
  );
});

test('catalogs match and the views never insert HTML', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  for (const file of ['providers.js', 'workspace-credentials.js']) {
    assert.ok(
      !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(
        readFileSync(
          new URL(`../public/js/views/${file}`, import.meta.url),
          'utf8',
        ),
      ),
      file,
    );
  }
});

test('the OAuth apps section lists only this integration app', async () => {
  const { app: started, document } = setup();
  await started.start();
  await waitFor(() => card(document), 'card');
  // microsoft has an app too, but this page is google's.
  assert.deepEqual(
    [...section(document).querySelectorAll('[data-provider]')].map(
      (node) => node.dataset.provider,
    ),
    ['google'],
  );
});

test('the own app form groups permissions per integration and explains they are a limit', async () => {
  const { app: started, document } = setup({
    initial: app({
      configured: true,
      client_id: 'own',
      scopes: ['openid', 'email', GMAIL],
    }),
    override: {
      'GET tools': () => [
        {
          id: 'gmail.search_messages',
          provider: 'gmail',
          title: 'Gmail message search',
          scope: [GMAIL],
        },
      ],
    },
  });
  await started.start();
  await waitFor(() => card(document), 'card');
  const form = await openConfigure(document);
  assert.deepEqual(
    [...form.querySelectorAll('fieldset legend')].map(
      (legend) => legend.textContent,
    ),
    ['Gmail'],
  );
  assert.match(
    form.querySelector(`input[value="${GMAIL}"]`).closest('label').textContent,
    /Gmail message search/,
  );
  assert.ok(
    form
      .querySelector('[data-hint=app-scopes] a')
      .getAttribute('href')
      .endsWith('docs/operations.md#oauth-connections'),
  );
});
