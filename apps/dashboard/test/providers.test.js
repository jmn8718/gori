import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ADMIN_KEY, boot, catalog, fill, submit, waitFor } from './helpers.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const REDIRECT = 'https://gori.example/v1/oauth/callback';
const SEND = 'https://www.googleapis.com/auth/gmail.send';
const YT = 'https://www.googleapis.com/auth/youtube.readonly';
const TOOLS = [
  {
    id: 'gmail.send_email',
    provider: 'gmail',
    title: 'Send email',
    scope: [SEND],
  },
  {
    id: 'youtube.search_videos',
    provider: 'youtube',
    title: 'YouTube video search',
    scope: [YT],
  },
  {
    id: 'kakao_search.search_places',
    provider: 'kakao_search',
    title: 'Place search',
  },
];
const view = (over) => ({
  id: 'google',
  title: 'Google',
  configured: false,
  enabled: false,
  client_id: null,
  scopes: [],
  allowed_scopes: ['openid', 'email', GMAIL],
  redirect_uri: REDIRECT,
  ...over,
});

function setup(initial = view(), { failPut, config } = {}) {
  const state = { provider: initial, puts: [], deletes: 0 };
  const routes = {
    'GET oauth/providers': () => [
      state.provider,
      view({ id: 'instagram', title: 'Instagram', configured: true }),
    ],
    'PUT oauth/providers/google': (url, options) => {
      const body = JSON.parse(options.body);
      state.puts.push(body);
      if (failPut)
        return new Response(
          JSON.stringify({ error: 'forbidden', message: 'no' }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      state.provider = view({
        configured: true,
        client_id: body.client_id,
        scopes: ['openid', 'email', ...(body.scopes ?? [])],
      });
      return state.provider;
    },
    'DELETE oauth/providers/google': () => {
      state.deletes += 1;
      state.provider = view();
      return { provider: 'google' };
    },
    'GET workspaces': () => ({ items: [], next_cursor: null }),
    'GET tools': () => TOOLS,
    'GET integrations/google': () => ({
      id: 'google',
      kind: 'oauth',
      access: 'public',
      platform_configured: state.provider.configured,
    }),
    ...(config ? { 'GET config.json': config } : {}),
  };
  return {
    state,
    ...boot({ routes, session: signedIn, hash: '#/integrations/google' }),
  };
}
const card = (document) => document.querySelector('[data-provider=google]');
// The app's form is on the page: client id, secret, permissions, the redirect URI and Remove. No dialog opens.
const openConfigure = (document) =>
  waitFor(() => card(document)?.querySelector('form'), 'form');

test('the Google integration page shows the OAuth app form inline, with the client id and redirect URI', async () => {
  const { app, document } = setup(
    view({
      configured: true,
      enabled: true,
      client_id: 'cid-123',
      scopes: ['openid', 'email'],
    }),
  );
  await app.start();
  await waitFor(() => card(document), 'card');
  assert.equal(card(document).querySelector('h2').textContent, 'OAuth app');
  assert.equal(
    card(document).querySelector('[data-status]').textContent,
    'Configured',
  );
  assert.ok(card(document).querySelector('[data-status] .ds-badge--ok'));
  const form = await openConfigure(document);
  assert.equal(document.querySelector('dialog[open]'), null, 'no dialog');
  assert.equal(form.querySelector('[name=client_id]').value, 'cid-123');
  assert.equal(form.querySelector('[data-redirect-uri]').textContent, REDIRECT);
  assert.ok(
    form
      .querySelector('[data-action=copy-redirect] use')
      .getAttribute('href')
      .endsWith('#copy'),
  );
  assert.ok(form.querySelector('[data-action=remove]'));
});

test('an unconfigured provider says so, and a missing public URL explains how to fix it', async () => {
  const { app, document } = setup(view({ redirect_uri: null }));
  await app.start();
  assert.equal(
    card(document).querySelector('[data-status]').textContent,
    'Not configured',
  );
  assert.ok(!card(document).querySelector('[data-status] .ds-badge--ok'));
  const form = await openConfigure(document);
  assert.match(form.textContent, /GORI_PUBLIC_URL/);
  assert.equal(form.querySelector('[data-action=copy-redirect]'), null);
  assert.equal(form.querySelector('[data-action=remove]'), null);
});

test("the app form never shows a stored secret and offers only the provider's extra scopes", async () => {
  const { app, document } = setup(
    view({
      configured: true,
      enabled: true,
      client_id: 'cid-123',
      scopes: ['openid', 'email', GMAIL],
    }),
  );
  await app.start();
  const form = await openConfigure(document);
  const secret = form.querySelector('[name=client_secret]');
  assert.deepEqual(
    [secret.type, secret.value, form.querySelector('[name=client_id]').value],
    ['password', '', 'cid-123'],
  );
  const boxes = [...form.querySelectorAll('input[type=checkbox][name=scope]')];
  assert.deepEqual(
    boxes.map((box) => [box.value, box.checked]),
    [[GMAIL, true]],
  );
  assert.equal(form.querySelector('[name=enabled]'), null);
});

test("the app form leaves out the provider's own base scopes", async () => {
  const { app, document } = setup(
    view({
      configured: true,
      enabled: true,
      client_id: 'cid-123',
      scopes: ['openid'],
      base_scopes: ['openid'],
    }),
  );
  await app.start();
  const form = await openConfigure(document);
  // Gmail's permission under its heading; email, which no integration uses, last under the plain one.
  assert.deepEqual(
    [...form.querySelectorAll('input[type=checkbox][name=scope]')].map(
      (box) => box.value,
    ),
    [GMAIL, 'email'],
  );
});

test('saving sends the client secret only when typed, clears the field, and refreshes the page', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const form = await openConfigure(document);
  fill(window, form.querySelector('[name=client_id]'), 'cid-9');
  fill(window, form.querySelector('[name=client_secret]'), 'TOP-SECRET-VALUE');
  form.querySelector('input[name=scope]').checked = true;
  submit(window, form);
  await waitFor(() => state.puts.length === 1, 'put');
  assert.deepEqual(state.puts[0], {
    client_id: 'cid-9',
    client_secret: 'TOP-SECRET-VALUE',
    scopes: [GMAIL],
  });
  assert.equal(form.querySelector('[name=client_secret]').value, '');
  await waitFor(
    () =>
      card(document)?.querySelector('[data-status]').textContent ===
      'Configured',
    'refreshed card',
  );
  assert.ok(!document.body.textContent.includes('TOP-SECRET-VALUE'));
  const again = await openConfigure(document);
  assert.equal(again.querySelector('[name=client_secret]').value, '');
  submit(window, again);
  await waitFor(() => state.puts.length === 2, 'second put');
  assert.ok(
    !('client_secret' in state.puts[1]),
    'leaving the secret empty keeps the stored one',
  );
});

test('a first save without a secret is refused in the form without a request', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const form = await openConfigure(document);
  fill(window, form.querySelector('[name=client_id]'), 'cid');
  submit(window, form);
  await waitFor(
    () => form.querySelector('.form-error').textContent.length > 0,
    'error',
  );
  assert.deepEqual(state.puts, []);
});

