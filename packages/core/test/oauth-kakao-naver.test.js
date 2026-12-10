import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startAuthorization,
  completeAuthorization,
  createTokenRefresher,
  disconnectConnection,
} from '../src/oauth/flow.js';
import { fakeStore, scriptedFetcher, jsonResponse } from './oauth-helpers.js';

// Kakao Login and Naver Login (#33): plain OAuth without PKCE, client_secret in the form, the account from each provider's user API.
const env = { GORI_PUBLIC_URL: 'https://gori.example' };
const KAKAO_APP = {
  provider: 'kakao',
  clientId: 'kid',
  clientSecret: 'ksecret',
  scopes: ['profile_nickname', 'talk_calendar'],
  enabled: true,
};
const NAVER_APP = {
  provider: 'naver',
  clientId: 'nid',
  clientSecret: 'nsecret',
  scopes: [],
  enabled: true,
};
const APPS = { kakao: KAKAO_APP, naver: NAVER_APP };
const HOUR = 60 * 60 * 1000;
const form = (init) =>
  Object.fromEntries(new URLSearchParams(String(init.body)));
const logger = () => {
  const lines = [];
  const log = (line) => lines.push(String(line));
  log.lines = lines;
  return log;
};
const stateOf = (url) => new URL(url).searchParams.get('state');
const raw = (text) =>
  new Response(text, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const KAKAO_ME =
  '{"id":9007199254740993,"kakao_account":{"profile":{"nickname":"민지"}}}';
const NAVER_ME =
  '{"resultcode":"00","message":"success","response":{"id":"AbC-x_1","nickname":"jun"}}';
const kakaoToken = (extra = {}) =>
  jsonResponse({
    token_type: 'bearer',
    access_token: 'k-acc',
    refresh_token: 'k-ref',
    expires_in: 21599,
    refresh_token_expires_in: 5183999,
    scope: 'profile_nickname talk_calendar',
    ...extra,
  });
const naverToken = (extra = {}) =>
  jsonResponse({
    access_token: 'n-acc',
    refresh_token: 'n-ref',
    token_type: 'bearer',
    expires_in: '3600',
    ...extra,
  });

const finish = async (provider, fetcher, extra = {}) => {
  const store = fakeStore({ app: APPS[provider] });
  const started = await startAuthorization({
    store,
    env,
    workspaceId: 'w1',
    provider,
  });
  const state = stateOf(started.authorizeUrl);
  const out = await completeAuthorization({
    store,
    env,
    code: 'the-code',
    state,
    fetcher,
    ...extra,
  });
  return { store, started, state, out };
};

test('a Kakao authorize URL joins scopes with commas and carries no PKCE', async () => {
  const store = fakeStore({ app: KAKAO_APP });
  const url = new URL(
    (
      await startAuthorization({
        store,
        env,
        workspaceId: 'w1',
        provider: 'kakao',
      })
    ).authorizeUrl,
  );
  assert.equal(
    url.origin + url.pathname,
    'https://kauth.kakao.com/oauth/authorize',
  );
  assert.equal(url.searchParams.get('scope'), 'profile_nickname,talk_calendar');
  assert.equal(url.searchParams.get('client_id'), 'kid');
  assert.equal(url.searchParams.has('code_challenge'), false);
});

test('a Naver authorize URL has no scope and no PKCE', async () => {
  const store = fakeStore({ app: NAVER_APP });
  const url = new URL(
    (
      await startAuthorization({
        store,
        env,
        workspaceId: 'w1',
        provider: 'naver',
      })
    ).authorizeUrl,
  );
  assert.equal(
    url.origin + url.pathname,
    'https://nid.naver.com/oauth2.0/authorize',
  );
  assert.equal(url.searchParams.has('scope'), false);
  assert.equal(url.searchParams.has('code_challenge'), false);
  assert.ok(url.searchParams.get('state'));
});

test('a Kakao callback reads the id digits from the text and the nickname as the label', async () => {
  const fetcher = scriptedFetcher(
    () => kakaoToken(),
    () => raw(KAKAO_ME),
  );
  const { store, out } = await finish('kakao', fetcher);
  assert.equal(out.result, 'connected');
  const [exchange, me] = fetcher.calls;
  assert.equal(exchange.url, 'https://kauth.kakao.com/oauth/token');
  assert.deepEqual(form(exchange.init), {
    grant_type: 'authorization_code',
    code: 'the-code',
    redirect_uri: 'https://gori.example/v1/oauth/callback',
    client_id: 'kid',
    client_secret: 'ksecret',
  });
  assert.equal(me.url, 'https://kapi.kakao.com/v2/user/me');
  assert.equal(me.init.headers.Authorization, 'Bearer k-acc');
  for (const call of fetcher.calls) assert.equal(call.init.redirect, 'error');
  const [conn] = [...store.connections.values()];
  assert.deepEqual(
    [conn.accountRef, conn.label, conn.status, conn.scopes],
    [
      '9007199254740993',
      '민지',
      'active',
      ['profile_nickname', 'talk_calendar'],
    ],
  );
  assert.deepEqual(
    [conn.tokens.accessToken, conn.tokens.refreshToken],
    ['k-acc', 'k-ref'],
  );
});

test('a Naver callback sends the state on the exchange and reads response.id', async () => {
  const fetcher = scriptedFetcher(
    () => naverToken(),
    () => raw(NAVER_ME),
  );
  const { store, state, out } = await finish('naver', fetcher);
  assert.equal(out.result, 'connected');
  const [exchange, me] = fetcher.calls;
  assert.equal(exchange.url, 'https://nid.naver.com/oauth2.0/token');
  assert.deepEqual(form(exchange.init), {
    grant_type: 'authorization_code',
    code: 'the-code',
    redirect_uri: 'https://gori.example/v1/oauth/callback',
    state,
    client_id: 'nid',
    client_secret: 'nsecret',
  });
  assert.equal(me.url, 'https://openapi.naver.com/v1/nid/me');
  assert.equal(me.init.headers.Authorization, 'Bearer n-acc');
  const [conn] = [...store.connections.values()];
  assert.deepEqual(
    [conn.accountRef, conn.label, conn.status, conn.scopes],
    ['AbC-x_1', 'jun', 'active', []],
  );
});

test('a Naver profile without a nickname is labelled with the email', async () => {
  const fetcher = scriptedFetcher(
    () => naverToken(),
    () =>
      raw('{"resultcode":"00","response":{"id":"Z9","email":"jun@naver.com"}}'),
  );
  const { store, out } = await finish('naver', fetcher);
  assert.equal(out.result, 'connected');
  assert.equal([...store.connections.values()][0].label, 'jun@naver.com');
});

test('a callback whose profile has no id fails the flow and logs no secret', async () => {
  const cases = [
    [
      'naver',
      naverToken,
      '{"resultcode":"024","message":"Authentication failed"}',
    ],
    ['naver', naverToken, '{"resultcode":"00","response":{"nickname":"jun"}}'],
    ['kakao', kakaoToken, '{"kakao_account":{"profile":{"nickname":"민지"}}}'],
  ];
  for (const [provider, token, body] of cases) {
    const log = logger();
    const { store, started, out } = await finish(
      provider,
      scriptedFetcher(
        () => token(),
        () => raw(body),
      ),
      { log },
    );
    assert.equal(out.result, 'failed');
    const row = await store.getConnectionSummary('w1', started.connectionId);
    assert.deepEqual(
      [row.status, row.status_reason],
      ['failed', 'exchange_failed'],
    );
    for (const line of log.lines)
      for (const secret of ['ksecret', 'nsecret', 'k-acc', 'n-acc', 'the-code'])
        assert.ok(!line.includes(secret), line);
  }
});

// ---- refresh --------------------------------------------------------------------------------------------------------------------------
async function connected(
  store,
  provider,
  {
    expiresIn = -10,
    accountRef = 'acct',
    workspaceId = 'w1',
    tokens = {},
  } = {},
) {
  const { id } = await store.upsertConnection({
    workspaceId,
    provider,
    integration: provider,
    label: 'me',
    accountRef,
    scopes: [],
    tokens: {
      accessToken: 'old-acc',
      refreshToken: 'old-ref',
      expiresAt: new Date(Date.now() + expiresIn).toISOString(),
      ...tokens,
    },
  });
  return id;
}
const refresh = (store, id, fetcher) =>
  store.getConnection('w1', id).then((connection) =>
    createTokenRefresher().freshAccessToken({
      store,
      workspaceId: 'w1',
      connection,
      fetcher,
      log: logger(),
    }),
  );

test('a refresh without a new refresh_token keeps the stored one', async () => {
  for (const [provider, url] of [
    ['kakao', 'https://kauth.kakao.com/oauth/token'],
    ['naver', 'https://nid.naver.com/oauth2.0/token'],
  ]) {
    const store = fakeStore({ app: APPS[provider] });
    const id = await connected(store, provider);
    const fetcher = scriptedFetcher(() =>
      jsonResponse({
        access_token: 'new-acc',
        token_type: 'bearer',
        expires_in: 3600,
      }),
    );
    assert.deepEqual(await refresh(store, id, fetcher), {
      accessToken: 'new-acc',
    });
    assert.equal(fetcher.calls[0].url, url);
    assert.deepEqual(form(fetcher.calls[0].init), {
      grant_type: 'refresh_token',
      refresh_token: 'old-ref',
      client_id: APPS[provider].clientId,
      client_secret: APPS[provider].clientSecret,
    });
    const row = await store.getConnection('w1', id);
    assert.deepEqual(
      [row.tokens.accessToken, row.tokens.refreshToken],
      ['new-acc', 'old-ref'],
    );
  }
});

test('a rejected refresh marks needs_reauth: Kakao 400 invalid_grant, Naver invalid_grant at HTTP 200', async () => {
  for (const [provider, answer] of [
    [
      'kakao',
      () => jsonResponse({ error: 'invalid_grant', error_code: 'KOE322' }, 400),
    ],
    [
      'naver',
      () =>
        jsonResponse({ error: 'invalid_grant', error_description: 'expired' }),
    ],
  ]) {
    const store = fakeStore({ app: APPS[provider] });
    const id = await connected(store, provider);
    assert.deepEqual(
      await refresh(store, id, scriptedFetcher(answer)),
      { error: 'connection_expired' },
      provider,
    );
    const row = await store.getConnection('w1', id);
    assert.deepEqual(
      [row.status, row.last_error_code],
      ['needs_reauth', 'invalid_grant'],
    );
  }
});

test('a Naver refresh answered 500 is provider_unavailable and marks nothing', async () => {
  const store = fakeStore({ app: NAVER_APP });
  const id = await connected(store, 'naver');
  assert.deepEqual(
    await refresh(
      store,
      id,
      scriptedFetcher(() => jsonResponse({ error: 'server_error' }, 500)),
    ),
    { error: 'provider_unavailable' },
  );
  const row = await store.getConnection('w1', id);
  assert.deepEqual([row.status, row.tokens.accessToken], ['active', 'old-acc']);
  assert.deepEqual(store.audit, []);
});

// ---- disconnect -----------------------------------------------------------------------------------------------------------------------
const disconnect = async (store, id, fetcher) => {
  let deleted = false;
  assert.equal(
    await disconnectConnection({
      store,
      workspaceId: 'w1',
      connectionId: id,
      fetcher,
      deleteRow: async () => {
        deleted = true;
        await store.deleteConnection('w1', id);
      },
    }),
    true,
  );
  assert.ok(deleted);
};

test('disconnecting Kakao unlinks with the access token', async () => {
  const store = fakeStore({ app: KAKAO_APP });
  const id = await connected(store, 'kakao', { expiresIn: HOUR });
  const fetcher = scriptedFetcher(() => jsonResponse({ id: 1 }));
  await disconnect(store, id, fetcher);
  assert.equal(fetcher.calls.length, 1);
  const [unlink] = fetcher.calls;
  assert.equal(unlink.url, 'https://kapi.kakao.com/v1/user/unlink');
  assert.equal(unlink.init.method, 'POST');
  assert.equal(unlink.init.headers.Authorization, 'Bearer old-acc');
  assert.equal(unlink.init.redirect, 'error');
});

test('disconnecting Kakao with an expired access token refreshes first, without saving', async () => {
  const store = fakeStore({ app: KAKAO_APP });
  const id = await connected(store, 'kakao');
  const fetcher = scriptedFetcher(
    () => jsonResponse({ access_token: 'fresh-acc', expires_in: 21599 }),
    () => jsonResponse({ id: 1 }),
  );
  await disconnect(store, id, fetcher);
  const [refreshCall, unlink] = fetcher.calls;
  assert.equal(refreshCall.url, 'https://kauth.kakao.com/oauth/token');
  assert.deepEqual(form(refreshCall.init), {
    grant_type: 'refresh_token',
    refresh_token: 'old-ref',
    client_id: 'kid',
    client_secret: 'ksecret',
  });
  assert.equal(unlink.url, 'https://kapi.kakao.com/v1/user/unlink');
  assert.equal(unlink.init.headers.Authorization, 'Bearer fresh-acc');
});

test('disconnecting Kakao when the refresh fails sends no unlink and still deletes', async () => {
  for (const failure of [
    () => jsonResponse({ error: 'invalid_grant' }, 400),
    () => new Error('network'),
  ]) {
    const store = fakeStore({ app: KAKAO_APP });
    const id = await connected(store, 'kakao');
    const fetcher = scriptedFetcher(failure, () => jsonResponse({ id: 1 }));
    await disconnect(store, id, fetcher);
    assert.equal(fetcher.calls.length, 1);
    assert.equal(store.connections.has(id), false);
  }
});

test('disconnecting Naver revokes the refresh token with the client credentials', async () => {
  const store = fakeStore({ app: NAVER_APP });
  const id = await connected(store, 'naver', { expiresIn: HOUR });
  const fetcher = scriptedFetcher(() => new Response('', { status: 200 }));
  await disconnect(store, id, fetcher);
  assert.equal(fetcher.calls.length, 1);
  const [revoke] = fetcher.calls;
  assert.equal(revoke.url, 'https://nid.naver.com/oauth2.0/revoke');
  assert.equal(revoke.init.method, 'POST');
  assert.deepEqual(form(revoke.init), {
    client_id: 'nid',
    client_secret: 'nsecret',
    token: 'old-ref',
    token_type_hint: 'refresh_token',
  });
});

test('disconnecting while another connection uses the same account calls no provider', async () => {
  for (const provider of ['kakao', 'naver']) {
    const store = fakeStore({ app: APPS[provider] });
    const id = await connected(store, provider, {
      expiresIn: HOUR,
      accountRef: 'shared',
    });
    await connected(store, provider, {
      expiresIn: HOUR,
      accountRef: 'shared',
      workspaceId: 'w2',
    });
    const fetcher = scriptedFetcher(() => jsonResponse({}));
    await disconnect(store, id, fetcher);
    assert.equal(fetcher.calls.length, 0, provider);
  }
});

test('a Kakao or Naver connection whose app is gone is deleted without a provider call', async () => {
  for (const provider of ['kakao', 'naver']) {
    const store = fakeStore({ app: APPS[provider] });
    const id = await connected(store, provider, { expiresIn: HOUR });
    store.apps.delete(provider);
    const fetcher = scriptedFetcher(() => jsonResponse({}));
    await disconnect(store, id, fetcher);
    assert.equal(fetcher.calls.length, 0, provider);
  }
});

test('a Kakao sign-in refused at the connection limit unlinks the new grant', async () => {
  const store = fakeStore({ app: KAKAO_APP, maxConnections: 1 });
  const started = await startAuthorization({
    store,
    env,
    workspaceId: 'w1',
    provider: 'kakao',
  });
  await connected(store, 'kakao', { expiresIn: HOUR, accountRef: 'other' });
  const fetcher = scriptedFetcher(
    () => kakaoToken(),
    () => raw(KAKAO_ME),
    () => jsonResponse({ id: 1 }),
  );
  const out = await completeAuthorization({
    store,
    env,
    code: 'c',
    state: stateOf(started.authorizeUrl),
    fetcher,
  });
  assert.equal(out.result, 'connection_limit_reached');
  assert.equal(fetcher.calls.length, 3);
  assert.equal(fetcher.calls[2].url, 'https://kapi.kakao.com/v1/user/unlink');
  assert.equal(fetcher.calls[2].init.headers.Authorization, 'Bearer k-acc');
});

test('without a token scope the connection saves the requested scopes', async () => {
  const { store } = await finish(
    'naver',
    scriptedFetcher(
      () => naverToken(),
      () => raw(NAVER_ME),
    ),
  );
  const [conn] = [...store.connections.values()];
  assert.deepEqual([conn.integration, conn.scopes], ['naver', []]);
  // Kakao asked for less than its app allows: the saved scopes are what was asked for, not the app's list.
  const kakao = fakeStore({
    app: {
      ...KAKAO_APP,
      scopes: ['profile_nickname', 'talk_calendar', 'talk_message'],
    },
  });
  const started = await startAuthorization({
    store: kakao,
    env,
    workspaceId: 'w1',
    provider: 'kakao',
    scopes: ['talk_calendar'],
  });
  assert.equal(
    new URL(started.authorizeUrl).searchParams.get('scope'),
    'profile_nickname,talk_calendar',
  );
  await completeAuthorization({
    store: kakao,
    env,
    code: 'c',
    state: stateOf(started.authorizeUrl),
    fetcher: scriptedFetcher(
      () => kakaoToken({ scope: undefined }),
      () => raw(KAKAO_ME),
    ),
  });
  const row = await kakao.getConnection('w1', started.connectionId);
  assert.deepEqual(
    [row.status, row.integration, row.scopes],
    ['active', 'kakao', ['profile_nickname', 'talk_calendar']],
  );
});
