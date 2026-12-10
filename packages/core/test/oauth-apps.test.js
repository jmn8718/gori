import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseApp, appFor } from '../src/oauth/apps.js';
import {
  startAuthorization,
  completeAuthorization,
  createTokenRefresher,
} from '../src/oauth/flow.js';
import { createConnectionResolver } from '../src/connections.js';
import {
  GMAIL,
  fakeStore,
  scriptedFetcher,
  jsonResponse,
} from './oauth-helpers.js';

const env = { GORI_PUBLIC_URL: 'https://gori.example' };
const OWN = {
  provider: 'google',
  clientId: 'own-cid',
  clientSecret: 'own-secret',
  scopes: ['openid', 'email', GMAIL],
};
const code = (value) => ({ name: 'OAuthError', code: value });
const form = (init) =>
  Object.fromEntries(new URLSearchParams(String(init.body)));
const stateOf = (url) => new URL(url).searchParams.get('state');
const tokenResponse = () =>
  jsonResponse({
    access_token: 'acc-1',
    refresh_token: 'ref-1',
    expires_in: 3600,
    scope: `openid email ${GMAIL}`,
  });
const userinfo = () => jsonResponse({ email: 'me@example.com', sub: '1' });
function world({ gori = true, own = false, keySource } = {}) {
  const store = fakeStore(gori ? {} : { app: null });
  if (own) store.workspaceApps.set('w1:google', { ...OWN });
  if (keySource) store.keySources.set('w1:google', keySource);
  return store;
}
const begin = (store, extra = {}) =>
  startAuthorization({
    store,
    env,
    workspaceId: 'w1',
    provider: 'gmail',
    ...extra,
  });
const finish = (
  store,
  started,
  fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo(),
  ),
) =>
  completeAuthorization({
    store,
    env,
    code: 'c',
    state: stateOf(started.authorizeUrl),
    fetcher,
    log: () => {},
  }).then((out) => ({ out, fetcher }));
const expiring = {
  accessToken: 'old',
  refreshToken: 'old-refresh',
  expiresAt: new Date(Date.now() + 10_000).toISOString(),
};
const saved = (store, oauthApp, oauthClientId) =>
  store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'work@x',
    scopes: ['openid', 'email', GMAIL],
    tokens: expiring,
    oauthApp,
    oauthClientId,
  });

test('chooseApp follows the key source', async () => {
  assert.deepEqual(
    (await chooseApp({ store: world(), workspaceId: 'w1', provider: 'google' }))
      .source,
    'platform',
  );
  assert.deepEqual(
    (
      await chooseApp({
        store: world({ own: true }),
        workspaceId: 'w1',
        provider: 'google',
      })
    ).source,
    'workspace',
  );
  assert.deepEqual(
    (
      await chooseApp({
        store: world({ own: true, keySource: 'platform' }),
        workspaceId: 'w1',
        provider: 'google',
      })
    ).source,
    'platform',
  );
  const own = await chooseApp({
    store: world({ gori: false, own: true, keySource: 'own' }),
    workspaceId: 'w1',
    provider: 'google',
  });
  assert.deepEqual([own.source, own.app.clientId], ['workspace', 'own-cid']);
  await assert.rejects(
    () =>
      chooseApp({
        store: world({ keySource: 'own' }),
        workspaceId: 'w1',
        provider: 'google',
      }),
    code('oauth_app_not_configured'),
  );
  await assert.rejects(
    () =>
      chooseApp({
        store: world({ gori: false }),
        workspaceId: 'w1',
        provider: 'google',
      }),
    code('provider_disabled'),
  );
});

test('oauth_app forces one app for that connection, whatever the key source', async () => {
  const clientOf = (started) =>
    new URL(started.authorizeUrl).searchParams.get('client_id');
  assert.equal(
    clientOf(await begin(world({ own: true }), { oauthApp: 'platform' })),
    'cid',
    'the Gori app even though the workspace has its own',
  );
  assert.equal(
    clientOf(
      await begin(world({ own: true, keySource: 'platform' }), {
        oauthApp: 'own',
      }),
    ),
    'own-cid',
    'its own app even when the key source says platform',
  );
  const none = world();
  await assert.rejects(
    () => begin(none, { oauthApp: 'own' }),
    code('oauth_app_not_configured'),
  );
  await assert.rejects(
    () => begin(none, { oauthApp: 'workspace' }),
    code('invalid_input'),
  );
  assert.deepEqual(
    [none.states.size, none.connections.size],
    [0, 0],
    'a refused start stores nothing',
  );
});

