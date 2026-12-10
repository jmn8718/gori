import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { ADMIN_KEY, boot, fill, submit, waitFor } from './helpers.js';
import en from '../public/js/locales/en.js';
import ko from '../public/js/locales/ko.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const quota = (over) => ({
  limit: 100,
  source: 'workspace',
  period: '2026-11',
  used: 40,
  remaining: 60,
  resets_at: '2026-12-01T00:00:00.000Z',
  ...over,
});

function setup(initial, { failPut, workspace = {} } = {}) {
  const state = { quota: initial, puts: [] };
  const routes = {
    'GET workspaces/w1': () => ({
      id: 'w1',
      name: 'Acme',
      created_at: '2026-11-20T10:00:00.000Z',
      ...workspace,
      quota: state.quota,
    }),
    'GET workspaces/w1/keys': () => [],
    'GET workspaces': () => ({ items: [], next_cursor: null }),
    'PUT workspaces/w1/quota': (url, options) => {
      const body = JSON.parse(options.body);
      state.puts.push(body);
      if (failPut)
        return new Response(
          JSON.stringify({ error: 'invalid_input', message: 'nope' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      const limit = body.monthly_call_limit;
      state.quota =
        limit === null
          ? quota({
              limit: 10,
              source: 'env',
              remaining: 10 - state.quota.used,
            })
          : quota({ limit, remaining: Math.max(0, limit - state.quota.used) });
      return state.quota;
    },
  };
  return {
    state,
    ...boot({ routes, session: signedIn, hash: '#/workspaces/w1' }),
  };
}
const block = (document) => document.querySelector('[data-section=quota]');

test("the workspace page shows this month's usage, what is left, the reset date and where the limit comes from", async () => {
  const { app, document } = setup(quota());
  await app.start();
  const text = block(document).textContent;
  for (const expected of ['40', '100', '60', 'Workspace limit', '2026'])
    assert.ok(text.includes(expected), expected);
  const fromEnv = setup(quota({ source: 'env' }));
  await fromEnv.app.start();
  assert.match(block(fromEnv.document).textContent, /Server default/);
});
test('with no limit the block says so and still shows usage', async () => {
  const { app, document } = setup(
    quota({ limit: null, source: null, remaining: null, used: 3 }),
  );
  await app.start();
  assert.match(block(document).textContent, /No limit/);
  assert.match(block(document).textContent, /3/);
});
test('Set limit sends the integer, refreshes the block and closes the dialog', async () => {
  const { app, document, window, state } = setup(quota());
  await app.start();
  block(document).querySelector('[data-action=set-quota]').click();
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  fill(window, form.querySelector('#quota-limit'), '250');
  submit(window, form);
  await waitFor(() => state.puts.length === 1, 'put');
  assert.deepEqual(state.puts, [{ monthly_call_limit: 250 }]);
  await waitFor(
    () => block(document).textContent.includes('250'),
    'refreshed block',
  );
  await waitFor(() => !document.querySelector('dialog[open]'), 'closed dialog');
});
test('a value that is not a non-negative integer is rejected in the form without a request', async () => {
  const { app, document, window, state } = setup(quota());
  await app.start();
  block(document).querySelector('[data-action=set-quota]').click();
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  for (const bad of ['', '1.5', '-3', 'abc', '2147483648']) {
    fill(window, form.querySelector('#quota-limit'), bad);
    submit(window, form);
    await waitFor(
      () => form.querySelector('.form-error').textContent.length > 0,
      `error for ${JSON.stringify(bad)}`,
    );
  }
  assert.deepEqual(state.puts, []);
});
test('Use default sends null', async () => {
  const { app, document, state } = setup(quota());
  await app.start();
  block(document).querySelector('[data-action=set-quota]').click();
  (
    await waitFor(
      () => document.querySelector('dialog [data-action=use-default]'),
      'button',
    )
  ).click();
  await waitFor(() => state.puts.length === 1, 'put');
  assert.deepEqual(state.puts, [{ monthly_call_limit: null }]);
  await waitFor(
    () => /Server default/.test(block(document).textContent),
    'refreshed block',
  );
});
test('an API error is shown in the dialog with its code and the dialog stays open', async () => {
  const { app, document, window } = setup(quota(), { failPut: true });
  await app.start();
  block(document).querySelector('[data-action=set-quota]').click();
  const form = await waitFor(
    () => document.querySelector('dialog form'),
    'dialog',
  );
  fill(window, form.querySelector('#quota-limit'), '5');
  submit(window, form);
  await waitFor(
    () =>
      form.querySelector('.form-error').textContent.includes('invalid_input'),
    'error',
  );
  assert.ok(document.querySelector('dialog[open]'));
});
test('the English and Korean catalogs have the same keys and quota view has no innerHTML', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  assert.ok(Object.keys(en).some((key) => key.startsWith('quota.')));
  const source = readFileSync(
    new URL('../public/js/views/workspace-quota.js', import.meta.url),
    'utf8',
  );
  assert.ok(
    !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source),
  );
  assert.ok(
    readdirSync(new URL('../public/js/views/', import.meta.url)).includes(
      'workspace-quota.js',
    ),
  );
});

function rateSetup(rateLimits) {
  return boot({
    routes: {
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        created_at: '2026-11-20T10:00:00.000Z',
        quota: quota(),
        ...(rateLimits ? { rate_limits: rateLimits } : {}),
      }),
      'GET workspaces/w1/keys': () => [],
      'GET workspaces': () => ({ items: [], next_cursor: null }),
    },
    session: signedIn,
    hash: '#/workspaces/w1',
  });
}

test('the workspace page shows calls per minute with Off for a disabled provider', async () => {
  const { app, document } = rateSetup({
    google: { limit: 60, used: 0 },
    kakao_search: { limit: 60, used: 41 },
    dart: { limit: 0, used: 0 },
  });
  await app.start();
  const section = document.querySelector('[data-section=rate]');
  assert.ok(section);
  assert.match(section.querySelector('h2').textContent, /Calls per minute/);
  const rows = [...section.querySelectorAll('tbody tr')].map(
    (row) => row.textContent,
  );
  assert.equal(rows.length, 3);
  assert.ok(
    rows.some((row) => /Kakao/.test(row) && /41 of 60 this minute/.test(row)),
    rows.join(' | '),
  );
  assert.ok(rows.some((row) => /OpenDART/.test(row) && /Off/.test(row)));
});

test('no rate_limits field renders no section', async () => {
  const { app, document } = rateSetup(undefined);
  await app.start();
  assert.equal(document.querySelector('[data-section=rate]'), null);
});
