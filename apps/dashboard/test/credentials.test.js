import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_KEY,
  boot,
  fill,
  json,
  spyConsole,
  submit,
  waitFor,
} from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const enabled = ['kakao_search', 'two_keys'].map((id) => ({
  id,
  kind: 'platform_key',
  allowed: true,
  key_source: null,
  uses: 'platform',
}));
const workspace = {
  id: 'w1',
  name: 'Acme',
  created_at: '2026-11-20T10:00:00.000Z',
  integrations: enabled,
};
// two_keys is a made-up provider: no real one takes two fields, but the card supports it.
const providers = [
  { id: 'kakao_search', fields: ['restApiKey'] },
  { id: 'two_keys', fields: ['clientId', 'clientSecret'] },
];
const SECRET = 'S3CRET-VALUE-do-not-leak';
const saved = (over) => ({
  id: 'c1',
  provider: 'kakao_search',
  label: 'Team A',
  key_id: 'k1',
  created_at: '2026-11-24T10:00:00.000Z',
  updated_at: '2026-11-24T10:00:00.000Z',
  ...over,
});

// Each key provider's page lists its saved keys as connections; the own-key row's + opens the consent card.
function setup(
  extra = {},
  { language, provider = 'kakao_search', credentials = [saved()] } = {},
) {
  const state = { credentials, posts: [], patches: [], deletes: [] };
  const routes = {
    'GET workspaces/w1': () => workspace,
    'GET tools': () => [],
    'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
    'GET providers': () => providers,
    'GET workspaces/w1/credentials': () => state.credentials,
    'GET workspaces/w1/oauth-apps': () => [],
    'POST workspaces/w1/credentials': (url, options) => {
      const body = JSON.parse(options.body);
      state.posts.push(body);
      const row = saved({
        id: `c${state.credentials.length + 1}`,
        provider: body.provider,
        label: body.label,
      });
      state.credentials = [...state.credentials, row];
      return row;
    },
    'PATCH workspaces/w1/credentials/c1': (url, options) => {
      const body = JSON.parse(options.body);
      state.patches.push(body);
      state.credentials = state.credentials.map((row) =>
        row.id === 'c1'
          ? { ...row, ...(body.label ? { label: body.label } : {}) }
          : row,
      );
      return state.credentials.find((row) => row.id === 'c1');
    },
    'DELETE workspaces/w1/credentials/c1': () => {
      state.deletes.push('c1');
      state.credentials = state.credentials.filter((row) => row.id !== 'c1');
      return { id: 'c1' };
    },
    ...extra,
  };
  return {
    state,
    ...boot({
      routes,
      session: signedIn,
      hash: `#/workspaces/w1/integrations/${provider}`,
      language,
    }),
  };
}
const section = (document) =>
  document.querySelector(
    '[data-page=workspace-integration] [data-section=key-connections]',
  );
const rows = (document) => [
  ...section(document).querySelectorAll('[data-connection]'),
];
const labels = (document) =>
  rows(document).map(
    (row) => row.querySelector('.connection-row__label').textContent,
  );
const connect = async (document) => {
  (
    await waitFor(
      () =>
        document.querySelector(
          '[data-section=own-keys] [data-action=add-own-key]',
        ),
      'add own key',
    )
  ).click();
  return document.querySelector('dialog[open]');
};
const act = (document, action, id = 'c1') => {
  const row = section(document).querySelector(`[data-connection=${id}]`);
  // Rename is the pencil beside the label; the other actions are in the ⋯ menu.
  if (action !== 'rename')
    row.querySelector('button[data-action=credential-menu]').click();
  row.querySelector(`[data-action=${action}]`).click();
  return document.querySelector('dialog[open]');
};

test('the page lists only this provider keys, by label with the updated time, never a value', async () => {
  const { app, document } = setup(
    {},
    {
      provider: 'kakao_search',
      credentials: [
        saved(),
        saved({ id: 'c2', label: 'Team B' }),
        saved({ id: 'c3', provider: 'two_keys', label: 'News' }),
      ],
    },
  );
  await app.start();
  await waitFor(() => section(document), 'section');
  assert.deepEqual(labels(document), ['Team A', 'Team B']);
  assert.equal(
    rows(document)[0].querySelectorAll('time').length,
    1,
    'the updated time is a <time> element',
  );
  assert.ok(
    !section(document).textContent.includes('k1'),
    'not even the encryption key id',
  );
});

