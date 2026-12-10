import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminService } from '../src/admin/service.js';
import { ADMIN_ACTIONS } from '../src/admin/authorize.js';
import { handleAdmin } from '../src/admin/http.js';
import { oauthProviders } from '../src/oauth/providers.js';
import { GMAIL, GOOGLE_APP, fakeStore } from './oauth-helpers.js';

const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const viewer = { ...owner, role: 'viewer' };
const code = (value) => ({ name: 'AdminError', code: value });
const SECRET = 'WORKSPACE-APP-SECRET';
const env = { GORI_PUBLIC_URL: 'https://gori.example' };

// The fake OAuth store plus the workspace app and integration methods the admin service reads.
function world({ gori = GOOGLE_APP } = {}) {
  const store = fakeStore({ app: gori });
  store.getWorkspace = async (id) =>
    id === 'w1'
      ? { id, name: 'Acme', created_at: 'now', monthly_call_limit: null }
      : null;
  store.listProviderCredentials = async () => [];
  store.listIntegrations = async () => [];
  // Read by getWorkspace's quota and rate sections, which these tests do not look at.
  store.getCallUsage = async () => 0;
  store.getRateUsage = async () => ({});
  store.countConnections = async () => 0;
  store.listWorkspacePeople = async () => [];
  store.listPlans = async () => [];
  store.setWorkspaceKeySource = async (workspaceId, provider, keySource) => {
    const previous = store.keySources.get(`${workspaceId}:${provider}`) ?? null;
    store.keySources.set(`${workspaceId}:${provider}`, keySource);
    return { previous, key_source: keySource };
  };
  store.setWorkspaceOAuthApp = async (
    workspaceId,
    provider,
    { clientId, clientSecret, scopes },
  ) => {
    const existing = store.workspaceApps.get(`${workspaceId}:${provider}`);
    if (clientSecret === undefined && !existing)
      throw new TypeError('client secret is required');
    store.workspaceApps.set(`${workspaceId}:${provider}`, {
      provider,
      clientId,
      clientSecret: clientSecret ?? existing.clientSecret,
      scopes,
    });
    return {
      previous: existing ? { client_id: existing.clientId } : null,
      reconnect: existing && existing.clientId !== clientId ? 3 : 0,
    };
  };
  store.listWorkspaceOAuthApps = async (workspaceId) =>
    [...store.workspaceApps]
      .filter(([key]) => key.startsWith(`${workspaceId}:`))
      .map(([, app]) => ({
        provider: app.provider,
        client_id: app.clientId,
        scopes: [...app.scopes],
        connections: 3,
        updated_at: 'now',
      }));
  store.deleteWorkspaceOAuthApp = async (workspaceId, provider) =>
    store.workspaceApps.delete(`${workspaceId}:${provider}`)
      ? { reconnect: 3 }
      : null;
  const createAudit = (actor) => ({
    setWorkspaceOAuthApp: async (workspaceId, provider, config) => {
      const r = await store.setWorkspaceOAuthApp(workspaceId, provider, config);
      store.audit.push({
        actor,
        action: 'workspace.oauth_app.set',
        workspaceId,
        targetId: provider,
        details: {
          client_id: config.clientId,
          scopes: config.scopes,
          secret_changed: config.clientSecret !== undefined,
          reconnect: r.reconnect,
        },
      });
      return r;
    },
    deleteWorkspaceOAuthApp: async (workspaceId, provider) => {
      const r = await store.deleteWorkspaceOAuthApp(workspaceId, provider);
      if (r)
        store.audit.push({
          actor,
          action: 'workspace.oauth_app.delete',
          workspaceId,
          targetId: provider,
          details: r,
        });
      return r;
    },
    setWorkspaceKeySource: (...args) => store.setWorkspaceKeySource(...args),
  });
  return { store, service: createAdminService({ store, createAudit, env }) };
}
const put = (service, body, provider = 'google') =>
  service.setWorkspaceOAuthApp(owner, 'w1', provider, body);

test('the new actions are in the action list', () => {
  for (const action of [
    'workspace.oauth_app.read',
    'workspace.oauth_app.set',
    'workspace.oauth_app.delete',
  ])
    assert.ok(ADMIN_ACTIONS.includes(action), action);
});

test('only an owner may read, set or delete a workspace OAuth app', async () => {
  const { service, store } = world();
  await assert.rejects(
    () => service.listWorkspaceOAuthApps(viewer, 'w1'),
    code('forbidden'),
  );
  await assert.rejects(
    () =>
      service.setWorkspaceOAuthApp(viewer, 'w1', 'google', {
        client_id: 'c',
        client_secret: 's',
      }),
    code('forbidden'),
  );
  await assert.rejects(
    () => service.deleteWorkspaceOAuthApp(viewer, 'w1', 'google'),
    code('forbidden'),
  );
  assert.equal(store.workspaceApps.size, 0);
});

