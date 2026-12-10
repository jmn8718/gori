import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const TOKEN = `gori_${'ab12'.repeat(16)}`;
const workspace = {
  id: 'w1',
  name: 'Acme',
  created_at: '2026-11-20T10:00:00.000Z',
};
const key = (id, name, revoked = null) => ({
  id,
  name,
  created_at: '2026-11-21T10:00:00.000Z',
  revoked_at: revoked,
});

function setup(initialKeys, extra = {}) {
  const state = { keys: initialKeys, calls: [] };
  const routes = {
    'GET workspaces/w1': () => workspace,
    'GET workspaces/w1/keys': () => state.keys,
    'GET workspaces': () => ({ items: [workspace], next_cursor: null }),
    'POST workspaces/w1/keys': (url, options) => {
      const { name } = JSON.parse(options.body);
      state.keys = [...state.keys, key('new-key-id-0001', name)];
      state.calls.push(['POST', name]);
      return json(
        {
          id: 'new-key-id-0001',
          name,
          created_at: '2026-11-26T10:00:00.000Z',
          token: TOKEN,
        },
        201,
      );
    },
  };
  for (const id of initialKeys.map((k) => k.id).concat('new-key-id-0001')) {
    routes[`DELETE workspaces/w1/keys/${id}`] = () => {
      state.keys = state.keys.map((k) =>
        k.id === id ? { ...k, revoked_at: '2026-11-26T11:00:00.000Z' } : k,
      );
      state.calls.push(['DELETE', id]);
      return { id, revoked_at: '2026-11-26T11:00:00.000Z' };
    };
  }
  Object.assign(routes, extra);
  return {
    state,
    ...boot({ routes, session: signedIn, hash: '#/workspaces/w1?tab=keys' }),
  };
}

test('the detail shows the workspace name, the keys table with statuses and revoke only for active keys', async () => {
  const { app, document } = setup([
    key('k1-aaaaaaaa', 'agent'),
    key('k2-bbbbbbbb', 'old', '2026-11-22T10:00:00.000Z'),
  ]);
  await app.start();
  assert.equal(document.querySelector('h1').textContent, 'Acme - w1');
  const rows = [...document.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Active/);
  assert.match(rows[1].textContent, /Revoked/);
  assert.ok(
    rows[1].querySelector('.ds-badge--danger'),
    'revoked keys are coloured',
  );
  assert.doesNotMatch(
    rows[1].textContent,
    /2026|Nov/,
    'no revoke date in the table',
  );
  assert.equal(
    document.querySelector('tbody [data-action=revoke]'),
    null,
    'no revoke button in the table',
  );
  assert.ok(rows[0].querySelector('[data-action=view-key]'));
  assert.equal(
    document.querySelector('[aria-current=page]').getAttribute('href'),
    '#/workspaces',
  );
});

test('hostile key names are plain text (Review Focus 2)', async () => {
  const { app, document } = setup([
    key('k1-aaaaaaaa', '<img src=x onerror=alert(1)>'),
  ]);
  await app.start();
  assert.equal(document.querySelectorAll('main img').length, 0);
  assert.ok(
    document
      .querySelector('main')
      .textContent.includes('<img src=x onerror=alert(1)>'),
  );
});

