import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';

const SECRET = `whsec_${'A'.repeat(43)}=`;
const workspace = {
  id: 'w1',
  name: 'Acme',
  created_at: '2026-11-20T10:00:00.000Z',
};
const subscription = (extra = {}) => ({
  url: 'https://hooks.example.com/in',
  events: ['approval.denied'],
  enabled: true,
  created_at: '2026-12-09T10:00:00.000Z',
  updated_at: '2026-12-09T10:00:00.000Z',
  ...extra,
});

function setup({ hook = null, deliveries = [], mode, language } = {}) {
  const state = { hook, deliveries, calls: [] };
  const routes = {
    ...(mode === 'member'
      ? {
          'GET me': () => ({
            user: { id: 'u1', email: 'ana@example.com' },
            workspaces: [{ id: 'w1', name: 'Acme' }],
          }),
        }
      : {}),
    'GET workspaces/w1': () => workspace,
    'GET workspaces/w1/keys': () => [],
    'GET workspaces/w1/webhook': () =>
      state.hook ? state.hook : json({ error: 'webhook_not_found' }, 404),
    'GET workspaces/w1/webhook/deliveries': () => state.deliveries,
    'PUT workspaces/w1/webhook': (url, options) => {
      const body = JSON.parse(options.body);
      state.calls.push(['PUT', body]);
      if (body.url.startsWith('http:'))
        return json(
          { error: 'invalid_input', message: 'url must be an https URL' },
          400,
        );
      const created = !state.hook;
      state.hook = subscription(body);
      return created ? { ...state.hook, secret: SECRET } : state.hook;
    },
    'POST workspaces/w1/webhook/rotate-secret': () => {
      state.calls.push(['ROTATE']);
      return { secret: SECRET };
    },
    'POST workspaces/w1/webhook/test': () => {
      state.calls.push(['TEST']);
      state.deliveries = [
        {
          id: 'msg_1',
          event_type: 'webhook.test',
          status: 'delivered',
          attempts: 1,
          last_status: 204,
          last_error: null,
          created_at: '2026-12-09T10:00:00.000Z',
        },
      ];
      return {
        delivery_id: 'msg_1',
        status: 'delivered',
        last_status: 204,
        last_error: null,
      };
    },
    'DELETE workspaces/w1/webhook': () => {
      state.calls.push(['DELETE']);
      state.hook = null;
      return new Response(null, { status: 204 });
    },
  };
  return {
    state,
    ...boot({
      mode,
      language,
      routes,
      session: mode ? {} : { 'gori-admin-key': ADMIN_KEY },
      hash: '#/workspaces/w1?tab=webhook',
    }),
  };
}

test('without a webhook the card offers the form; saving shows the secret once and it vanishes on confirm', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const card = await waitFor(
    () => document.querySelector('[data-section=webhook]'),
    'webhook card',
  );
  assert.match(card.textContent, /No webhook yet/);
  assert.equal(card.querySelector('[data-action=test-webhook]'), null);
  assert.equal(card.querySelectorAll('input[data-event]:checked').length, 9);
  for (const box of card.querySelectorAll('input[data-event]'))
    box.checked = box.getAttribute('data-event') === 'connection.expired';
  fill(
    window,
    card.querySelector('input[name=url]'),
    'https://hooks.example.com/in',
  );
  submit(window, card.querySelector('form'));
  const secret = await waitFor(
    () => document.querySelector('dialog[open] [data-secret]'),
    'secret dialog',
  );
  assert.deepEqual(state.calls[0], [
    'PUT',
    {
      url: 'https://hooks.example.com/in',
      events: ['connection.expired'],
      enabled: true,
    },
  ]);
  assert.equal(secret.textContent, SECRET);
  secret
    .closest('dialog')
    .querySelector('[data-action=confirm-secret]')
    .click();
  await waitFor(() => !document.querySelector('dialog'), 'dialog removed');
  assert.ok(!document.documentElement.outerHTML.includes(SECRET));
  await waitFor(
    () => document.querySelector('[data-action=test-webhook]'),
    'actions after save',
  );
});