test('an API error is shown in the form with its code', async () => {
  const { app, document, window } = setup(
    view({ configured: true, client_id: 'c' }),
    { failPut: true },
  );
  await app.start();
  const form = await openConfigure(document);
  submit(window, form);
  await waitFor(
    () => form.querySelector('.form-error').textContent.includes('forbidden'),
    'error',
  );
  assert.equal(
    form.querySelector('[name=client_id]').value,
    'c',
    'the form keeps what was typed',
  );
});

test('removing a provider asks first, then deletes it', async () => {
  const { app, document, state } = setup(
    view({ configured: true, enabled: true, client_id: 'c' }),
  );
  await app.start();
  (await openConfigure(document)).querySelector('[data-action=remove]').click();
  const confirm = await waitFor(
    () => document.querySelector('dialog [data-action=confirm-remove]'),
    'confirm',
  );
  assert.equal(state.deletes, 0);
  confirm.click();
  await waitFor(() => state.deletes === 1, 'delete');
  await waitFor(
    () =>
      card(document)?.querySelector('[data-status]').textContent ===
      'Not configured',
    'refreshed card',
  );
});

test('copy puts the redirect URI on the clipboard', async () => {
  const { app, document, window } = setup(
    view({ configured: true, client_id: 'c' }),
  );
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    value: {
      writeText: async (text) => {
        copied.push(text);
      },
    },
    configurable: true,
  });
  await app.start();
  (await openConfigure(document))
    .querySelector('[data-action=copy-redirect]')
    .click();
  await waitFor(() => copied.length === 1, 'copy');
  assert.deepEqual(copied, [REDIRECT]);
});