test('creating a key shows the token once; it cannot be dismissed early and vanishes on confirm (Review Focus 3)', async () => {
  const { app, document, window, state } = setup([key('k1-aaaaaaaa', 'agent')]);
  await app.start();
  document.querySelector('[data-action=create-key]').click();
  const form = document.querySelector('dialog[open] form');
  fill(window, form.querySelector('input[name=name]'), 'ci');
  submit(window, form);
  const tokenNode = await waitFor(
    () => document.querySelector('dialog[open] [data-token]'),
    'token dialog',
  );
  assert.deepEqual(state.calls[0], ['POST', 'ci']);
  assert.equal(tokenNode.textContent, TOKEN);
  const dialog = tokenNode.closest('dialog');

  // No way out but the confirm button: no cancel or close control, Esc and backdrop clicks are blocked.
  assert.equal(
    dialog.querySelectorAll('button').length > 0 &&
      ![...dialog.querySelectorAll('button')].some((b) =>
        /cancel|close/i.test(b.textContent),
      ),
    true,
  );
  const cancel = new window.Event('cancel', { cancelable: true });
  dialog.dispatchEvent(cancel);
  assert.equal(cancel.defaultPrevented, true, 'Esc is blocked');
  let reachedDocument = false;
  document.addEventListener('click', () => {
    reachedDocument = true;
  });
  dialog.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(
    reachedDocument,
    false,
    'a backdrop click never reaches the design-system closer',
  );
  assert.ok(dialog.hasAttribute('open'));

  dialog.querySelector('[data-action=confirm-token]').click();
  await waitFor(() => !document.querySelector('dialog'), 'dialog removed');
  assert.ok(
    !document.documentElement.outerHTML.includes(TOKEN),
    'the token is gone from the DOM',
  );
  await waitFor(
    () => document.querySelectorAll('tbody tr').length === 2,
    'the new key is listed (without its token)',
  );

  await app.navigate('#/workspaces');
  await app.navigate('#/workspaces/w1?tab=keys');
  assert.ok(
    !document.documentElement.outerHTML.includes(TOKEN),
    'not recoverable by navigating away and back',
  );
});

test('the token is not logged or stored anywhere', async () => {
  const { app, document, window } = setup([]);
  await app.start();
  document.querySelector('[data-action=create-key]').click();
  const form = document.querySelector('dialog[open] form');
  fill(window, form.querySelector('input[name=name]'), 'ci');
  submit(window, form);
  await waitFor(() => document.querySelector('[data-token]'), 'token');
  assert.ok(!JSON.stringify({ ...window.sessionStorage }).includes(TOKEN));
  assert.ok(!JSON.stringify({ ...window.localStorage }).includes(TOKEN));
  assert.ok(!window.location.href.includes(TOKEN));
});

test('revoking asks to type the key name, uses a danger outline button, then revokes', async () => {
  const { app, document, window, state } = setup([key('k1-aaaaaaaa', 'agent')]);
  await app.start();
  document.querySelector('[data-action=view-key]').click();
  const open = document.querySelector('dialog[open] [data-action=revoke]');
  assert.ok(open.classList.contains('ds-btn--danger-outline'));
  open.click();
  const dialog = await waitFor(
    () =>
      document
        .querySelector('dialog[open] [data-action=confirm-revoke]')
        ?.closest('dialog'),
    'revoke dialog',
  );
  assert.match(dialog.textContent, /agent/);
  assert.match(dialog.textContent, /unauthorized/);
  assert.match(
    dialog.textContent,
    /Type "agent" to confirm\./,
    'the key name is quoted',
  );
  const confirm = dialog.querySelector('[data-action=confirm-revoke]');
  const input = dialog.querySelector('input[name=confirm]');
  assert.equal(confirm.disabled, true);
  fill(window, input, 'agen');
  assert.equal(confirm.disabled, true);
  fill(window, input, 'agent');
  assert.equal(confirm.disabled, false);
  confirm.click();
  await waitFor(() => !document.querySelector('dialog[open]'), 'dialog closed');
  assert.deepEqual(state.calls[0], ['DELETE', 'k1-aaaaaaaa']);
  await waitFor(
    () => /Revoked/.test(document.querySelector('tbody').textContent),
    'row marked revoked',
  );
  document.querySelector('[data-action=view-key]').click();
  const details = document.querySelector('dialog[open]');
  assert.equal(
    details.querySelector('[data-action=revoke]'),
    null,
    'a revoked key offers no Revoke',
  );
  assert.match(details.textContent, /Revoked on/);
});