test('a refused save shows the error code, and no events chosen is caught before sending', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  const card = await waitFor(
    () => document.querySelector('[data-section=webhook]'),
    'webhook card',
  );
  fill(
    window,
    card.querySelector('input[name=url]'),
    'http://hooks.example.com/',
  );
  submit(window, card.querySelector('form'));
  await waitFor(
    () => /invalid_input/.test(card.querySelector('.form-error').textContent),
    'error shown',
  );
  for (const box of card.querySelectorAll('input[data-event]'))
    box.checked = false;
  submit(window, card.querySelector('form'));
  assert.match(
    card.querySelector('.form-error').textContent,
    /at least one event/,
  );
  assert.equal(state.calls.length, 1);
});

test('an existing webhook: update keeps the secret hidden, test shows the result, rotate and remove confirm first', async () => {
  const { app, document, window, state } = setup({
    hook: subscription(),
    deliveries: [
      {
        id: 'msg_0',
        event_type: 'approval.denied',
        status: 'failed',
        attempts: 8,
        last_status: 500,
        last_error: 'http_500',
        created_at: '2026-12-09T09:00:00.000Z',
      },
    ],
  });
  await app.start();
  const card = await waitFor(
    () =>
      document
        .querySelector('[data-section=webhook] [data-deliveries]')
        ?.closest('[data-section=webhook]'),
    'webhook card',
  );
  assert.equal(
    card.querySelector('input[name=url]').value,
    'https://hooks.example.com/in',
  );
  assert.deepEqual(
    [...card.querySelectorAll('input[data-event]:checked')].map((box) =>
      box.getAttribute('data-event'),
    ),
    ['approval.denied'],
  );
  assert.match(
    card.querySelector('[data-deliveries]').textContent,
    /approval\.denied.*http_500.*Failed/s,
  );

  const before = card.querySelector('input[name=enabled]');
  before.checked = false;
  submit(window, card.querySelector('form'));
  await waitFor(
    () =>
      state.calls.length === 1 &&
      document.querySelector('[data-section=webhook] input[name=enabled]') !==
        before,
    'saved and repainted',
  );
  assert.equal(state.calls[0][1].enabled, false);
  assert.equal(
    document.querySelector('dialog'),
    null,
    'an update shows no secret',
  );

  const fresh = await waitFor(
    () => document.querySelector('[data-action=test-webhook]'),
    'test button',
  );
  fresh.click();
  await waitFor(
    () =>
      /delivered \(HTTP 204\)/.test(
        document.querySelector('[data-test-result]').textContent,
      ),
    'test result',
  );
  await waitFor(
    () =>
      /webhook\.test/.test(
        document.querySelector('[data-deliveries]').textContent,
      ),
    'deliveries refreshed',
  );

  document.querySelector('[data-action=rotate-webhook]').click();
  assert.equal(
    state.calls.some(([kind]) => kind === 'ROTATE'),
    false,
    'nothing until confirmed',
  );
  document.querySelector('dialog[open] [data-action=confirm]').click();
  const secret = await waitFor(
    () => document.querySelector('dialog[open] [data-secret]'),
    'new secret',
  );
  assert.equal(secret.textContent, SECRET);
  secret
    .closest('dialog')
    .querySelector('[data-action=confirm-secret]')
    .click();
  await waitFor(() => !document.querySelector('dialog[open]'), 'closed');

  document.querySelector('[data-action=remove-webhook]').click();
  document.querySelector('dialog[open] [data-action=confirm]').click();
  await waitFor(
    () =>
      /No webhook yet/.test(
        document.querySelector('[data-section=webhook]').textContent,
      ),
    'removed',
  );
  assert.ok(state.calls.some(([kind]) => kind === 'DELETE'));
});

test('the member app shows the card in Korean', async () => {
  const { app, document } = setup({
    mode: 'member',
    language: 'ko-KR',
    hook: subscription(),
  });
  await app.start();
  const card = await waitFor(
    () =>
      document
        .querySelector('[data-section=webhook] [data-action=test-webhook]')
        ?.closest('[data-section=webhook]'),
    'webhook card',
  );
  assert.match(card.textContent, /웹훅/);
  assert.match(card.textContent, /비밀값 교체/);
});
