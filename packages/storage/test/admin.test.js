import test from 'node:test';
import assert from 'node:assert/strict';
import { openSqliteStore } from '../src/sqlite.js';
import { createAdmin } from '../src/admin.js';
import { generateKey, parseKeyRing } from '../src/crypto.js';

async function fixture() {
  const store = openSqliteStore(':memory:', {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  return { store, admin: createAdmin(store, { actor: 'cli:test' }) };
}
const pick = (event, fields) =>
  Object.fromEntries(fields.map((field) => [field, event[field]]));

test('each admin action writes exactly one audit event with the documented fields', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  const key = await admin.createApiKey(ws.id, 'agent');
  const credential = await admin.addProviderCredentials(
    ws.id,
    'kakao_search',
    'Main',
    { restApiKey: 's3cret' },
  );
  await admin.deleteProviderCredentials(ws.id, credential.id);
  await admin.revokeApiKey(ws.id, key.id);
  await admin.rotateCredentials();
  // Events written in the same millisecond have no defined relative order, so look them up by action.
  const listed = await store.listAuditEvents();
  assert.equal(listed.length, 6);
  const order = [
    'workspace.create',
    'api_key.create',
    'credential.set',
    'credential.delete',
    'api_key.revoke',
    'credential.rotate',
  ];
  const events = order.map((action) => listed.find((e) => e.action === action));
  assert.ok(events.every(Boolean));
  assert.deepEqual(pick(events[0], ['workspace_id', 'target_id', 'details']), {
    workspace_id: ws.id,
    target_id: ws.id,
    details: { name: 'Acme' },
  });
  assert.deepEqual(pick(events[1], ['target_id', 'details']), {
    target_id: key.id,
    details: { name: 'agent', scope: null, expires_at: null },
  });
  assert.deepEqual(pick(events[2], ['workspace_id', 'target_id', 'details']), {
    workspace_id: ws.id,
    target_id: credential.id,
    details: { provider: 'kakao_search', label: 'Main', key_id: 'k1' },
  });
  assert.deepEqual(pick(events[3], ['target_id', 'details']), {
    target_id: credential.id,
    details: { provider: 'kakao_search', label: 'Main' },
  });
  assert.deepEqual(pick(events[4], ['target_id', 'details']), {
    target_id: key.id,
    details: null,
  });
  assert.deepEqual(pick(events[5], ['workspace_id', 'target_id', 'details']), {
    workspace_id: null,
    target_id: null,
    details: { rotated: 0, failed: 0 },
  });
  assert.ok(events.every((e) => e.actor === 'cli:test'));
  await store.close();
});

test('admin methods return what the store methods return', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  assert.equal((await store.getWorkspace(ws.id)).name, 'Acme');
  const key = await admin.createApiKey(ws.id, 'agent');
  assert.match(key.token, /^gori_[a-f0-9]{64}$/);
  const credential = await admin.addProviderCredentials(
    ws.id,
    'kakao_search',
    'Main',
    { restApiKey: 'x' },
  );
  assert.equal(credential.provider, 'kakao_search');
  assert.equal(
    (
      await admin.updateProviderCredentials(ws.id, credential.id, {
        label: 'Spare',
      })
    ).label,
    'Spare',
  );
  assert.equal(
    await admin.updateProviderCredentials(ws.id, 'missing', { label: 'X' }),
    null,
  );
  assert.equal(await admin.deleteProviderCredentials(ws.id, 'missing'), null);
  const events = (await store.listAuditEvents()).filter(
    (event) => event.target_id === credential.id,
  );
  assert.ok(
    events.some(
      (event) =>
        event.details.from === 'Main' &&
        event.details.to === 'Spare' &&
        !('key_id' in event.details),
    ),
    'a rename records no key id',
  );
  assert.equal(events.length, 2, 'a missing connection writes no event');
  await store.close();
});

test('failed actions write no event', async () => {
  const { store, admin } = await fixture();
  await assert.rejects(() => admin.createApiKey('missing', 'x'));
  await assert.rejects(() => admin.createWorkspace(' '));
  assert.equal((await store.listAuditEvents()).length, 0);
  await store.close();
});

test('no secret or token reaches the audit log', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  const key = await admin.createApiKey(ws.id, 'agent');
  const credential = await admin.addProviderCredentials(
    ws.id,
    'kakao_search',
    'Main',
    { restApiKey: 's3cret' },
  );
  await admin.updateProviderCredentials(ws.id, credential.id, {
    secrets: { restApiKey: 's3cret2' },
  });
  const log = JSON.stringify(await store.listAuditEvents());
  assert.ok(!log.includes('s3cret') && !log.includes(key.token));
  await store.close();
});