test('the details modal shows the masked key, never a token', async () => {
  const { app, document } = setup([
    {
      ...key('k1-aaaaaaaa', 'agent'),
      scope: ['dart.search'],
      token_last4: 'c3d4',
    },
    key('k2-bbbbbbbb', 'legacy'),
  ]);
  await app.start();
  document.querySelector('[data-action=view-key]').click();
  const dialog = document.querySelector('dialog[open]');
  assert.equal(
    document
      .querySelector('tbody tr')
      .firstElementChild.querySelector('[data-action=view-key]') !== null,
    true,
    'the view icon is the first column',
  );
  assert.match(
    dialog.querySelector('[data-masked-key]').textContent,
    /^gori_•+c3d4$/,
  );
  assert.match(dialog.textContent, /dart\.search/);
  assert.ok(dialog.querySelector('[data-action=revoke]'));
  dialog.querySelector('button').click();
  document.querySelectorAll('[data-action=view-key]')[1].click();
  assert.match(
    document.querySelector('dialog[open] [data-masked-key]').textContent,
    /^gori_•+$/,
    'older keys without a stored suffix stay fully masked',
  );
});

test('when two keys share a name, revoking asks for the first 8 characters of the id', async () => {
  const { app, document, window } = setup([
    key('11111111-aaaa', 'agent'),
    key('22222222-bbbb', 'agent'),
  ]);
  await app.start();
  document.querySelectorAll('[data-action=view-key]')[1].click();
  document.querySelector('dialog[open] [data-action=revoke]').click();
  const dialog = await waitFor(
    () =>
      document
        .querySelector('dialog[open] [data-action=confirm-revoke]')
        ?.closest('dialog'),
    'revoke dialog',
  );
  assert.match(dialog.textContent, /22222222/);
  const confirm = dialog.querySelector('[data-action=confirm-revoke]');
  fill(window, dialog.querySelector('input[name=confirm]'), 'agent');
  assert.equal(confirm.disabled, true);
  fill(window, dialog.querySelector('input[name=confirm]'), '22222222');
  assert.equal(confirm.disabled, false);
});

test('a 401 while revoking returns to sign-in', async () => {
  const { app, document, window } = setup([key('k1-aaaaaaaa', 'agent')], {
    'DELETE workspaces/w1/keys/k1-aaaaaaaa': () =>
      json({ error: 'unauthorized' }, 401),
  });
  await app.start();
  document.querySelector('[data-action=view-key]').click();
  document.querySelector('dialog[open] [data-action=revoke]').click();
  const dialog = await waitFor(
    () =>
      document
        .querySelector('dialog[open] [data-action=confirm-revoke]')
        ?.closest('dialog'),
    'revoke dialog',
  );
  fill(window, dialog.querySelector('input[name=confirm]'), 'agent');
  dialog.querySelector('[data-action=confirm-revoke]').click();
  await waitFor(
    () => document.querySelector('input[type=password]'),
    'sign-in',
  );
  assert.equal(window.sessionStorage.getItem('gori-admin-key'), null);
  assert.equal(
    document.querySelector('dialog[open]'),
    null,
    'no dialog is left over the sign-in page',
  );
});

test('a failing keys list shows the code and Retry; an unknown workspace is not_found', async () => {
  const failing = setup([], {
    'GET workspaces/w1/keys': () => json({ error: 'internal_error' }, 500),
  });
  await failing.app.start();
  assert.equal(
    failing.document.querySelector('main code').textContent,
    'internal_error',
  );
  const missing = setup([], {
    'GET workspaces/w1': () =>
      json({ error: 'not_found', message: 'Workspace not found' }, 404),
  });
  await missing.app.start();
  assert.equal(
    missing.document.querySelector('main code').textContent,
    'not_found',
  );
});