test('appFor: a workspace row whose client changed is changed; a platform row with no Gori app is missing, never changed', async () => {
  assert.deepEqual(
    await appFor({
      store: world({ own: true }),
      workspaceId: 'w1',
      provider: 'google',
      oauthApp: 'workspace',
      oauthClientId: 'old-cid',
    }),
    { changed: true },
  );
  assert.deepEqual(
    await appFor({
      store: world(),
      workspaceId: 'w1',
      provider: 'google',
      oauthApp: 'workspace',
      oauthClientId: 'own-cid',
    }),
    { changed: true },
  );
  assert.equal(
    (
      await appFor({
        store: world({ own: true }),
        workspaceId: 'w1',
        provider: 'google',
        oauthApp: 'workspace',
        oauthClientId: 'own-cid',
      })
    ).app.clientId,
    'own-cid',
  );
  assert.deepEqual(
    await appFor({
      store: world({ gori: false }),
      workspaceId: 'w1',
      provider: 'google',
      oauthApp: 'platform',
      oauthClientId: 'cid',
    }),
    { missing: true },
  );
  assert.deepEqual(
    await appFor({
      store: world({ gori: false }),
      workspaceId: 'w1',
      provider: 'google',
      oauthApp: null,
      oauthClientId: null,
    }),
    { missing: true },
  );
  assert.equal(
    (
      await appFor({
        store: world(),
        workspaceId: 'w1',
        provider: 'google',
        oauthApp: 'platform',
        oauthClientId: 'someone-else',
      })
    ).app.clientId,
    'cid',
    'the Gori app is never compared',
  );
});

test('a workspace app is used for the consent URL and recorded on the state and pending connection', async () => {
  const store = world({ gori: false, own: true });
  const started = await begin(store);
  assert.equal(
    new URL(started.authorizeUrl).searchParams.get('client_id'),
    'own-cid',
  );
  const [state] = [...store.states.values()];
  assert.deepEqual(
    [state.oauthApp, state.oauthClientId],
    ['workspace', 'own-cid'],
  );
  const pending = await store.getConnectionSummary('w1', started.connectionId);
  assert.deepEqual(
    [pending.oauth_app, pending.oauth_client_id],
    ['workspace', 'own-cid'],
  );
});

test('own without a workspace app refuses before anything is stored', async () => {
  const store = world({ keySource: 'own' });
  await assert.rejects(() => begin(store), code('oauth_app_not_configured'));
  assert.deepEqual([store.states.size, store.connections.size], [0, 0]);
});

test('the callback exchanges the code with the app the state recorded, and the connection keeps it', async () => {
  const store = world({ own: true });
  const started = await begin(store);
  const { out, fetcher } = await finish(store, started);
  assert.equal(out.result, 'connected');
  assert.deepEqual(
    [
      form(fetcher.calls[0].init).client_id,
      form(fetcher.calls[0].init).client_secret,
    ],
    ['own-cid', 'own-secret'],
  );
  const row = await store.getConnection('w1', started.connectionId);
  assert.deepEqual(
    [row.oauth_app, row.oauth_client_id],
    ['workspace', 'own-cid'],
  );
});

test('a callback after the workspace app changed fails without contacting the provider', async () => {
  const store = world({ own: true });
  const started = await begin(store);
  store.workspaceApps.set('w1:google', { ...OWN, clientId: 'new-cid' });
  const { out, fetcher } = await finish(store, started);
  assert.equal(out.result, 'failed');
  assert.equal(fetcher.calls.length, 0);
  const row = await store.getConnectionSummary('w1', started.connectionId);
  assert.deepEqual(
    [row.status, row.status_reason],
    ['failed', 'exchange_failed'],
  );
});

test('a dashboard reconnect of the same account under the workspace app records the new app', async () => {
  const store = world({ own: true, keySource: 'platform' });
  const first = await begin(store, { source: 'dashboard' });
  await finish(store, first);
  assert.equal(
    (await store.getConnection('w1', first.connectionId)).oauth_app,
    'platform',
  );
  store.keySources.set('w1:google', null);
  const again = await begin(store, { source: 'dashboard' });
  assert.equal((await finish(store, again)).out.result, 'reconnected');
  const row = await store.getConnection('w1', first.connectionId);
  assert.deepEqual(
    [row.oauth_app, row.oauth_client_id],
    ['workspace', 'own-cid'],
  );
});