test('createAdmin requires an actor', async () => {
  const store = openSqliteStore(':memory:');
  assert.throws(() => createAdmin(store, {}), TypeError);
  assert.throws(() => createAdmin(store, { actor: '' }), TypeError);
  await store.close();
});

test('a key saved but not audited stays reachable on the error, without being enumerable', async () => {
  const { store } = await fixture();
  const ws = await store.createWorkspace('W');
  const failing = createAdmin(
    {
      ...store,
      recordAuditEvent: async () => {
        throw new Error('audit down');
      },
    },
    { actor: 'cli:test' },
  );
  await assert.rejects(
    () => failing.createApiKey(ws.id, 'agent'),
    (error) => {
      assert.match(error.result.token, /^gori_[a-f0-9]{64}$/);
      assert.ok(
        !JSON.stringify(error).includes('gori_'),
        'token is not enumerable, so logging the error does not print it',
      );
      return true;
    },
  );
  assert.equal((await store.listApiKeys(ws.id)).length, 1);
  await store.close();
});

test('setMonthlyCallLimit writes one quota.set audit event with the old and new limit', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  assert.deepEqual(await admin.setMonthlyCallLimit(ws.id, 50), {
    previous: null,
    limit: 50,
  });
  await admin.setMonthlyCallLimit(ws.id, null);
  const events = (await store.listAuditEvents()).filter(
    (e) => e.action === 'quota.set',
  );
  assert.equal(events.length, 2);
  assert.deepEqual(
    events
      .map((e) => pick(e, ['workspace_id', 'target_id', 'details']))
      .sort((a, b) =>
        JSON.stringify(a.details).localeCompare(JSON.stringify(b.details)),
      ),
    [
      {
        workspace_id: ws.id,
        target_id: ws.id,
        details: { from: 50, to: null },
      },
      {
        workspace_id: ws.id,
        target_id: ws.id,
        details: { from: null, to: 50 },
      },
    ],
  );
  await assert.rejects(() => admin.setMonthlyCallLimit(ws.id, -1), TypeError);
  assert.equal(
    (await store.listAuditEvents()).filter((e) => e.action === 'quota.set')
      .length,
    2,
    'a rejected value records nothing',
  );
});

test('OAuth admin actions audit their documented details and never a secret', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  await admin.setOAuthProvider('google', {
    clientId: 'cid',
    clientSecret: 'top-secret-value',
    scopes: ['openid', 'email'],
    enabled: true,
  });
  await admin.setOAuthProvider('google', {
    clientId: 'cid',
    scopes: ['openid'],
    enabled: false,
  });
  const c = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'a@example.com',
    scopes: [],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  });
  await admin.renameConnection(ws.id, c.id, 'office');
  assert.equal(
    await admin.narrowConnectionScopes({
      workspaceId: ws.id,
      connectionId: c.id,
      scopes: ['openid'],
    }),
    true,
  );
  assert.equal(
    await admin.narrowConnectionScopes({
      workspaceId: ws.id,
      connectionId: 'missing',
      scopes: ['openid'],
    }),
    false,
  );
  await admin.deleteConnection(ws.id, c.id);
  await admin.deleteOAuthProvider('google');
  const events = await store.listAuditEvents();
  const byAction = (action) => events.filter((e) => e.action === action);
  assert.deepEqual(
    byAction('oauth_provider.set')
      .map((e) => e.details)
      .sort((a, b) => String(a.enabled).localeCompare(String(b.enabled))),
    [
      { enabled: false, scopes: ['openid'], secret_changed: false },
      { enabled: true, scopes: ['openid', 'email'], secret_changed: true },
    ],
  );
  assert.equal(byAction('oauth_provider.set')[0].target_id, 'google');
  assert.deepEqual(byAction('connection.rename')[0].details, {
    from: 'work',
    to: 'office',
  });
  assert.deepEqual(
    byAction('connection.scopes.set').map((e) => [e.target_id, e.details]),
    [[c.id, { scopes: ['openid'] }]],
    'a connection that was not changed records nothing',
  );
  assert.deepEqual(byAction('connection.delete')[0].details, {
    provider: 'google',
    integration: 'gmail',
    label: 'office',
  });
  assert.equal(byAction('connection.rename')[0].workspace_id, ws.id);
  assert.equal(byAction('oauth_provider.delete').length, 1);
  assert.ok(!JSON.stringify(events).includes('top-secret-value'));
});