test('the connections note is an info button beside the title whose popover opens on click and closes on Escape', async () => {
  const { app, document } = setup();
  await app.start();
  await waitFor(() => section(document), 'section');
  const head = section(document).querySelector('.accounts-title');
  assert.equal(
    head.querySelector('.accounts-lead'),
    null,
    'no subtitle under the title',
  );
  const button = head.querySelector('button[data-action=info]');
  const panel = document.getElementById(button.getAttribute('aria-controls'));
  assert.equal(button.getAttribute('aria-label'), 'More information');
  assert.equal(
    button.getAttribute('aria-describedby'),
    panel.id,
    'screen readers get the text without opening it',
  );
  assert.match(panel.textContent, /Each saved key is a connection/);
  assert.equal(panel.hidden, true);
  button.click();
  assert.equal(panel.hidden, false);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  button.dispatchEvent(
    new document.defaultView.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
    }),
  );
  assert.equal(panel.hidden, true);
});

test('with no key the page says so and the own-key row offers Add your own key', async () => {
  const { app, document } = setup({}, { credentials: [] });
  await app.start();
  await waitFor(() => section(document), 'section');
  assert.match(section(document).textContent, /No keys connected yet/);
  assert.equal(
    document
      .querySelector('[data-section=own-keys] [data-action=add-own-key]')
      .getAttribute('aria-label'),
    'Add your own key',
  );
});

test('an integration that is not enabled for the workspace is not found', async () => {
  const { app, document } = setup({
    'GET workspaces/w1': () => ({ ...workspace, integrations: [enabled[1]] }),
  });
  await app.start();
  await waitFor(
    () =>
      /not found|doesn't exist|does not exist/i.test(
        document.querySelector('main').textContent,
      ),
    'not found',
  );
  assert.equal(document.querySelector('[data-section=key-connections]'), null);
});

test('the consent card asks for a label and each key with a hint, and its fields are write-only', async () => {
  const { app, document } = setup(
    {},
    { credentials: [saved({ label: 'Kakao Search' })] },
  );
  await app.start();
  const dialog = await connect(document);
  assert.equal(
    dialog.querySelector('.ds-modal__title').textContent,
    'Gori wants to connect to your Kakao Search',
  );
  // Kakao Search is taken, so the second key needs a name of its own.
  assert.equal(dialog.querySelector('[name=label]').value, '');
  const inputs = [...dialog.querySelectorAll('input[type=password]')];
  assert.deepEqual(
    inputs.map((input) => input.name),
    ['restApiKey'],
  );
  for (const input of inputs) {
    assert.equal(input.getAttribute('autocomplete'), 'off');
    const field = input.closest('.ds-field');
    assert.ok(
      field.querySelector(`label[for="${input.id}"]`),
      'every field has a label',
    );
    assert.ok(
      field.querySelector('.ds-field__hint').textContent.length > 10,
      'every key says where to find it',
    );
  }
  assert.deepEqual(
    inputs.map(
      (input) => dialog.querySelector(`label[for="${input.id}"]`).textContent,
    ),
    ['REST API key'],
  );
  assert.ok(
    dialog
      .querySelector('[data-action=connect-key]')
      .classList.contains('ds-btn--block'),
  );
});

test('connecting posts the label and secrets, clears the inputs, never renders them, closes and lists the key', async () => {
  const spy = spyConsole();
  try {
    const { app, document, window, state } = setup({}, { credentials: [] });
    await app.start();
    const dialog = await connect(document);
    const inputs = [...dialog.querySelectorAll('input[type=password]')];
    fill(window, dialog.querySelector('[name=label]'), ' Team news ');
    fill(window, dialog.querySelector('[name=restApiKey]'), SECRET);
    submit(window, dialog.querySelector('form'));
    await waitFor(() => labels(document).length === 1, 'listed');
    assert.deepEqual(state.posts, [
      {
        provider: 'kakao_search',
        label: 'Team news',
        secrets: { restApiKey: SECRET },
      },
    ]);
    for (const input of inputs) assert.equal(input.value, '');
    assert.equal(document.querySelector('dialog[open]'), null);
    assert.ok(!document.documentElement.outerHTML.includes(SECRET));
    assert.ok(!spy.lines.join('\n').includes(SECRET));
  } finally {
    spy.restore();
  }
});

