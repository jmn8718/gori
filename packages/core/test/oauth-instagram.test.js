import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startAuthorization,
  completeAuthorization,
  createTokenRefresher,
  revokeAtProvider,
} from '../src/oauth/flow.js';
import { fakeStore, scriptedFetcher, jsonResponse } from './oauth-helpers.js';

// Instagram API with Instagram Login (#35): code -> short-lived token -> long-lived token, account from /me, refreshed with itself.
const env = { GORI_PUBLIC_URL: 'https://gori.example' };
const IG_APP = {
  provider: 'instagram',
  clientId: 'igid',
  clientSecret: 'igsecret',
  scopes: ['instagram_business_basic', 'instagram_business_manage_insights'],
  enabled: true,
};
const DAY = 24 * 60 * 60 * 1000;
const igStore = (extra) => fakeStore({ app: IG_APP, ...extra });
const form = (init) =>
  Object.fromEntries(new URLSearchParams(String(init.body)));
const logger = () => {
  const lines = [];
  const log = (line) => lines.push(String(line));
  log.lines = lines;
  return log;
};
// user_id is deliberately past double precision, like the numeric id Instagram sends.
const shortLived = (extra = {}) =>
  jsonResponse({
    access_token: 'short-1',
    user_id: 17841400000000001, // eslint-disable-line no-loss-of-precision
    permissions: 'instagram_business_basic,instagram_business_manage_insights',
    ...extra,
  });
const longLived = (extra = {}) =>
  jsonResponse({
    access_token: 'long-1',
    token_type: 'bearer',
    expires_in: 5183944,
    ...extra,
  });
const me = (
  body = { data: [{ user_id: '17841400000000001', username: 'gori.shop' }] },
) => jsonResponse(body);
const begin = (store, extra = {}) =>
  startAuthorization({
    store,
    env,
    workspaceId: 'w1',
    provider: 'instagram',
    ...extra,
  });
const finish = async (store, fetcher, extra = {}) => {
  const started = await begin(store);
  const out = await completeAuthorization({
    store,
    env,
    code: 'the-code',
    state: new URL(started.authorizeUrl).searchParams.get('state'),
    fetcher,
    ...extra,
  });
  return { started, out };
};

test('an Instagram callback exchanges the code, swaps for a long-lived token and names the account', async () => {
  const store = igStore();
  const fetcher = scriptedFetcher(
    () => shortLived(),
    () => longLived(),
    () => me(),
  );
  const before = Date.now();
  const { out } = await finish(store, fetcher);
  assert.equal(out.result, 'connected');
  const [exchange, swap, profile] = fetcher.calls;
  assert.equal(exchange.url, 'https://api.instagram.com/oauth/access_token');
  assert.equal(exchange.init.method, 'POST');
  assert.deepEqual(form(exchange.init), {
    grant_type: 'authorization_code',
    code: 'the-code',
    redirect_uri: 'https://gori.example/v1/oauth/callback',
    client_id: 'igid',
    client_secret: 'igsecret',
  });
  const swapUrl = new URL(swap.url);
  assert.equal(
    swapUrl.origin + swapUrl.pathname,
    'https://graph.instagram.com/access_token',
  );
  assert.deepEqual(Object.fromEntries(swapUrl.searchParams), {
    grant_type: 'ig_exchange_token',
    client_secret: 'igsecret',
    access_token: 'short-1',
  });
  const profileUrl = new URL(profile.url);
  assert.equal(
    profileUrl.origin + profileUrl.pathname,
    'https://graph.instagram.com/v27.0/me',
  );
  assert.equal(profileUrl.searchParams.get('fields'), 'user_id,username');
  assert.equal(profile.init.headers.Authorization, 'Bearer long-1');
  for (const call of fetcher.calls) assert.equal(call.init.redirect, 'error');
  const [conn] = [...store.connections.values()];
  assert.deepEqual(
    [conn.accountRef, conn.label, conn.status, conn.scopes],
    [
      '17841400000000001',
      'gori.shop',
      'active',
      ['instagram_business_basic', 'instagram_business_manage_insights'],
    ],
  );
  assert.equal(conn.tokens.accessToken, 'long-1');
  assert.equal('refreshToken' in conn.tokens, false);
  const expires = Date.parse(conn.tokens.expiresAt);
  assert.ok(
    expires >= before + 5183944 * 1000 &&
      expires <= Date.now() + 5183944 * 1000,
  );
});

