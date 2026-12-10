import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminService } from '../src/admin/service.js';
import { ADMIN_ACTIONS } from '../src/admin/authorize.js';
import { oauthProviders } from '../src/oauth/providers.js';
import {
  GMAIL,
  GOOGLE_APP,
  fakeStore,
  scriptedFetcher,
} from './oauth-helpers.js';
import { onlyPublic } from './integration-helpers.js';

const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const viewer = { ...owner, role: 'viewer' };
const code = (value) => ({ name: 'AdminError', code: value });
const SECRET = 'TOP-SECRET-CLIENT-VALUE';

function world({
  app = null,
  allowed = ['gmail'],
  env = { GORI_PUBLIC_URL: 'https://gori.example' },
  fetcher = scriptedFetcher(() => new Response('', { status: 200 })),
} = {}) {
  const store = fakeStore({ app });
  store.getWorkspace = async (id) =>
    ['w1', 'w2'].includes(id)
      ? { id, name: id, created_at: 'now', monthly_call_limit: null }
      : null;
  onlyPublic(allowed);
  const touched = [];
  const createAudit = (actor) => ({
    setOAuthProvider: async (provider, config) => {
      touched.push('audit.setOAuthProvider');
      const r = await store.setOAuthProvider(provider, config);
      store.audit.push({
        actor,
        action: 'oauth_provider.set',
        targetId: provider,
        details: {
          enabled: config.enabled,
          scopes: config.scopes,
          secret_changed: config.clientSecret !== undefined,
        },
      });
      return r;
    },
    deleteOAuthProvider: async (provider) => {
      touched.push('audit.deleteOAuthProvider');
      await store.deleteOAuthProvider(provider);
      store.audit.push({
        actor,
        action: 'oauth_provider.delete',
        targetId: provider,
      });
    },
    renameConnection: async (workspaceId, id, label) => {
      touched.push('audit.renameConnection');
      const r = await store.renameConnection(workspaceId, id, label);
      store.audit.push({
        actor,
        action: 'connection.rename',
        workspaceId,
        targetId: id,
        details: { from: r.previous, to: label },
      });
      return r;
    },
    narrowConnectionScopes: async ({ workspaceId, connectionId, scopes }) => {
      touched.push('audit.narrowConnectionScopes');
      const r = await store.narrowConnectionScopes({
        workspaceId,
        connectionId,
        scopes,
      });
      if (r)
        store.audit.push({
          actor,
          action: 'connection.scopes.set',
          workspaceId,
          targetId: connectionId,
          details: { scopes },
        });
      return r;
    },
    deleteConnection: async (workspaceId, id) => {
      touched.push('audit.deleteConnection');
      const r = await store.deleteConnection(workspaceId, id);
      if (r)
        store.audit.push({
          actor,
          action: 'connection.delete',
          workspaceId,
          targetId: id,
          details: r,
        });
      return r;
    },
  });
  return {
    store,
    touched,
    fetcher,
    service: createAdminService({ store, createAudit, env, fetcher }),
  };
}
const seed = (store, workspaceId, label, accountRef = `${label}@example.com`) =>
  store.upsertConnection({
    workspaceId,
    provider: 'google',
    integration: 'gmail',
    label,
    accountRef,
    scopes: ['openid', 'email', GMAIL],
    tokens: {
      accessToken: 'acc',
      refreshToken: 'ref-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  });

test('the new actions are in the action list', () => {
  for (const action of [
    'oauth_provider.read',
    'oauth_provider.set',
    'oauth_provider.delete',
    'connection.read',
    'connection.start',
    'connection.rename',
    'connection.delete',
  ])
    assert.ok(ADMIN_ACTIONS.includes(action), action);
});

test('every new method refuses a non-owner and touches nothing', async () => {
  const { service, touched, store } = world({ app: GOOGLE_APP });
  const attempts = [
    () => service.listOAuthProviders(viewer),
    () =>
      service.setOAuthProvider(viewer, 'google', {
        client_id: 'x',
        client_secret: 'y',
      }),
    () => service.deleteOAuthProvider(viewer, 'google'),
    () => service.listConnections(viewer, 'w1'),
    () => service.startConnection(viewer, 'w1', { provider: 'gmail' }),
    () => service.updateConnection(viewer, 'w1', 'c', { label: 'x' }),
    () => service.deleteConnection(viewer, 'w1', 'c'),
  ];
  for (const attempt of attempts)
    await assert.rejects(attempt, code('forbidden'));
  assert.deepEqual([touched, store.audit, store.states.size], [[], [], 0]);
});

test('listOAuthProviders reports every built-in provider with its state and never a secret', async () => {
  const unconfigured = await world().service.listOAuthProviders(owner);
  assert.deepEqual(
    unconfigured.find((view) => view.id === 'google'),
    {
      id: 'google',
      title: 'Google',
      configured: false,
      enabled: false,
      client_id: null,
      scopes: [],
      allowed_scopes: [...oauthProviders.google.allowedScopes],
      base_scopes: ['openid', 'email'],
      redirect_uri: 'https://gori.example/v1/oauth/callback',
    },
  );
  assert.deepEqual(
    unconfigured.find((view) => view.id === 'instagram').base_scopes,
    ['instagram_business_basic'],
  );
  const configured = await world({
    app: { ...GOOGLE_APP, clientSecret: SECRET, enabled: false },
  }).service.listOAuthProviders(owner);
  assert.deepEqual(
    [configured[0].configured, configured[0].enabled, configured[0].client_id],
    [true, false, 'cid'],
  );
  assert.ok(!JSON.stringify(configured).includes(SECRET));
  assert.equal(
    (await world({ env: {} }).service.listOAuthProviders(owner))[0]
      .redirect_uri,
    null,
  );
});

test('setOAuthProvider validates, saves through the audit wrapper and never returns or logs the secret', async () => {
  const { service, store } = world();
  const saved = await service.setOAuthProvider(owner, 'google', {
    client_id: ' cid ',
    client_secret: SECRET,
    scopes: [GMAIL],
    enabled: true,
  });
  assert.deepEqual(
    [saved.id, saved.configured, saved.enabled, saved.client_id, saved.scopes],
    ['google', true, true, 'cid', ['openid', 'email', GMAIL]],
  );
  assert.deepEqual(store.apps.get('google').scopes, ['openid', 'email', GMAIL]);
  const kept = await service.setOAuthProvider(owner, 'google', {
    client_id: 'cid',
    enabled: false,
  });
  assert.equal(
    kept.enabled,
    true,
    'enabled is ignored: integration access is the only switch',
  );
  assert.equal(
    store.apps.get('google').clientSecret,
    SECRET,
    'omitting the secret keeps the stored one',
  );
  const errors = [];
  for (const attempt of [
    () =>
      service.setOAuthProvider(owner, 'google', {
        client_id: 'cid',
        client_secret: SECRET,
        scopes: ['https://mail.google.com/'],
      }),
    () =>
      service.setOAuthProvider(owner, 'nope', {
        client_id: 'cid',
        client_secret: SECRET,
      }),
    () =>
      service.setOAuthProvider(owner, 'google', {
        client_id: '',
        client_secret: SECRET,
      }),
    () =>
      service.setOAuthProvider(owner, 'google', {
        client_id: 'cid',
        client_secret: 42,
      }),
    () => service.setOAuthProvider(owner, 'google', null),
  ])
    await assert.rejects(attempt, (error) => {
      errors.push(error.message);
      return error.code === 'invalid_input';
    });
  const everything = JSON.stringify([saved, kept, store.audit, errors]);
  assert.ok(!everything.includes(SECRET), 'the secret leaked');
  assert.deepEqual(
    store.audit.map((e) => e.details.secret_changed),
    [true, false],
  );
});

test('the first save of a provider needs a client secret', async () => {
  await assert.rejects(
    () =>
      world().service.setOAuthProvider(owner, 'google', { client_id: 'cid' }),
    code('invalid_input'),
  );
});

test('deleteOAuthProvider removes the app and audits it', async () => {
  const { service, store } = world({ app: GOOGLE_APP });
  assert.deepEqual(await service.deleteOAuthProvider(owner, 'google'), {
    provider: 'google',
  });
  assert.equal(store.apps.size, 0);
  assert.equal(store.audit.at(-1).action, 'oauth_provider.delete');
  await assert.rejects(
    () => service.deleteOAuthProvider(owner, 'nope'),
    code('invalid_input'),
  );
});

test('startConnection needs an enabled provider, a public URL and a real workspace', async () => {
  const ready = world({ app: GOOGLE_APP });
  const { authorize_url } = await ready.service.startConnection(owner, 'w1', {
    provider: 'gmail',
    label: 'work',
  });
  assert.equal(new URL(authorize_url).host, 'accounts.google.com');
  assert.equal([...ready.store.states.values()][0].workspaceId, 'w1');
  assert.equal(
    [...ready.store.states.values()][0].source,
    'dashboard',
    'the admin route starts dashboard flows',
  );
  await assert.rejects(
    () => world().service.startConnection(owner, 'w1', { provider: 'gmail' }),
    code('provider_disabled'),
  );
  await assert.rejects(
    () =>
      world({ app: GOOGLE_APP, env: {} }).service.startConnection(owner, 'w1', {
        provider: 'gmail',
      }),
    code('oauth_not_configured'),
  );
  await assert.rejects(
    () => ready.service.startConnection(owner, 'nope', { provider: 'gmail' }),
    code('not_found'),
  );
  await assert.rejects(
    () => ready.service.startConnection(owner, 'w1', { provider: 'x' }),
    code('invalid_input'),
  );
});

test('startConnection refuses a workspace that may not use the integration before contacting anyone', async () => {
  const off = world({ app: GOOGLE_APP, allowed: [] });
  await assert.rejects(
    () => off.service.startConnection(owner, 'w1', { provider: 'gmail' }),
    code('integration_not_enabled'),
  );
  assert.equal(off.store.states.size, 0);
});

test('listConnections returns the workspace connections without tokens', async () => {
  const { service, store } = world();
  await seed(store, 'w1', 'work');
  await seed(store, 'w2', 'theirs');
  const items = await service.listConnections(owner, 'w1');
  assert.deepEqual(
    items.map((c) => c.label),
    ['work'],
  );
  assert.ok(!JSON.stringify(items).includes('ref-token'));
  await assert.rejects(
    () => service.listConnections(owner, 'nope'),
    code('not_found'),
  );
});

test("admin lists every user's connections with user_id and status_reason", async () => {
  const { service, store } = world({ app: GOOGLE_APP });
  await seed(store, 'w1', 'work');
  const pending = await store.createPendingConnection({
    workspaceId: 'w1',
    userId: 'u1',
    provider: 'google',
    integration: 'gmail',
    requestedLabel: null,
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
  const items = await service.listConnections(owner, 'w1');
  assert.deepEqual(items.map((c) => [c.user_id, c.status]).sort(), [
    ['', 'active'],
    ['u1', 'pending'],
  ]);
  const row = items.find((c) => c.id === pending.id);
  assert.deepEqual(Object.keys(row).sort(), [
    'account_ref',
    'approval_signin',
    'created_at',
    'expires_at',
    'id',
    'integration',
    'label',
    'last_error_code',
    'oauth_app',
    'provider',
    'scopes',
    'status',
    'status_reason',
    'user_id',
  ]);
  assert.equal(row.expires_at, '2030-01-01T00:00:00.000Z');
});

test('startConnection returns the pending connection id and its expiry', async () => {
  const { service } = world({ app: GOOGLE_APP });
  const started = await service.startConnection(owner, 'w1', {
    provider: 'gmail',
  });
  assert.deepEqual(Object.keys(started).sort(), [
    'authorize_url',
    'connection_id',
    'expires_at',
  ]);
});

test("renaming or deleting another workspace's connection is not_found and changes nothing", async () => {
  const { service, store, touched } = world({ app: GOOGLE_APP });
  const theirs = await seed(store, 'w2', 'theirs');
  await assert.rejects(
    () => service.updateConnection(owner, 'w1', theirs.id, { label: 'mine' }),
    code('not_found'),
  );
  await assert.rejects(
    () => service.deleteConnection(owner, 'w1', theirs.id),
    code('not_found'),
  );
  assert.deepEqual(
    [store.connections.get(theirs.id).label, store.audit.length],
    ['theirs', 0],
  );
  assert.ok(!touched.includes('audit.deleteConnection'));
});

test('rename audits, trims, and refuses a taken label', async () => {
  const { service, store } = world();
  const a = await seed(store, 'w1', 'work');
  await seed(store, 'w1', 'home');
  assert.deepEqual(
    await service.updateConnection(owner, 'w1', a.id, { label: '  office ' }),
    { id: a.id, label: 'office' },
  );
  assert.deepEqual(store.audit.at(-1).details, { from: 'work', to: 'office' });
  await assert.rejects(
    () => service.updateConnection(owner, 'w1', a.id, { label: 'home' }),
    code('label_taken'),
  );
  await assert.rejects(
    () => service.updateConnection(owner, 'w1', a.id, { label: '' }),
    code('invalid_input'),
  );
  await assert.rejects(
    () => service.updateConnection(owner, 'w1', 'missing', { label: 'x' }),
    code('not_found'),
  );
});

test('updateConnection narrows scopes through the audit wrapper and refuses anything but a narrowing', async () => {
  const SEND = 'https://www.googleapis.com/auth/gmail.send';
  const { service, store } = world();
  const a = await seed(store, 'w1', 'work');
  store.connections.get(a.id).scopes = ['openid', 'email', GMAIL, SEND];
  assert.deepEqual(
    await service.updateConnection(owner, 'w1', a.id, { scopes: [GMAIL] }),
    { id: a.id, scopes: ['openid', 'email', GMAIL] },
  );
  assert.deepEqual(store.audit.at(-1), {
    actor: 'admin-key',
    action: 'connection.scopes.set',
    workspaceId: 'w1',
    targetId: a.id,
    details: { scopes: ['openid', 'email', GMAIL] },
  });
  for (const input of [
    { scopes: [SEND] },
    { scopes: ['openid'] },
    { scopes: [] },
    { scopes: 'x' },
    {},
    { scopes: [GMAIL], other: 1 },
  ]) {
    await assert.rejects(
      () => service.updateConnection(owner, 'w1', a.id, input),
      code('invalid_input'),
      JSON.stringify(input),
    );
  }
  assert.deepEqual(
    await service.updateConnection(owner, 'w1', a.id, {
      label: 'office',
      scopes: [GMAIL],
    }),
    { id: a.id, label: 'office', scopes: ['openid', 'email', GMAIL] },
  );
  const naver = await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'naver',
    integration: 'naver',
    label: 'n',
    accountRef: 'n1',
    scopes: [],
    tokens: { accessToken: 'a' },
  });
  await assert.rejects(
    () => service.updateConnection(owner, 'w1', naver.id, { scopes: [] }),
    code('invalid_input'),
  );
  const { id } = await store.createPendingConnection({
    workspaceId: 'w1',
    userId: '',
    provider: 'google',
    integration: 'gmail',
    requestedLabel: null,
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
  await assert.rejects(
    () => service.updateConnection(owner, 'w1', id, { scopes: [GMAIL] }),
    code('invalid_input'),
    'a pending connection holds no scopes yet',
  );
});

test('deleting revokes at the provider and still deletes when the provider cannot be reached', async () => {
  const fetcher = scriptedFetcher(() => new Response('', { status: 200 }));
  const first = world({ app: GOOGLE_APP, fetcher });
  const c = await seed(first.store, 'w1', 'work');
  assert.deepEqual(await first.service.deleteConnection(owner, 'w1', c.id), {
    id: c.id,
  });
  assert.equal(fetcher.calls[0].url, oauthProviders.google.revokeUrl);
  assert.equal(
    new URLSearchParams(fetcher.calls[0].init.body).get('token'),
    'ref-token',
  );
  assert.equal(first.store.connections.size, 0);
  assert.equal(first.store.audit.at(-1).action, 'connection.delete');
  const down = world({
    app: GOOGLE_APP,
    fetcher: scriptedFetcher(() => new TypeError('offline')),
  });
  const d = await seed(down.store, 'w1', 'work');
  await down.service.deleteConnection(owner, 'w1', d.id);
  assert.equal(down.store.connections.size, 0);
});

test('admin delete does not revoke when the same account is connected in another workspace', async () => {
  const fetcher = scriptedFetcher(() => new Response('', { status: 200 }));
  const { store, service } = world({ app: GOOGLE_APP, fetcher });
  const here = await seed(store, 'w1', 'work', 'shared@example.com');
  const there = await seed(store, 'w2', 'work', 'shared@example.com');
  await service.deleteConnection(owner, 'w1', here.id);
  assert.equal(fetcher.calls.length, 0);
  assert.deepEqual([...store.connections.keys()], [there.id]);
  assert.equal(store.audit.at(-1).action, 'connection.delete');
  await service.deleteConnection(owner, 'w2', there.id);
  assert.equal(fetcher.calls.length, 1);
});

test('deleting a pending connection calls no provider', async () => {
  const fetcher = scriptedFetcher(() => new Response('', { status: 200 }));
  const { store, service } = world({ app: GOOGLE_APP, fetcher });
  const { id } = await store.createPendingConnection({
    workspaceId: 'w1',
    userId: 'u1',
    provider: 'google',
    integration: 'gmail',
    requestedLabel: null,
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
  assert.deepEqual(await service.deleteConnection(owner, 'w1', id), { id });
  assert.equal(fetcher.calls.length, 0);
  assert.equal(store.connections.size, 0);
});

test('a workspace with YouTube but not Gmail may start a YouTube connection from the dashboard, not a Gmail one', async () => {
  const youtube = world({
    app: {
      ...GOOGLE_APP,
      scopes: [
        ...GOOGLE_APP.scopes,
        'https://www.googleapis.com/auth/youtube.readonly',
      ],
    },
    allowed: ['youtube'],
  });
  const { authorize_url } = await youtube.service.startConnection(owner, 'w1', {
    provider: 'youtube',
  });
  assert.match(authorize_url, /^https:\/\/accounts\.google\.com\//);
  await assert.rejects(
    () => youtube.service.startConnection(owner, 'w1', { provider: 'gmail' }),
    code('integration_not_enabled'),
  );
  await assert.rejects(
    () => youtube.service.startConnection(owner, 'w1', { provider: 'google' }),
    code('invalid_input'),
  );
});