test("refresh uses the connection's workspace app", async () => {
  const store = world({ own: true });
  const { id } = await saved(store, 'workspace', 'own-cid');
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ access_token: 'new', expires_in: 3600 }),
  );
  const out = await createTokenRefresher().freshAccessToken({
    store,
    workspaceId: 'w1',
    connection: await store.getConnection('w1', id),
    fetcher,
    log: () => {},
  });
  assert.deepEqual(out, { accessToken: 'new' });
  assert.equal(form(fetcher.calls[0].init).client_id, 'own-cid');
});

test('refresh of a workspace connection whose app changed marks it needs_reauth without a provider call', async () => {
  const store = world({ own: true });
  const { id } = await saved(store, 'workspace', 'old-cid');
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ access_token: 'new', expires_in: 3600 }),
  );
  const out = await createTokenRefresher().freshAccessToken({
    store,
    workspaceId: 'w1',
    connection: await store.getConnection('w1', id),
    fetcher,
    log: () => {},
  });
  assert.deepEqual(out, { error: 'connection_expired' });
  assert.equal(fetcher.calls.length, 0);
  const row = await store.getConnectionSummary('w1', id);
  assert.deepEqual(
    [row.status, row.status_reason],
    ['needs_reauth', 'oauth_app_changed'],
  );
  assert.deepEqual(
    store.webhooks.map((event) => [
      event.type,
      event.payload.data.connection_id,
      event.payload.data.status_reason,
    ]),
    [['connection.expired', id, 'oauth_app_changed']],
  );
});

test('refresh of a platform connection with no Gori app is still provider_unavailable and changes nothing', async () => {
  const store = world({ gori: false, own: true });
  const { id } = await saved(store, 'platform', 'cid');
  const out = await createTokenRefresher().freshAccessToken({
    store,
    workspaceId: 'w1',
    connection: await store.getConnection('w1', id),
    fetcher: scriptedFetcher(() => jsonResponse({})),
    log: () => {},
  });
  assert.deepEqual(out, { error: 'provider_unavailable' });
  assert.equal((await store.getConnectionSummary('w1', id)).status, 'active');
});

const resolver = (store) =>
  createConnectionResolver({
    store,
    env,
    workspaceId: 'w1',
    fetcher: scriptedFetcher(() => jsonResponse({})),
    log: () => {},
    refresher: createTokenRefresher(),
  });
const fresh = {
  accessToken: 'live',
  refreshToken: 'r',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
};

test('a tool call resolves a workspace-app connection when no Gori app exists', async () => {
  const store = world({ gori: false, own: true });
  const { id } = await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'work@x',
    scopes: [GMAIL],
    tokens: fresh,
    oauthApp: 'workspace',
    oauthClientId: 'own-cid',
  });
  assert.deepEqual(
    await resolver(store).resolve({
      provider: 'google',
      integration: 'gmail',
      scope: GMAIL,
    }),
    { ok: true, connectionId: id, accessToken: 'live', accountRef: 'work@x' },
  );
});

test('a tool call on a workspace connection whose app changed is connection_expired and marks it', async () => {
  const store = world({ own: true });
  const { id } = await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'work@x',
    scopes: [GMAIL],
    tokens: fresh,
    oauthApp: 'workspace',
    oauthClientId: 'old-cid',
  });
  assert.deepEqual(
    await resolver(store).resolve({
      provider: 'google',
      integration: 'gmail',
      scope: GMAIL,
    }),
    { ok: false, status: 409, error: 'connection_expired' },
  );
  assert.equal(
    (await store.getConnectionSummary('w1', id)).status_reason,
    'oauth_app_changed',
  );
  // A second call finds it already expired: one event only.
  await resolver(store).resolve({
    provider: 'google',
    integration: 'gmail',
    scope: GMAIL,
  });
  assert.deepEqual(
    store.webhooks.map((event) => [
      event.type,
      event.payload.data.connection_id,
    ]),
    [['connection.expired', id]],
  );
});
