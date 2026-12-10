import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, json, waitFor } from './helpers.js';

const instance = (extra = {}) => ({
  id: 't1',
  trigger_id: 'dart.new_disclosures',
  user_id: 'user-42',
  credential_id: 'c1',
  config: { corp_codes: ['00126380', '00164779'] },
  interval_minutes: 15,
  status: 'enabled',
  status_reason: null,
  last_error_code: null,
  last_polled_at: '2026-12-10T03:00:00.000Z',
  next_poll_at: '2026-12-10T03:15:00.000Z',
  created_at: '2026-12-10T02:00:00.000Z',
  updated_at: '2026-12-10T03:00:00.000Z',
  ...extra,
});

function setup({ instances = [instance()], mode, fail = false } = {}) {
  const state = { instances, calls: [] };
  const routes = {
    ...(mode === 'member'
      ? {
          'GET me': () => ({
            user: { id: 'u1', email: 'ana@example.com' },
            workspaces: [{ id: 'w1', name: 'Acme' }],
          }),
        }
      : {}),
    'GET workspaces/w1': () => ({ id: 'w1', name: 'Acme' }),
    'GET workspaces/w1/triggers': () => ({
      triggers: [],
      instances: state.instances,
    }),
    'PATCH workspaces/w1/triggers/t1': (url, options) => {
      const body = JSON.parse(options.body);
      state.calls.push(body);
      if (fail) return json({ error: 'trigger_instance_not_found' }, 404);
      state.instances = [
        instance({
          status: body.enabled ? 'enabled' : 'disabled',
          status_reason: body.enabled ? null : 'disabled_by_user',
        }),
      ];
      return state.instances[0];
    },
  };
  return {
    state,
    ...boot({
      mode,
      routes,
      session: mode ? {} : { 'gori-admin-key': ADMIN_KEY },
      hash: '#/workspaces/w1?tab=triggers',
    }),
  };
}

for (const mode of [undefined, 'member']) {
  test(`${mode ?? 'operator'}: the Triggers tab lists each instance and turns it off and on`, async () => {
    const { app, document, state } = setup({ mode });
    await app.start();
    const row = await waitFor(
      () => document.querySelector('[data-section=triggers] [data-trigger=t1]'),
      'trigger row',
    );
    assert.match(row.textContent, /dart\.new_disclosures/);
    assert.match(row.textContent, /user-42/);
    assert.match(row.textContent, /00126380, 00164779/);
    assert.match(row.textContent, /15/);
    row.querySelector('[data-action=disable]').click();
    const off = await waitFor(
      () =>
        document.querySelector(
          '[data-section=triggers] [data-trigger=t1] [data-action=enable]',
        ),
      'enable button',
    );
    assert.deepEqual(state.calls, [{ enabled: false }]);
    assert.match(
      document.querySelector('[data-trigger=t1]').textContent,
      /disabled_by_user/,
    );
    off.click();
    await waitFor(
      () =>
        document.querySelector(
          '[data-section=triggers] [data-trigger=t1] [data-action=disable]',
        ),
      'disable button',
    );
    assert.deepEqual(state.calls, [{ enabled: false }, { enabled: true }]);
  });
}

test('with no instances the tab says apps create them over the API', async () => {
  const { app, document } = setup({ instances: [] });
  await app.start();
  const empty = await waitFor(
    () => document.querySelector('[data-section=triggers] [data-empty]'),
    'empty state',
  );
  assert.match(empty.textContent, /POST \/v1\/triggers/);
});

test('a failed switch shows the error code and keeps the button usable', async () => {
  const { app, document } = setup({ fail: true });
  await app.start();
  const button = await waitFor(
    () => document.querySelector('[data-trigger=t1] [data-action=disable]'),
    'disable button',
  );
  button.click();
  const error = await waitFor(
    () =>
      document.querySelector('[data-trigger=t1] .form-error')?.textContent
        ? document.querySelector('[data-trigger=t1] .form-error')
        : null,
    'error line',
  );
  assert.match(error.textContent, /trigger_instance_not_found/);
  assert.equal(button.disabled, false);
});