test('the exchange body may be wrapped in data, and a flat /me body works too', async () => {
  const store = igStore();
  const wrapped = jsonResponse({
    data: [
      {
        access_token: 'short-1',
        user_id: '17841400000000001',
        permissions: 'instagram_business_basic',
      },
    ],
  });
  const fetcher = scriptedFetcher(
    () => wrapped,
    () => longLived(),
    () => me({ user_id: '17841400000000001', username: 'flat.shop' }),
  );
  const { out } = await finish(store, fetcher);
  assert.equal(out.result, 'connected');
  const [conn] = [...store.connections.values()];
  assert.deepEqual(
    [conn.accountRef, conn.label, conn.scopes],
    ['17841400000000001', 'flat.shop', ['instagram_business_basic']],
  );
});

test('a user_id beyond 2^53 is kept digit for digit', async () => {
  const store = igStore();
  const raw = new Response(
    '{"data":[{"user_id":17841400000000000123,"username":"big"}]}',
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
  const fetcher = scriptedFetcher(
    () => shortLived(),
    () => longLived(),
    () => raw,
  );
  assert.equal((await finish(store, fetcher)).out.result, 'connected');
  assert.equal(
    [...store.connections.values()][0].accountRef,
    '17841400000000000123',
  );
});

test('any failed Instagram step fails the flow and logs no secret', async () => {
  const steps = [
    [
      () => jsonResponse({ error_message: 'bad code' }, 400),
      () => longLived(),
      () => me(),
    ],
    [
      () => shortLived(),
      () => jsonResponse({ error: { code: 190 } }, 400),
      () => me(),
    ],
    [() => shortLived(), () => longLived(), () => jsonResponse({}, 500)],
    [
      () => shortLived(),
      () => longLived(),
      () => me({ data: [{ username: 'no-id' }] }),
    ],
    [() => shortLived(), () => longLived(), () => new Error('network')],
  ];
  for (const handlers of steps) {
    const store = igStore();
    const log = logger();
    const { started, out } = await finish(store, scriptedFetcher(...handlers), {
      log,
    });
    assert.equal(out.result, 'failed');
    assert.equal(
      (await store.getConnectionSummary('w1', started.connectionId)).status,
      'failed',
    );
    assert.equal(
      [...store.connections.values()].filter((c) => c.status === 'active')
        .length,
      0,
    );
    for (const line of log.lines)
      for (const secret of ['igsecret', 'short-1', 'long-1', 'the-code'])
        assert.ok(!line.includes(secret), line);
  }
});

async function connected(store, { expiresIn, now = Date.now() }) {
  const { id } = await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'instagram',
    integration: 'instagram',
    label: 'shop',
    accountRef: '1789',
    scopes: ['instagram_business_basic'],
    tokens: {
      accessToken: 'old-long',
      expiresAt: new Date(now + expiresIn).toISOString(),
    },
  });
  return id;
}
const refresh = (store, id, fetcher, { now, log } = {}) =>
  store.getConnection('w1', id).then((connection) =>
    createTokenRefresher().freshAccessToken({
      store,
      env,
      workspaceId: 'w1',
      connection,
      fetcher,
      now,
      log,
    }),
  );

test('an Instagram token within 30 days of expiry is refreshed with itself', async () => {
  const store = igStore();
  const id = await connected(store, { expiresIn: 20 * DAY });
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      access_token: 'new-long',
      token_type: 'bearer',
      expires_in: 5184000,
    }),
  );
  assert.deepEqual(await refresh(store, id, fetcher), {
    accessToken: 'new-long',
  });
  const url = new URL(fetcher.calls[0].url);
  assert.equal(
    url.origin + url.pathname,
    'https://graph.instagram.com/refresh_access_token',
  );
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    grant_type: 'ig_refresh_token',
    access_token: 'old-long',
  });
  const row = await store.getConnection('w1', id);
  assert.equal(row.tokens.accessToken, 'new-long');
  assert.equal('refreshToken' in row.tokens, false);
  assert.ok(Date.parse(row.tokens.expiresAt) > Date.now() + 59 * DAY);

  const idle = scriptedFetcher(() => jsonResponse({}));
  const fresh = igStore();
  const kept = await connected(fresh, { expiresIn: 40 * DAY });
  assert.deepEqual(await refresh(fresh, kept, idle), {
    accessToken: 'old-long',
  });
  assert.equal(idle.calls.length, 0);
});