// ---- Review fixes ----
async function openToken(setupResult) {
  const { app, document, window } = setupResult;
  await app.start();
  document.querySelector('[data-action=create-key]').click();
  const form = document.querySelector('dialog[open] form');
  fill(window, form.querySelector('input[name=name]'), 'ci');
  submit(window, form);
  return waitFor(
    () => document.querySelector('dialog[open] [data-token]'),
    'token dialog',
  );
}

test('the browser closing the token dialog on its own (a second Esc in Chromium) re-opens it with the token intact', async () => {
  const setupResult = setup([]);
  const tokenNode = await openToken(setupResult);
  const dialog = tokenNode.closest('dialog');
  dialog.close(); // what the user agent does when `cancel` could not be prevented
  assert.ok(dialog.isConnected, 'the dialog is not removed');
  assert.ok(dialog.hasAttribute('open'), 'the dialog is open again');
  assert.equal(tokenNode.textContent, TOKEN);
  assert.equal(dialog.getAttribute('closedby'), 'none');
  dialog.querySelector('[data-action=confirm-token]').click();
  await waitFor(
    () => !setupResult.document.querySelector('dialog'),
    'confirmed close really removes it',
  );
});

test('navigating while the token dialog is open does not lose the token; signing out does', async () => {
  const setupResult = setup([]);
  const tokenNode = await openToken(setupResult);
  const { app, document } = setupResult;
  await app.navigate('#/workspaces');
  assert.ok(
    document.querySelector('dialog[open] [data-token]'),
    'the token dialog survives navigation',
  );
  assert.equal(document.querySelector('[data-token]').textContent, TOKEN);
  document.querySelector('[data-action=signout]').click();
  await waitFor(() => document.querySelector('input#admin-key'), 'sign-in');
  assert.equal(document.querySelector('dialog'), null, 'signing out closes it');
  assert.ok(!document.documentElement.outerHTML.includes(TOKEN));
  assert.ok(tokenNode);
});

test('a failed refresh after a successful revoke is shown on the page with Retry, not lost in the closed dialog', async () => {
  let failList = false;
  const { app, document, window, state } = setup(
    [key('k1-aaaaaaaa', 'agent')],
    {
      'GET workspaces/w1/keys': () =>
        failList ? json({ error: 'internal_error' }, 500) : state.keys,
    },
  );
  await app.start();
  document.querySelector('[data-action=view-key]').click();
  document.querySelector('dialog[open] [data-action=revoke]').click();
  const dialog = await waitFor(
    () =>
      document
        .querySelector('dialog[open] [data-action=confirm-revoke]')
        ?.closest('dialog'),
    'revoke dialog',
  );
  fill(window, dialog.querySelector('input[name=confirm]'), 'agent');
  failList = true;
  dialog.querySelector('[data-action=confirm-revoke]').click();
  await waitFor(
    () =>
      document.querySelector('[data-notice] code')?.textContent ===
      'internal_error',
    'notice on the page',
  );
  assert.equal(document.querySelector('dialog'), null);
  assert.deepEqual(state.calls[0], ['DELETE', 'k1-aaaaaaaa']);
  failList = false;
  document.querySelector('[data-notice] [data-action=retry]').click();
  await waitFor(
    () => /Revoked/.test(document.querySelector('tbody').textContent),
    'list refreshed after Retry',
  );
  assert.equal(document.querySelector('[data-notice] code'), null);
});

