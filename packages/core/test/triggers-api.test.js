import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createHandler } from '../src/handler.js';
import { MEMBER_ACTIONS } from '../src/admin/authorize.js';

const ORIGIN = 'https://gori.test';
const ADMIN_KEY = 'a'.repeat(32);

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-core-trig-api-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'), {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ws = await store.createWorkspace('Acme');
  const key = await store.createApiKey(ws.id, 'agent');
  const handle = createHandler(
    { GORI_ADMIN_KEY: ADMIN_KEY, GORI_PUBLIC_URL: ORIGIN },
    {
      store,
      fetcher: async () => {
        throw new Error('no provider calls in these tests');
      },
      log: () => {},
      createAudit: (actor) => createAdmin(store, { actor }),
    },
  );
  const send = async (method, path, { body, token = key.token, user } = {}) => {
    const response = await handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(user === undefined ? {} : { 'gori-user-id': user }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  const api = (method, path, options) =>
    send(method, `/v1/triggers${path}`, options);
  const admin = (method, path, body) =>
    send(method, `/v1/admin/workspaces/${ws.id}/triggers${path}`, {
      body,
      token: ADMIN_KEY,
    });
  return { store, ws, key, api, admin, send };
}
const WATCH = {
  trigger_id: 'dart.new_disclosures',
  config: { corp_codes: ['00126380'] },
};

test("an app creates, lists, reads, disables, enables and deletes an end user's trigger on the workspace's own key", async (t) => {
  const { store, ws, api } = await setup(t);
  const saved = await store.addProviderCredentials(ws.id, 'dart', 'Main', {
    apiKey: 'k',
  });
  const listed = await api('GET', '', { user: 'u1' });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.instances, []);
  assert.ok(
    listed.body.triggers.some(
      (trigger) =>
        trigger.id === 'dart.new_disclosures' &&
        trigger.integration === 'dart' &&
        trigger.config.required.includes('corp_codes'),
    ),
  );

  const made = await api('POST', '', { user: 'u1', body: WATCH });
  assert.equal(made.status, 201);
  assert.equal(made.body.trigger_id, 'dart.new_disclosures');
  assert.equal(made.body.user_id, 'u1');
  assert.equal(made.body.credential_id, saved.id);
  assert.equal(made.body.interval_minutes, 15);
  assert.equal(made.body.status, 'enabled');
  assert.equal('cursor' in made.body, false);
  const id = made.body.id;

  // Another end user sees neither the instance in the list nor the instance itself.
  assert.deepEqual((await api('GET', '', { user: 'u2' })).body.instances, []);
  assert.equal((await api('GET', `/${id}`, { user: 'u2' })).status, 404);
  assert.equal(
    (await api('PATCH', `/${id}`, { user: 'u2', body: { enabled: false } }))
      .status,
    404,
  );
  assert.equal((await api('GET', `/${id}`, { user: 'u1' })).body.id, id);

  const off = await api('PATCH', `/${id}`, {
    user: 'u1',
    body: { enabled: false },
  });
  assert.equal(off.body.status, 'disabled');
  assert.equal(off.body.status_reason, 'disabled_by_user');
  const on = await api('PATCH', `/${id}`, {
    user: 'u1',
    body: { enabled: true },
  });
  assert.equal(on.body.status, 'enabled');
  assert.equal(
    (await api('PATCH', `/${id}`, { user: 'u1', body: { enabled: 'yes' } }))
      .status,
    400,
  );
  assert.deepEqual((await api('DELETE', `/${id}`, { user: 'u1' })).body, {
    id,
  });
  assert.equal((await api('GET', `/${id}`, { user: 'u1' })).status, 404);

  const actions = (await store.listAuditEvents({ workspaceId: ws.id }))
    .map((event) => event.action)
    .filter((action) => action.startsWith('trigger.'))
    .sort();
  assert.deepEqual(actions, [
    'trigger.create',
    'trigger.delete',
    'trigger.disable',
    'trigger.enable',
  ]);
});

test('creating a trigger refuses bad input, a missing or ambiguous key, and an integration the key may not use', async (t) => {
  const { store, ws, api } = await setup(t);
  const post = (body, options = {}) =>
    api('POST', '', { user: 'u1', body, ...options });
  assert.deepEqual(await post(WATCH), {
    status: 503,
    body: { error: 'provider_not_configured' },
  });
  await store.addProviderCredentials(ws.id, 'dart', 'Main', { apiKey: 'k1' });
  for (const body of [
    { ...WATCH, config: { corp_codes: ['bad'] } },
    { ...WATCH, interval_minutes: 4 },
    { ...WATCH, interval_minutes: 1441 },
    { ...WATCH, interval_minutes: 15.5 },
    { ...WATCH, connection: '' },
    { ...WATCH, extra: true },
    [],
  ])
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  assert.deepEqual(await post({ ...WATCH, trigger_id: 'dart.nope' }), {
    status: 404,
    body: { error: 'trigger_not_found' },
  });
  assert.deepEqual(await post({ ...WATCH, connection: 'Other' }), {
    status: 404,
    body: { error: 'connection_not_found' },
  });
  await store.addProviderCredentials(ws.id, 'dart', 'Second', { apiKey: 'k2' });
  assert.deepEqual(await post(WATCH), {
    status: 409,
    body: { error: 'connection_required', connections: ['Main', 'Second'] },
  });
  assert.equal(
    (await post({ ...WATCH, connection: 'Second', interval_minutes: 5 }))
      .status,
    201,
  );
  const scoped = await store.createApiKey(ws.id, 'search only', {
    scope: ['kakao_search.search_places'],
  });
  assert.deepEqual(
    await post({ ...WATCH, connection: 'Main' }, { token: scoped.token }),
    { status: 403, body: { error: 'integration_not_enabled' } },
  );
  assert.deepEqual(
    (await api('GET', '', { user: 'u1', token: scoped.token })).body.triggers,
    [],
  );
  assert.equal((await api('GET', '', { user: 'bad user' })).status, 400);
});

test("admins and members list every end user's triggers and enable or disable them", async (t) => {
  const { store, ws, api, admin } = await setup(t);
  await store.addProviderCredentials(ws.id, 'dart', 'Main', { apiKey: 'k' });
  const a = (await api('POST', '', { user: 'u1', body: WATCH })).body;
  const b = (await api('POST', '', { user: 'u2', body: WATCH })).body;
  const listed = await admin('GET', '');
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.body.instances.map((instance) => instance.id).sort(),
    [a.id, b.id].sort(),
  );
  assert.ok(
    listed.body.triggers.some((trigger) => trigger.id === WATCH.trigger_id),
  );
  const off = await admin('PATCH', `/${a.id}`, { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.status_reason, 'disabled_by_user');
  assert.equal((await admin('PATCH', `/${a.id}`, { enabled: 1 })).status, 400);
  assert.equal(
    (await admin('PATCH', '/missing', { enabled: true })).status,
    404,
  );
  const disables = (await store.listAuditEvents({ workspaceId: ws.id })).filter(
    (event) => event.action === 'trigger.disable',
  );
  assert.equal(disables.length, 1);
  assert.equal(disables[0].actor, 'admin-key');
  assert.ok(MEMBER_ACTIONS.includes('trigger.read'));
  assert.ok(MEMBER_ACTIONS.includes('trigger.set'));
});