test('the api_key.create audit event records scope and expiry, never the token', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  const key = await admin.createApiKey(ws.id, 'agent', { scope: ['gmail.*'] });
  const event = (await store.listAuditEvents()).find(
    (e) => e.action === 'api_key.create',
  );
  assert.deepEqual(event.details, {
    name: 'agent',
    scope: ['gmail.*'],
    expires_at: null,
  });
  assert.ok(!JSON.stringify(await store.listAuditEvents()).includes(key.token));
});

test('integration actions write audit events without secrets', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  await admin.setPlatformCredentials('kakao_search', {
    restApiKey: 'PLATFORM-SECRET',
  });
  assert.equal(await admin.deletePlatformCredentials('kakao_search'), true);
  assert.equal(await admin.deletePlatformCredentials('kakao_search'), false);
  await admin.setWorkspaceKeySource(ws.id, 'kakao_search', 'own');
  const events = (await store.listAuditEvents()).filter(
    (e) => e.action !== 'workspace.create',
  );
  const by = (action) => events.filter((e) => e.action === action);
  assert.equal(events.length, 3, 'deleting a missing key writes nothing');
  assert.deepEqual(
    pick(by('integration.key.set')[0], [
      'workspace_id',
      'target_id',
      'details',
    ]),
    {
      workspace_id: null,
      target_id: 'kakao_search',
      details: { key_id: 'k1' },
    },
  );
  assert.deepEqual(
    pick(by('integration.key.delete')[0], [
      'workspace_id',
      'target_id',
      'details',
    ]),
    { workspace_id: null, target_id: 'kakao_search', details: null },
  );
  assert.deepEqual(
    pick(by('workspace.integration.set')[0], [
      'workspace_id',
      'target_id',
      'details',
    ]),
    {
      workspace_id: ws.id,
      target_id: 'kakao_search',
      details: { from: null, to: 'own' },
    },
  );
  assert.ok(!JSON.stringify(events).includes('PLATFORM-SECRET'));
  await store.close();
});

test('workspace OAuth app actions audit client id, scopes and reconnect count, never the secret', async () => {
  const { store, admin } = await fixture();
  const ws = await admin.createWorkspace('Acme');
  await admin.setWorkspaceOAuthApp(ws.id, 'google', {
    clientId: 'c1',
    clientSecret: 'APP-SECRET',
    scopes: ['openid'],
  });
  const conn = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'a',
    accountRef: 'a@x',
    scopes: ['openid'],
    tokens: { accessToken: 'a', refreshToken: 'r' },
    oauthApp: 'workspace',
    oauthClientId: 'c1',
  });
  assert.deepEqual(
    await admin.setWorkspaceOAuthApp(ws.id, 'google', {
      clientId: 'c2',
      scopes: ['openid'],
    }),
    { previous: { client_id: 'c1' }, reconnect: 1, expired: [conn.id] },
  );
  assert.deepEqual(await admin.deleteWorkspaceOAuthApp(ws.id, 'google'), {
    reconnect: 0,
    expired: [],
  });
  assert.equal(await admin.deleteWorkspaceOAuthApp(ws.id, 'google'), null);
  const events = (await store.listAuditEvents()).filter((e) =>
    e.action.startsWith('workspace.oauth_app'),
  );
  // Same-millisecond events have no stable order: compare as a set.
  const sorted = (list) => list.map((e) => JSON.stringify(e)).sort();
  assert.deepEqual(
    sorted(
      events.map((e) =>
        pick(e, ['action', 'workspace_id', 'target_id', 'details']),
      ),
    ),
    sorted([
      {
        action: 'workspace.oauth_app.set',
        workspace_id: ws.id,
        target_id: 'google',
        details: {
          client_id: 'c1',
          scopes: ['openid'],
          secret_changed: true,
          reconnect: 0,
        },
      },
      {
        action: 'workspace.oauth_app.set',
        workspace_id: ws.id,
        target_id: 'google',
        details: {
          client_id: 'c2',
          scopes: ['openid'],
          secret_changed: false,
          reconnect: 1,
        },
      },
      {
        action: 'workspace.oauth_app.delete',
        workspace_id: ws.id,
        target_id: 'google',
        details: { reconnect: 0 },
      },
    ]),
  );
  assert.ok(!JSON.stringify(events).includes('APP-SECRET'));
  await store.close();
});