test('a connection without a label is not sent', async () => {
  const { app, document, window, state } = setup(
    {},
    { credentials: [saved({ label: 'Kakao Search' })] },
  );
  await app.start();
  const dialog = await connect(document);
  fill(window, dialog.querySelector('[name=restApiKey]'), SECRET);
  submit(window, dialog.querySelector('form'));
  assert.match(
    dialog.querySelector('[role=alert]').textContent,
    /Enter a name/,
  );
  assert.deepEqual(state.posts, []);
  // The keys typed so far stay, so a missing name does not mean pasting them again.
  assert.equal(dialog.querySelector('[name=restApiKey]').value, SECRET);
});

test('a blank key field says so and keeps what was typed in the others', async () => {
  const { app, document, window, state } = setup(
    {},
    { provider: 'two_keys', credentials: [] },
  );
  await app.start();
  const dialog = await connect(document);
  fill(window, dialog.querySelector('[name=clientId]'), 'id');
  submit(window, dialog.querySelector('form'));
  assert.match(
    dialog.querySelector('[role=alert]').textContent,
    /Enter every key/,
  );
  assert.equal(dialog.querySelector('[name=clientId]').value, 'id');
  assert.equal(
    document.activeElement,
    dialog.querySelector('[name=clientSecret]'),
  );
  assert.deepEqual(state.posts, []);
});

test('a failed connect clears the secret fields, shows the error code, and never echoes the value (Review Focus 3)', async () => {
  const { app, document, window } = setup(
    {
      'POST workspaces/w1/credentials': () =>
        json(
          {
            error: 'label_taken',
            message: 'Another connection already has that label',
          },
          409,
        ),
    },
    { credentials: [] },
  );
  await app.start();
  const dialog = await connect(document);
  fill(window, dialog.querySelector('[name=restApiKey]'), SECRET);
  submit(window, dialog.querySelector('form'));
  await waitFor(
    () =>
      dialog.querySelector('[role=alert]')?.textContent.includes('label_taken'),
    'error',
  );
  for (const input of dialog.querySelectorAll('input[type=password]'))
    assert.equal(input.value, '');
  assert.ok(!document.documentElement.outerHTML.includes(SECRET));
  assert.equal(labels(document).length, 0);
});

test('Rename sends the new label and shows it', async () => {
  const { app, document, window, state } = setup(
    {},
    { provider: 'kakao_search' },
  );
  await app.start();
  await waitFor(() => section(document), 'section');
  const dialog = act(document, 'rename');
  fill(window, dialog.querySelector('[name=label]'), 'Primary');
  submit(window, dialog.querySelector('form'));
  await waitFor(() => labels(document)[0] === 'Primary', 'renamed');
  assert.deepEqual(state.patches, [{ label: 'Primary' }]);
});

test('Replace key sends only the new secrets and clears them', async () => {
  const { app, document, window, state } = setup(
    {},
    { provider: 'kakao_search' },
  );
  await app.start();
  await waitFor(() => section(document), 'section');
  const dialog = act(document, 'replace');
  assert.match(dialog.querySelector('.ds-modal__title').textContent, /Team A/);
  fill(window, dialog.querySelector('[name=restApiKey]'), SECRET);
  submit(window, dialog.querySelector('form'));
  await waitFor(() => state.patches.length === 1, 'patched');
  assert.deepEqual(state.patches, [{ secrets: { restApiKey: SECRET } }]);
  assert.equal(dialog.querySelector('[name=restApiKey]').value, '');
  assert.ok(!document.documentElement.outerHTML.includes(SECRET));
});