test('an integration page shows only its own OAuth app, not every provider', async () => {
  const { app, document } = setup();
  await app.start();
  await openConfigure(document);
  assert.deepEqual(
    [
      ...document.querySelectorAll(
        '[data-section=platform-key] [data-provider]',
      ),
    ].map((node) => node.dataset.provider),
    ['google'],
  );
});

test('the English and Korean catalogs match and the provider views never insert HTML', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  for (const file of ['providers.js', 'workspace-connections.js']) {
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

test('a provider with no extra scopes shows no checkboxes, and the note from its catalog hint', async () => {
  const { oauth_providers } = catalog();
  const config = () => ({
    oauth_providers: {
      ...oauth_providers,
      google: {
        ...oauth_providers.google,
        hint: {
          en: 'Profile items are set in the console.',
          ko: '프로필 항목은 콘솔에서 설정합니다.',
        },
      },
    },
  });
  const { app, document } = setup(
    view({
      configured: true,
      enabled: true,
      client_id: 'cid-123',
      scopes: [],
      allowed_scopes: [],
      base_scopes: [],
    }),
    { config },
  );
  await app.start();
  const form = await openConfigure(document);
  assert.equal(form.querySelector('input[type=checkbox]'), null);
  assert.equal(
    form.querySelector('[data-provider-hint]').textContent,
    'Profile items are set in the console.',
  );
});

test('a provider without a catalog hint shows no note', async () => {
  const { app, document } = setup(
    view({
      configured: true,
      enabled: true,
      client_id: 'cid-123',
      scopes: [],
      allowed_scopes: [],
      base_scopes: [],
    }),
  );
  await app.start();
  assert.equal(
    (await openConfigure(document)).querySelector('[data-provider-hint]'),
    null,
  );
});

test('the app form groups its permissions by the integrations that use the app, names their tools, and links the docs', async () => {
  const { app, document, window, state } = setup(
    view({
      configured: true,
      client_id: 'cid',
      scopes: ['openid', 'email', SEND],
      allowed_scopes: ['openid', 'email', GMAIL, SEND, YT],
    }),
  );
  await app.start();
  const form = await openConfigure(document);
  const groups = [...form.querySelectorAll('fieldset')].map((set) => [
    set.querySelector('legend').textContent,
    [...set.querySelectorAll('input[name=scope]')].map((box) => box.value),
  ]);
  assert.deepEqual(groups, [
    ['Gmail', [GMAIL, SEND]],
    ['YouTube', [YT]],
  ]);
  const send = form.querySelector(`input[value="${SEND}"]`);
  assert.equal(send.checked, true);
  assert.match(send.closest('label').textContent, /Send email/);
  assert.equal(
    send.closest('label').querySelector('code').textContent,
    'gmail.send',
  );
  assert.match(
    form.querySelector(`input[value="${YT}"]`).closest('label').textContent,
    /YouTube video search/,
  );
  const hint = form.querySelector('[data-hint=app-scopes]');
  assert.ok(
    hint
      .querySelector('a')
      .getAttribute('href')
      .endsWith('docs/operations.md#oauth-connections'),
  );
  form.querySelector(`input[value="${YT}"]`).checked = true;
  submit(window, form);
  await waitFor(() => state.puts.length === 1, 'put');
  assert.deepEqual(
    state.puts[0].scopes,
    [SEND, YT],
    "saving still sends the app's scopes",
  );
});