test('listing shows every OAuth provider with its state and the redirect URI, never a secret', async () => {
  const { service } = world();
  const listed = await service.listWorkspaceOAuthApps(owner, 'w1');
  assert.deepEqual(
    listed.map((view) => view.id),
    ['google', 'instagram', 'kakao', 'naver'],
  );
  assert.deepEqual(listed[0], {
    id: 'google',
    title: 'Google',
    configured: false,
    client_id: null,
    scopes: [],
    allowed_scopes: [...oauthProviders.google.allowedScopes],
    base_scopes: ['openid', 'email'],
    redirect_uri: 'https://gori.example/v1/oauth/callback',
    connections: 0,
  });
  assert.deepEqual(listed[1].base_scopes, ['instagram_business_basic']);
  await put(service, {
    client_id: 'own-cid',
    client_secret: SECRET,
    scopes: [GMAIL],
  });
  const [google] = await service.listWorkspaceOAuthApps(owner, 'w1');
  assert.deepEqual(
    [google.configured, google.client_id, google.scopes, google.connections],
    [true, 'own-cid', ['openid', 'email', GMAIL], 3],
  );
  assert.ok(!JSON.stringify(google).includes(SECRET));
  await assert.rejects(
    () => service.listWorkspaceOAuthApps(owner, 'nope'),
    code('not_found'),
  );
});

test('saving validates its input, needs a secret the first time and reports reconnects', async () => {
  const { service, store } = world();
  await assert.rejects(
    () => put(service, { client_id: 'c' }),
    code('invalid_input'),
  );
  await assert.rejects(
    () => put(service, { client_id: 'c', client_secret: 's' }, 'nope'),
    code('invalid_input'),
  );
  await assert.rejects(
    () =>
      put(service, {
        client_id: 'c',
        client_secret: 's',
        scopes: ['https://evil'],
      }),
    code('invalid_input'),
  );
  await assert.rejects(
    () =>
      service.setWorkspaceOAuthApp(owner, 'nope', 'google', {
        client_id: 'c',
        client_secret: 's',
      }),
    code('not_found'),
  );
  const first = await put(service, { client_id: 'c1', client_secret: SECRET });
  assert.deepEqual([first.configured, first.reconnect], [true, 0]);
  assert.ok(!JSON.stringify(first).includes(SECRET));
  assert.equal(
    (await put(service, { client_id: 'c1' })).reconnect,
    0,
    'same client id: nothing to reconnect',
  );
  assert.equal((await put(service, { client_id: 'c2' })).reconnect, 3);
  assert.deepEqual(
    store.audit.map((e) => e.details),
    [
      {
        client_id: 'c1',
        scopes: ['openid', 'email'],
        secret_changed: true,
        reconnect: 0,
      },
      {
        client_id: 'c1',
        scopes: ['openid', 'email'],
        secret_changed: false,
        reconnect: 0,
      },
      {
        client_id: 'c2',
        scopes: ['openid', 'email'],
        secret_changed: false,
        reconnect: 3,
      },
    ],
  );
});

test('deleting reports reconnects and a missing app is not_found', async () => {
  const { service } = world();
  await assert.rejects(
    () => service.deleteWorkspaceOAuthApp(owner, 'w1', 'google'),
    code('not_found'),
  );
  await put(service, { client_id: 'c1', client_secret: 's' });
  assert.deepEqual(
    await service.deleteWorkspaceOAuthApp(owner, 'w1', 'google'),
    { provider: 'google', reconnect: 3 },
  );
});

test('Google takes a key source, and uses reports which app a new connection would use', async () => {
  const { service } = world();
  const usesOf = async () =>
    (await service.getWorkspace(owner, 'w1')).integrations.find(
      (entry) => entry.id === 'gmail',
    ).uses;
  assert.equal(await usesOf(), 'platform');
  assert.deepEqual(
    await service.setWorkspaceIntegration(owner, 'w1', 'gmail', {
      key_source: 'own',
    }),
    { provider: 'gmail', key_source: 'own' },
  );
  assert.equal(await usesOf(), 'none');
  await put(service, { client_id: 'c1', client_secret: 's' });
  assert.equal(await usesOf(), 'own');
});

test('starting a connection with own and no app is oauth_app_not_configured (409 over HTTP)', async () => {
  const { service, store } = world();
  store.keySources.set('w1:google', 'own');
  await assert.rejects(
    () => service.startConnection(owner, 'w1', { provider: 'gmail' }),
    code('oauth_app_not_configured'),
  );
  const response = await handleAdmin(
    new Request(
      'https://gori.example/v1/admin/workspaces/w1/connections/start',
      {
        method: 'POST',
        body: '{"provider":"gmail"}',
        headers: { 'content-type': 'application/json' },
      },
    ),
    { GORI_ADMIN_KEY: 'k' },
    { service, resolvePrincipal: async () => owner },
  );
  assert.equal(response.status, 409);
});

test('admin connection lists say which app each connection uses', async () => {
  const { service, store } = world();
  await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'a',
    accountRef: 'a@x',
    scopes: ['openid'],
    tokens: {},
    oauthApp: 'workspace',
    oauthClientId: 'c1',
  });
  assert.equal(
    (await service.listConnections(owner, 'w1'))[0].oauth_app,
    'workspace',
  );
});