test('Remove asks to confirm, then deletes that key', async () => {
  const { app, document, state } = setup({}, { provider: 'kakao_search' });
  await app.start();
  await waitFor(() => section(document), 'section');
  const dialog = act(document, 'remove');
  assert.match(dialog.textContent, /Team A/);
  assert.ok(
    dialog
      .querySelector('[data-action=confirm-remove]')
      .classList.contains('ds-btn--danger-outline'),
  );
  dialog.querySelector('[data-action=confirm-remove]').click();
  await waitFor(() => labels(document).length === 0, 'removed');
  assert.deepEqual(state.deletes, ['c1']);
  assert.equal(document.querySelector('dialog[open]'), null);
});

test('a 401 while connecting returns to sign-in', async () => {
  const { app, document, window } = setup(
    {
      'POST workspaces/w1/credentials': () =>
        json({ error: 'unauthorized' }, 401),
    },
    { credentials: [] },
  );
  await app.start();
  const dialog = await connect(document);
  fill(window, dialog.querySelector('[name=restApiKey]'), SECRET);
  submit(window, dialog.querySelector('form'));
  await waitFor(() => document.querySelector('input#admin-key'), 'sign-in');
  assert.ok(!document.documentElement.outerHTML.includes(SECRET));
});

test('provider names, the description and field labels follow the locale', async () => {
  const { app, document } = setup(
    {},
    { language: 'ko-KR', provider: 'kakao_search', credentials: [] },
  );
  await app.start();
  const header = await waitFor(
    () => document.querySelector('[data-section=header]'),
    'header',
  );
  assert.match(
    header.querySelector('.integration-head__name').textContent,
    /^카카오/,
  );
  assert.match(
    header.querySelector('.integration-head__lead').textContent,
    /카카오 로컬/,
  );
  const dialog = await connect(document);
  assert.equal(
    dialog.querySelector('.ds-modal__title').textContent,
    'Gori에서 카카오 검색에 연결하려고 합니다',
  );
  assert.equal(
    dialog.querySelector('label[for$=restApiKey]').textContent,
    'REST API 키',
  );
});

test('a failing providers request shows the error code', async () => {
  const { app, document } = setup({
    'GET providers': () => json({ error: 'internal_error' }, 500),
  });
  await app.start();
  assert.equal(
    document.querySelector('main code').textContent,
    'internal_error',
  );
});

test('a save that worked but whose reload failed is not reported as a failed save', async () => {
  let failReload = false;
  const { app, document, window, state } = setup(
    {
      'GET workspaces/w1/credentials': () =>
        failReload ? json({ error: 'internal_error' }, 500) : state.credentials,
    },
    { credentials: [] },
  );
  await app.start();
  const dialog = await connect(document);
  fill(window, dialog.querySelector('[name=restApiKey]'), SECRET);
  failReload = true;
  submit(window, dialog.querySelector('form'));
  // A save re-renders the page (which key is in use may change); the failed reload is the page's error, with Retry.
  await waitFor(
    () => document.querySelector('main code')?.textContent === 'internal_error',
    'page error',
  );
  assert.equal(state.posts.length, 1, 'the POST itself succeeded');
  assert.equal(
    dialog.querySelector('[role=alert]').textContent.trim(),
    '',
    'the dialog does not claim the save failed',
  );
  failReload = false;
  document.querySelector('main [data-action=retry]').click();
  await waitFor(
    () => section(document) && labels(document).length === 1,
    'listed after Retry',
  );
});

test('a saved key row has Rename in its menu; the box has no + Connect, and the own-key row opens the consent card', async () => {
  const { app, document } = setup({}, { provider: 'kakao_search' });
  await app.start();
  const section = await waitFor(
    () => document.querySelector('[data-section=key-connections]'),
    'section',
  );
  assert.ok(
    section.querySelector('[data-menu=credential] [data-action=rename]'),
  );
  assert.equal(
    section.querySelector('.ds-badge'),
    null,
    'a saved key carries no status chip',
  );
  assert.equal(section.querySelector('[data-action=connect-inline]'), null);
  document
    .querySelector('[data-section=own-keys] [data-action=add-own-key]')
    .click();
  const dialog = await waitFor(
    () => document.querySelector('dialog[open] [data-action=connect-key]'),
    'consent',
  );
  assert.ok(dialog);
});