const TOOLS = [
  { id: 'dart.list_disclosures', provider: 'dart', title: 'DART disclosures' },
  {
    id: 'kakao_search.search_places',
    provider: 'kakao_search',
    title: 'Kakao place search',
  },
  {
    id: 'gmail.search_messages',
    provider: 'google',
    title: 'Gmail message search',
  },
  { id: 'gmail.get_message', provider: 'google', title: 'Gmail message' },
];
function scopedSetup(initialKeys = [], tools = TOOLS) {
  const bodies = [];
  const world = setup(initialKeys, {
    'GET tools': () => tools,
    'POST workspaces/w1/keys': (url, options) => {
      bodies.push(JSON.parse(options.body));
      return json(
        {
          id: 'new-key-id-0001',
          name: 'ci',
          created_at: '2026-11-26T10:00:00.000Z',
          token: TOKEN,
        },
        201,
      );
    },
  });
  return { ...world, bodies };
}
async function openForm(world) {
  await world.app.start();
  world.document.querySelector('[data-action=create-key]').click();
  return waitFor(
    () =>
      world.document.querySelector(
        'dialog[open] form [data-scope="gmail.*"]',
      ) && world.document.querySelector('dialog[open] form'),
    'create form with tools',
  );
}
const tick = (window, box) => {
  box.checked = true;
  box.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('the create form sends a scope and an expiry', async () => {
  const world = scopedSetup();
  const form = await openForm(world);
  const { window } = world;
  fill(window, form.querySelector('input[name=name]'), 'ci');
  tick(window, form.querySelector('input[name=limit-tools]'));
  tick(window, form.querySelector('[data-scope="gmail.*"]'));
  assert.equal(
    form.querySelector('[data-scope="gmail.get_message"]').disabled,
    true,
    'a whole-group choice disables its tools',
  );
  tick(window, form.querySelector('[data-scope="kakao_search.search_places"]'));
  const expiry = form.querySelector('select[name=expiry]');
  expiry.value = '30';
  const before = Date.now();
  submit(window, form);
  await waitFor(() => world.bodies.length === 1, 'POST');
  const body = world.bodies[0];
  assert.deepEqual(
    [body.name, body.scope],
    ['ci', ['gmail.*', 'kakao_search.search_places']],
  );
  const expires = Date.parse(body.expires_at);
  assert.ok(
    Math.abs(expires - (before + 30 * 86_400_000)) < 60_000,
    body.expires_at,
  );
});

test('"All tools" and "Never" send neither field', async () => {
  const world = scopedSetup();
  const form = await openForm(world);
  fill(world.window, form.querySelector('input[name=name]'), 'ci');
  submit(world.window, form);
  await waitFor(() => world.bodies.length === 1, 'POST');
  assert.deepEqual(world.bodies[0], { name: 'ci' });
});

test('"Only allow chosen tools" with nothing ticked shows a form error and sends nothing', async () => {
  const world = scopedSetup();
  const form = await openForm(world);
  fill(world.window, form.querySelector('input[name=name]'), 'ci');
  tick(world.window, form.querySelector('input[name=limit-tools]'));
  submit(world.window, form);
  await waitFor(
    () => form.querySelector('.form-error').textContent,
    'form error',
  );
  assert.match(
    form.querySelector('.form-error').textContent,
    /at least one tool/i,
  );
  assert.equal(world.bodies.length, 0);
});

test('the list shows tools, expiry, and Expired for a past expires_at', async () => {
  const world = scopedSetup([
    {
      ...key('k1-aaaaaaaa', 'scoped'),
      scope: ['gmail.*'],
      expires_at: '2999-01-01T00:00:00.000Z',
    },
    {
      ...key('k2-bbbbbbbb', 'stale'),
      scope: null,
      expires_at: '2020-01-01T00:00:00.000Z',
    },
    { ...key('k3-cccccccc', 'plain'), scope: null, expires_at: null },
  ]);
  await world.app.start();
  const rows = [...world.document.querySelectorAll('tbody tr')];
  assert.match(rows[0].textContent, /gmail\.\*/);
  assert.match(rows[0].textContent, /Active/);
  assert.match(rows[1].textContent, /Expired/);
  assert.match(rows[2].textContent, /All tools/);
  assert.match(rows[2].textContent, /Never/);
});

test('hostile tool ids from the API render as text', async () => {
  const world = scopedSetup(
    [],
    [
      { id: '<img src=x onerror=1>.*', provider: 'x', title: '<img src=y>' },
      ...TOOLS,
    ],
  );
  await openForm(world);
  assert.equal(world.document.querySelectorAll('dialog img').length, 0);
});