test('a failed early refresh still uses the stored token', async () => {
  for (const failure of [
    () => jsonResponse({}, 500),
    () => new Error('network'),
  ]) {
    const store = igStore();
    const id = await connected(store, { expiresIn: 20 * DAY });
    assert.deepEqual(
      await refresh(store, id, scriptedFetcher(failure), { log: logger() }),
      { accessToken: 'old-long' },
    );
    const row = await store.getConnection('w1', id);
    assert.deepEqual(
      [row.status, row.tokens.accessToken],
      ['active', 'old-long'],
    );
  }
  const store = igStore();
  const id = await connected(store, { expiresIn: 30_000 });
  assert.deepEqual(
    await refresh(
      store,
      id,
      scriptedFetcher(() => jsonResponse({}, 500)),
      { log: logger() },
    ),
    { error: 'provider_unavailable' },
  );
});

test('Meta code 190 on refresh marks the connection needs_reauth at once', async () => {
  const store = igStore();
  const id = await connected(store, { expiresIn: 20 * DAY });
  const fetcher = scriptedFetcher(() =>
    jsonResponse(
      {
        error: {
          message: 'Error validating access token',
          type: 'OAuthException',
          code: 190,
        },
      },
      400,
    ),
  );
  assert.deepEqual(await refresh(store, id, fetcher, { log: logger() }), {
    error: 'connection_expired',
  });
  const row = await store.getConnection('w1', id);
  assert.deepEqual(
    [row.status, row.last_error_code],
    ['needs_reauth', 'invalid_grant'],
  );
  assert.deepEqual(
    store.audit.map((event) => event.action),
    ['connection.reauth_required'],
  );
});

test('disconnecting or refusing an Instagram connection calls no provider', async () => {
  const fetcher = scriptedFetcher(() => jsonResponse({}));
  await revokeAtProvider({
    provider: 'instagram',
    tokens: { accessToken: 'long-1', expiresAt: new Date().toISOString() },
    fetcher,
  });
  assert.equal(fetcher.calls.length, 0);

  const store = igStore({ maxConnections: 1 });
  const started = await begin(store);
  store.connections.set('filled', {
    id: 'filled',
    workspaceId: 'w1',
    userId: '',
    provider: 'instagram',
    label: 'filled',
    accountRef: '1',
    scopes: [],
    tokens: {
      accessToken: 'a',
      expiresAt: new Date(Date.now() + DAY).toISOString(),
    },
    status: 'active',
    status_reason: null,
    expires_at: null,
    last_error_code: null,
    token_version: 0,
    oauth_app: null,
    oauth_client_id: null,
    created_at: new Date().toISOString(),
  });
  const refused = scriptedFetcher(
    () => shortLived(),
    () => longLived(),
    () => me(),
    () => jsonResponse({}),
  );
  const out = await completeAuthorization({
    store,
    env,
    code: 'c',
    state: new URL(started.authorizeUrl).searchParams.get('state'),
    fetcher: refused,
  });
  assert.equal(out.result, 'connection_limit_reached');
  assert.equal(refused.calls.length, 3);
});

test('a 190 on refresh after another caller already saved a new token uses that token and marks nothing', async () => {
  const store = igStore();
  const id = await connected(store, { expiresIn: 20 * DAY });
  const stale = await store.getConnection('w1', id);
  await store.saveRefreshedTokens('w1', id, stale.token_version, {
    accessToken: 'winner-long',
    expiresAt: new Date(Date.now() + 59 * DAY).toISOString(),
  });
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ error: { code: 190 } }, 400),
  );
  const result = await createTokenRefresher().freshAccessToken({
    store,
    env,
    workspaceId: 'w1',
    connection: stale,
    fetcher,
    log: logger(),
  });
  assert.deepEqual(result, { accessToken: 'winner-long' });
  const row = await store.getConnection('w1', id);
  assert.equal(row.status, 'active');
  assert.deepEqual(store.audit, []);
});
