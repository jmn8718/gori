import test from 'node:test';
import assert from 'node:assert/strict';
import { oauthProviders, parseScopes } from '../src/oauth/providers.js';
import { OAuthError } from '../src/oauth/errors.js';
import {
  redirectUri,
  startAuthorization,
  completeAuthorization,
  createTokenRefresher,
  revokeAtProvider,
  disconnectConnection,
} from '../src/oauth/flow.js';
import {
  GMAIL,
  GOOGLE_APP,
  fakeStore,
  scriptedFetcher,
  jsonResponse,
} from './oauth-helpers.js';

const env = { GORI_PUBLIC_URL: 'https://gori.example' };
const stateOf = (url) => new URL(url).searchParams.get('state');
const tokenResponse = (extra = {}) =>
  jsonResponse({
    access_token: 'acc-1',
    refresh_token: 'ref-1',
    expires_in: 3600,
    scope: `openid email ${GMAIL}`,
    ...extra,
  });
const userinfo = (email = 'me@example.com') =>
  jsonResponse({ email, sub: '123' });
const form = (init) =>
  Object.fromEntries(new URLSearchParams(String(init.body)));
const start = async (store, extra = {}) =>
  (
    await startAuthorization({
      store,
      env,
      workspaceId: 'w1',
      provider: 'gmail',
      ...extra,
    })
  ).authorizeUrl;
const logger = () => {
  const lines = [];
  const log = (line) => lines.push(String(line));
  log.lines = lines;
  return log;
};

test('parseScopes rejects scopes outside the allowed list and adds the baseline', () => {
  assert.deepEqual(parseScopes('google', [GMAIL]), ['openid', 'email', GMAIL]);
  assert.deepEqual(parseScopes('google', []), ['openid', 'email']);
  assert.throws(
    () => parseScopes('google', ['https://mail.google.com/']),
    /mail\.google\.com/,
  );
  assert.throws(() => parseScopes('nope', []), /Unknown provider/);
});

test('the registry only holds https endpoints', () => {
  for (const provider of Object.values(oauthProviders)) {
    for (const key of ['authUrl', 'tokenUrl'])
      assert.match(provider[key], /^https:\/\//);
    for (const key of ['revokeUrl', 'userinfoUrl'])
      if (provider[key] !== undefined)
        assert.match(provider[key], /^https:\/\//);
  }
});

test("parseScopes adds each provider's own base scopes", () => {
  assert.deepEqual(
    parseScopes('instagram', ['instagram_business_manage_insights']),
    ['instagram_business_basic', 'instagram_business_manage_insights'],
  );
  assert.deepEqual(parseScopes('instagram', []), ['instagram_business_basic']);
  assert.throws(() => parseScopes('instagram', ['openid']), /openid/);
});

test('an Instagram authorize URL joins scopes with commas and carries no PKCE', async () => {
  const store = fakeStore({
    app: {
      provider: 'instagram',
      clientId: 'igid',
      clientSecret: 'igsecret',
      scopes: [
        'instagram_business_basic',
        'instagram_business_manage_comments',
      ],
      enabled: true,
    },
  });
  const url = new URL(
    (
      await startAuthorization({
        store,
        env,
        workspaceId: 'w1',
        provider: 'instagram',
      })
    ).authorizeUrl,
  );
  assert.equal(
    url.origin + url.pathname,
    'https://www.instagram.com/oauth/authorize',
  );
  const q = url.searchParams;
  assert.equal(
    q.get('scope'),
    'instagram_business_basic,instagram_business_manage_comments',
  );
  assert.equal(q.get('client_id'), 'igid');
  assert.equal(q.get('response_type'), 'code');
  assert.ok(q.get('state').length >= 43);
  assert.equal(q.has('code_challenge'), false);
  assert.equal(q.has('code_challenge_method'), false);
});

test('redirectUri needs a public http(s) origin without a path', () => {
  assert.equal(
    redirectUri({ GORI_PUBLIC_URL: 'https://gori.example/' }),
    'https://gori.example/v1/oauth/callback',
  );
  assert.equal(
    redirectUri({ GORI_PUBLIC_URL: 'http://localhost:3000' }),
    'http://localhost:3000/v1/oauth/callback',
  );
  for (const bad of [undefined, '', 'ftp://x', 'https://x/path', 'nonsense'])
    assert.equal(redirectUri({ GORI_PUBLIC_URL: bad }), null);
});

test('start builds a PKCE authorize URL and stores only the hash of the state', async () => {
  const store = fakeStore();
  const url = new URL(await start(store, { label: 'work' }));
  assert.equal(url.origin + url.pathname, oauthProviders.google.authUrl);
  const q = url.searchParams;
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('redirect_uri'), 'https://gori.example/v1/oauth/callback');
  assert.equal(q.get('access_type'), 'offline');
  assert.equal(q.get('prompt'), 'consent');
  assert.equal(q.get('client_id'), 'cid');
  assert.equal(q.get('scope'), `openid email ${GMAIL}`);
  assert.ok(q.get('state').length >= 43);
  assert.ok(!url.href.includes('csecret'));
  const [hash, row] = [...store.states.entries()][0];
  assert.notEqual(hash, q.get('state'));
  assert.equal(hash.length, 64);
  assert.equal(row.label, 'work');
  assert.notEqual(q.get('code_challenge'), row.verifier);
  assert.ok(
    Date.parse(row.expiresAt) - Date.now() <= 10 * 60 * 1000 &&
      Date.parse(row.expiresAt) > Date.now(),
  );
});

test('start fails closed without a public URL, an enabled provider or a known provider', async () => {
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore(),
        env: {},
        workspaceId: 'w1',
        provider: 'gmail',
      }),
    { name: 'OAuthError', code: 'oauth_not_configured' },
  );
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore({ app: null }),
        env,
        workspaceId: 'w1',
        provider: 'gmail',
      }),
    { code: 'provider_disabled' },
  );
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore({ app: { ...GOOGLE_APP, enabled: false } }),
        env,
        workspaceId: 'w1',
        provider: 'gmail',
      }),
    { code: 'provider_disabled' },
  );
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore(),
        env,
        workspaceId: 'w1',
        provider: 'nope',
      }),
    { code: 'invalid_input' },
  );
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore(),
        env,
        workspaceId: 'w1',
        provider: 'gmail',
        label: 5,
      }),
    OAuthError,
  );
});

test('callback happy path exchanges the code with PKCE, labels the connection with the email and audits it', async () => {
  const store = fakeStore();
  const state = stateOf(await start(store));
  const verifier = [...store.states.values()][0].verifier;
  const fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo(),
  );
  const out = await completeAuthorization({
    store,
    env,
    code: 'the-code',
    state,
    fetcher,
    log: logger(),
  });
  assert.deepEqual(out, {
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    result: 'connected',
    source: 'api',
  });
  const body = form(fetcher.calls[0].init);
  assert.deepEqual(body, {
    grant_type: 'authorization_code',
    code: 'the-code',
    redirect_uri: 'https://gori.example/v1/oauth/callback',
    client_id: 'cid',
    client_secret: 'csecret',
    code_verifier: verifier,
  });
  assert.equal(fetcher.calls[0].init.redirect, 'error');
  assert.equal(fetcher.calls[1].init.headers.Authorization, 'Bearer acc-1');
  const [conn] = [...store.connections.values()];
  assert.deepEqual(
    [conn.workspaceId, conn.label, conn.accountRef, conn.scopes],
    ['w1', 'me@example.com', 'me@example.com', ['openid', 'email', GMAIL]],
  );
  assert.equal(conn.tokens.refreshToken, 'ref-1');
  assert.ok(Date.parse(conn.tokens.expiresAt) > Date.now());
  assert.deepEqual(
    store.audit.map((e) => [e.action, e.actor, e.workspaceId, e.details]),
    [
      [
        'connection.create',
        'oauth',
        'w1',
        {
          provider: 'google',
          integration: 'gmail',
          label: 'me@example.com',
          user_id: '',
        },
      ],
    ],
  );
  assert.deepEqual(
    store.webhooks.map((e) => [e.workspaceId, e.type, e.payload.data]),
    [
      [
        'w1',
        'connection.activated',
        {
          workspace_id: 'w1',
          connection_id: conn.id,
          provider: 'google',
          integration: 'gmail',
          user_id: '',
          label: 'me@example.com',
          status: 'active',
        },
      ],
    ],
  );
  assert.equal(JSON.stringify(store.webhooks).includes('acc-1'), false);
});

test('callback honours the label asked for at start and reports a reconnect', async () => {
  const store = fakeStore();
  const run = async (label) =>
    completeAuthorization({
      store,
      env,
      code: 'c',
      state: stateOf(await start(store, { label })),
      fetcher: scriptedFetcher(
        () => tokenResponse(),
        () => userinfo(),
      ),
    });
  assert.equal((await run('work')).result, 'connected');
  assert.equal([...store.connections.values()][0].label, 'work');
  assert.equal((await run('other')).result, 'reconnected');
  assert.equal(store.connections.size, 1);
  assert.equal(store.audit.at(-1).action, 'connection.reconnect');
  assert.deepEqual(
    store.webhooks.map((e) => e.type),
    ['connection.activated', 'connection.activated'],
  );
});

test('callback rejects replayed, expired, unknown and tampered state without calling the provider', async () => {
  const store = fakeStore();
  const state = stateOf(await start(store));
  const fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo(),
  );
  assert.equal(
    (await completeAuthorization({ store, env, code: 'c', state, fetcher }))
      .result,
    'connected',
  );
  const replay = await completeAuthorization({
    store,
    env,
    code: 'c',
    state,
    fetcher,
  });
  assert.deepEqual(replay, { workspaceId: null, result: 'invalid_state' });
  const second = stateOf(await start(store));
  assert.equal(
    (
      await completeAuthorization({
        store,
        env,
        code: 'c',
        state: `${second}x`,
        fetcher,
      })
    ).result,
    'invalid_state',
  );
  const [, row] = [...store.states.entries()][0];
  row.expiresAt = '2000-01-01T00:00:00.000Z';
  assert.equal(
    (
      await completeAuthorization({
        store,
        env,
        code: 'c',
        state: second,
        fetcher,
      })
    ).result,
    'invalid_state',
  );
  for (const bad of [undefined, null, '', 42])
    assert.equal(
      (
        await completeAuthorization({
          store,
          env,
          code: 'c',
          state: bad,
          fetcher,
        })
      ).result,
      'invalid_state',
    );
  assert.equal(
    fetcher.calls.length,
    2,
    'only the first, valid callback reached the provider',
  );
});

test('callback attaches only to the workspace bound to the state', async () => {
  const store = fakeStore();
  const stateA = stateOf(
    await startAuthorization({
      store,
      env,
      workspaceId: 'ws-a',
      provider: 'gmail',
    }).then((r) => r.authorizeUrl),
  );
  const fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo(),
  );
  const out = await completeAuthorization({
    store,
    env,
    code: 'c',
    state: stateA,
    workspaceId: 'ws-b',
    fetcher,
  });
  assert.equal(out.workspaceId, 'ws-a');
  assert.deepEqual(
    [...store.connections.values()].map((c) => c.workspaceId),
    ['ws-a'],
  );
});

test('callback maps every provider failure to failed, connects nothing and leaks nothing', async () => {
  const failures = [
    () =>
      jsonResponse(
        { error: 'invalid_grant', error_description: 'SECRET-BODY' },
        400,
      ),
    () => new Response('SECRET-BODY', { status: 500 }),
    () => new TypeError('SECRET-BODY network down'),
    () => new DOMException('SECRET-BODY', 'TimeoutError'),
    () => tokenResponse({ refresh_token: undefined }),
    () => tokenResponse({ access_token: undefined }),
  ];
  for (const failure of failures) {
    const store = fakeStore();
    const log = logger();
    const state = stateOf(await start(store));
    const verifier = [...store.states.values()][0].verifier;
    const out = await completeAuthorization({
      store,
      env,
      code: 'auth-code-123',
      state,
      fetcher: scriptedFetcher(failure, () => userinfo()),
      log,
    });
    assert.deepEqual(out, {
      workspaceId: 'w1',
      provider: 'google',
      integration: 'gmail',
      result: 'failed',
      source: 'api',
    });
    // The pending row is kept as failed (an app polls it); it holds no account and no tokens.
    assert.deepEqual(
      [...store.connections.values()].map((c) => [
        c.status,
        c.status_reason,
        c.accountRef,
        c.tokens,
      ]),
      [['failed', 'exchange_failed', null, null]],
    );
    const everything = JSON.stringify([
      log.lines,
      store.audit,
      [...store.connections.values()],
    ]);
    for (const secret of [
      'SECRET-BODY',
      'auth-code-123',
      'csecret',
      verifier,
      state,
    ])
      assert.ok(!everything.includes(secret), `leaked ${secret}`);
  }
  const store = fakeStore();
  const state = stateOf(await start(store));
  assert.equal(
    (
      await completeAuthorization({
        store,
        env,
        code: 'c',
        state,
        fetcher: scriptedFetcher(
          () => tokenResponse(),
          () => jsonResponse({}, 200),
        ),
      })
    ).result,
    'failed',
  );
});

test('callback with error=access_denied consumes the state and returns denied', async () => {
  const store = fakeStore();
  const state = stateOf(await start(store));
  const fetcher = scriptedFetcher(() => tokenResponse());
  assert.deepEqual(
    await completeAuthorization({
      store,
      env,
      error: 'access_denied',
      state,
      fetcher,
    }),
    {
      workspaceId: 'w1',
      provider: 'google',
      integration: 'gmail',
      result: 'denied',
      source: 'api',
    },
  );
  assert.equal(fetcher.calls.length, 0);
  assert.equal(store.states.size, 0);
});

// ---- token refresh -------------------------------------------------------------------------------------------------------------------
async function connected(store, { expiresIn = 3600, now = Date.now() } = {}) {
  const { id } = await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'me@example.com',
    scopes: ['openid', 'email', GMAIL],
    tokens: {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: new Date(now + expiresIn * 1000).toISOString(),
    },
  });
  return id;
}
const refresh = (
  store,
  id,
  fetcher,
  { refresher = createTokenRefresher(), now, log } = {},
) =>
  store.getConnection('w1', id).then((connection) =>
    refresher.freshAccessToken({
      store,
      env,
      workspaceId: 'w1',
      connection,
      fetcher,
      now,
      log,
    }),
  );

test('a valid access token is reused and one close to expiry is refreshed', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: 3600 });
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ access_token: 'new-access', expires_in: 3600 }),
  );
  assert.deepEqual(await refresh(store, id, fetcher), {
    accessToken: 'old-access',
  });
  assert.equal(fetcher.calls.length, 0);
  assert.deepEqual(
    await refresh(store, id, fetcher, {
      now: Date.now() + 3600 * 1000 - 30_000,
    }),
    { accessToken: 'new-access' },
  );
  assert.deepEqual(form(fetcher.calls[0].init), {
    grant_type: 'refresh_token',
    refresh_token: 'old-refresh',
    client_id: 'cid',
    client_secret: 'csecret',
  });
  const row = await store.getConnection('w1', id);
  assert.equal(
    row.tokens.refreshToken,
    'old-refresh',
    'a response without a new refresh token keeps the old one',
  );
  assert.equal(row.token_version, 1);
});

test('parallel callers refresh once in one process', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  const fetcher = scriptedFetcher(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return jsonResponse({ access_token: 'new-access', expires_in: 3600 });
  });
  const refresher = createTokenRefresher();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => refresh(store, id, fetcher, { refresher })),
  );
  assert.equal(fetcher.calls.length, 1);
  assert.deepEqual(results, Array(5).fill({ accessToken: 'new-access' }));
  assert.equal((await store.getConnection('w1', id)).token_version, 1);
});

test('two processes racing: the loser uses the winner tokens and a rotated refresh token is not lost', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  const answer = (n) =>
    scriptedFetcher(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return jsonResponse({
        access_token: `access-${n}`,
        refresh_token: `refresh-${n}`,
        expires_in: 3600,
      });
    });
  const snapshot = await store.getConnection('w1', id);
  const run = (n, fetcher) =>
    createTokenRefresher().freshAccessToken({
      store,
      env,
      workspaceId: 'w1',
      connection: structuredClone(snapshot),
      fetcher,
    });
  const [a, b] = await Promise.all([run(1, answer(1)), run(2, answer(2))]);
  assert.deepEqual(a, b);
  const stored = await store.getConnection('w1', id);
  assert.equal(stored.token_version, 1);
  assert.equal(stored.tokens.accessToken, a.accessToken);
  assert.equal(
    stored.tokens.refreshToken,
    `refresh-${a.accessToken.split('-')[1]}`,
  );
});

test('the loser of a refresh race uses a winner token that has no expiry', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  // The winner (a custom MCP server answering without expires_in) stored its token first.
  store.saveRefreshedTokens = async () => {
    store.connections.get(id).tokens = {
      accessToken: 'winner-access',
      refreshToken: 'old-refresh',
      expiresAt: null,
    };
    return false;
  };
  const out = await refresh(
    store,
    id,
    scriptedFetcher(() =>
      jsonResponse({ access_token: 'loser-access', expires_in: 3600 }),
    ),
  );
  assert.deepEqual(out, { accessToken: 'winner-access' });
});

test('invalid_grant on refresh marks the connection needs_reauth', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  const log = logger();
  const out = await refresh(
    store,
    id,
    scriptedFetcher(() =>
      jsonResponse(
        { error: 'invalid_grant', error_description: 'SECRET-BODY' },
        400,
      ),
    ),
    { log },
  );
  assert.deepEqual(out, { error: 'connection_expired' });
  const row = await store.getConnection('w1', id);
  assert.deepEqual(
    [row.status, row.last_error_code],
    ['needs_reauth', 'invalid_grant'],
  );
  assert.deepEqual(
    store.audit.map((e) => [e.action, e.targetId, e.workspaceId]),
    [['connection.reauth_required', id, 'w1']],
  );
  assert.deepEqual(
    store.webhooks
      .filter((e) => e.type === 'connection.expired')
      .map((e) => [e.payload.data.connection_id, e.payload.data.status]),
    [[id, 'needs_reauth']],
  );
  assert.ok(
    !JSON.stringify([log.lines, store.audit, store.webhooks]).includes(
      'SECRET-BODY',
    ),
  );
});

test('a refresh refused because another process rotated the token first does not strand the connection', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  const snapshot = await store.getConnection('w1', id);
  // Exact ordering: the loser re-reads the old version, the winner saves, then the loser marks.
  const mark = store.markConnection;
  store.markConnection = async (...args) => {
    await store.saveRefreshedTokens('w1', id, snapshot.token_version, {
      accessToken: 'winner-access',
      refreshToken: 'winner-refresh',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    return mark(...args);
  };
  const out = await createTokenRefresher().freshAccessToken({
    store,
    env,
    workspaceId: 'w1',
    connection: structuredClone(snapshot),
    fetcher: scriptedFetcher(() =>
      jsonResponse({ error: 'invalid_grant' }, 400),
    ),
  });
  assert.deepEqual(out, { accessToken: 'winner-access' });
  const row = await store.getConnection('w1', id);
  assert.deepEqual(
    [row.status, row.tokens.accessToken],
    ['active', 'winner-access'],
  );
  assert.deepEqual(store.audit, []);
});

test('saving refreshed tokens reactivates a connection a slower process marked needs_reauth', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  await store.markConnection('w1', id, 'needs_reauth', 'invalid_grant');
  const out = await refresh(
    store,
    id,
    scriptedFetcher(() =>
      jsonResponse({ access_token: 'new-access', expires_in: 3600 }),
    ),
  );
  assert.deepEqual(out, { accessToken: 'new-access' });
  assert.equal((await store.getConnection('w1', id)).status, 'active');
});

test('a 5xx, a network error or a timeout on refresh is provider_unavailable and changes nothing', async () => {
  for (const failure of [
    () => new Response('SECRET-BODY', { status: 503 }),
    () => new TypeError('down'),
    () => new DOMException('slow', 'TimeoutError'),
    () => jsonResponse({ error: 'invalid_client' }, 401),
  ]) {
    const store = fakeStore();
    const id = await connected(store, { expiresIn: -10 });
    const before = await store.getConnection('w1', id);
    assert.deepEqual(await refresh(store, id, scriptedFetcher(failure)), {
      error: 'provider_unavailable',
    });
    assert.deepEqual(await store.getConnection('w1', id), before);
  }
});

test('refresh fails closed when the provider app was removed or disabled', async () => {
  const store = fakeStore({ app: { ...GOOGLE_APP, enabled: false } });
  const id = await connected(store, { expiresIn: -10 });
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ access_token: 'x', expires_in: 1 }),
  );
  assert.deepEqual(await refresh(store, id, fetcher), {
    error: 'provider_unavailable',
  });
  assert.equal(fetcher.calls.length, 0);
});

test('revokeAtProvider posts the refresh token and swallows every failure', async () => {
  const fetcher = scriptedFetcher(() => new Response('', { status: 200 }));
  await revokeAtProvider({
    provider: 'google',
    tokens: { accessToken: 'a', refreshToken: 'r' },
    fetcher,
  });
  assert.equal(fetcher.calls[0].url, oauthProviders.google.revokeUrl);
  assert.deepEqual(form(fetcher.calls[0].init), { token: 'r' });
  await revokeAtProvider({
    provider: 'google',
    tokens: { accessToken: 'a', refreshToken: 'r' },
    fetcher: scriptedFetcher(() => new TypeError('down')),
  });
});

test('the start source (api, dashboard or member) is stored and comes back from the callback', async () => {
  for (const [source, expected] of [
    [undefined, 'api'],
    ['api', 'api'],
    ['dashboard', 'dashboard'],
    ['member', 'member'],
  ]) {
    const store = fakeStore();
    const state = stateOf(await start(store, { source }));
    assert.equal([...store.states.values()][0].source, expected);
    const out = await completeAuthorization({
      store,
      env,
      code: 'c',
      state,
      fetcher: scriptedFetcher(
        () => tokenResponse(),
        () => userinfo(),
      ),
    });
    assert.equal(out.source, expected);
  }
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore(),
        env,
        workspaceId: 'w1',
        provider: 'gmail',
        source: 'phish',
      }),
    { code: 'invalid_input' },
  );
});

test('a start label with control characters is invalid_input (NUL breaks PostgreSQL text, newlines break CLI tables)', async () => {
  // \u0085 is a C1 control: storage refuses it in a name, so start must too, before the person is sent to the provider.
  for (const label of [
    'a\u0000b',
    'line\nbreak',
    'tab\there',
    '\u007f',
    'a\u0085b',
  ]) {
    await assert.rejects(
      () =>
        startAuthorization({
          store: fakeStore(),
          env,
          workspaceId: 'w1',
          provider: 'gmail',
          label,
        }),
      { code: 'invalid_input' },
      JSON.stringify(label),
    );
  }
});

test("a provider's account name too long for a label is cut to 100 characters, not a failed sign-in", async () => {
  const store = fakeStore();
  const started = await startAuthorization({
    store,
    env,
    workspaceId: 'w1',
    provider: 'gmail',
  });
  const email = `${'a'.repeat(120)}@example.com`;
  const done = await completeAuthorization({
    store,
    env,
    code: 'c',
    state: new URL(started.authorizeUrl).searchParams.get('state'),
    fetcher: scriptedFetcher(
      () => tokenResponse(),
      () => userinfo(email),
    ),
  });
  assert.equal(done.result, 'connected');
  const row = await store.getConnectionSummary('w1', started.connectionId);
  assert.equal(row.label, email.slice(0, 100));
});

// ---- end users (#31): a pending connection from start to callback -------------------------------------------------------------------
const begin = async (store, extra = {}) =>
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
  extra = {},
) =>
  completeAuthorization({
    store,
    env,
    code: 'c',
    state: stateOf(started.authorizeUrl),
    fetcher,
    ...extra,
  });
const summary = (store, id) => store.getConnectionSummary('w1', id);

test('start creates a pending connection and returns its id and expiry', async () => {
  const store = fakeStore();
  const started = await begin(store, { userId: 'u1', label: 'work' });
  assert.ok(started.connectionId && started.authorizeUrl);
  const ttl = Date.parse(started.expiresAt) - Date.now();
  assert.ok(ttl > 9 * 60 * 1000 && ttl <= 10 * 60 * 1000);
  const row = await summary(store, started.connectionId);
  assert.deepEqual(
    [row.user_id, row.status, row.label, row.account_ref, row.expires_at],
    ['u1', 'pending', null, null, started.expiresAt],
  );
  assert.equal(
    [...store.states.values()][0].connectionId,
    started.connectionId,
  );
});

test('denied and failed exchanges mark the pending row failed with a reason', async () => {
  const store = fakeStore();
  const denied = await begin(store, { userId: 'u1' });
  assert.equal(
    (
      await completeAuthorization({
        store,
        env,
        error: 'access_denied',
        state: stateOf(denied.authorizeUrl),
      })
    ).result,
    'denied',
  );
  const deniedRow = await summary(store, denied.connectionId);
  assert.deepEqual(
    [deniedRow.status, deniedRow.status_reason],
    ['failed', 'denied'],
  );
  const broken = await begin(store, { userId: 'u1' });
  assert.equal(
    (
      await finish(
        store,
        broken,
        scriptedFetcher(() => jsonResponse({ error: 'x' }, 500)),
        { log: logger() },
      )
    ).result,
    'failed',
  );
  const row = await summary(store, broken.connectionId);
  assert.deepEqual(
    [row.status, row.status_reason],
    ['failed', 'exchange_failed'],
  );
  assert.equal(
    (await store.getConnection('w1', broken.connectionId)).tokens,
    null,
  );
});

test('an API reconnect keeps the started id and the old label, and removes the old row', async () => {
  const store = fakeStore();
  const first = await begin(store, { userId: 'u1', label: 'work' });
  assert.equal((await finish(store, first)).result, 'connected');
  const again = await begin(store, { userId: 'u1', label: 'other' });
  assert.equal((await finish(store, again)).result, 'reconnected');
  assert.equal(await summary(store, first.connectionId), null);
  const row = await summary(store, again.connectionId);
  assert.deepEqual(
    [row.status, row.label, row.user_id],
    ['active', 'work', 'u1'],
  );
  assert.deepEqual(store.audit.at(-1).details, {
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    user_id: 'u1',
  });
});

test('a callback whose pending connection was deleted connects nothing and leaves other connections alone', async () => {
  const store = fakeStore();
  const workspace = await begin(store, {});
  assert.equal((await finish(store, workspace)).result, 'connected');
  const cancelled = await begin(store, { userId: 'u1' });
  await store.deleteConnection('w1', cancelled.connectionId);
  const audited = store.audit.length;
  assert.equal((await finish(store, cancelled)).result, 'failed');
  const kept = await summary(store, workspace.connectionId);
  assert.deepEqual(
    [kept?.status, kept?.user_id, store.connections.size, store.audit.length],
    ['active', '', 1, audited],
  );
});

test('a settle that loses a race to a unique constraint marks the pending row failed instead of throwing', async () => {
  const store = fakeStore();
  const started = await begin(store, { userId: 'u1' });
  store.activateConnection = async () => {
    throw new Error('UNIQUE constraint failed: oauth_connections.label');
  };
  assert.equal((await finish(store, started)).result, 'failed');
  const row = await summary(store, started.connectionId);
  assert.deepEqual(
    [row.status, row.status_reason],
    ['failed', 'exchange_failed'],
  );
});

for (const source of ['dashboard', 'member'])
  test(`a ${source} reconnect keeps the old id and removes the pending row`, async () => {
    const store = fakeStore();
    const first = await begin(store, { source });
    await finish(store, first);
    await store.markConnection(
      'w1',
      first.connectionId,
      'needs_reauth',
      'invalid_grant',
    );
    const again = await begin(store, { source });
    assert.equal((await finish(store, again)).result, 'reconnected');
    assert.equal(await summary(store, again.connectionId), null);
    const row = await summary(store, first.connectionId);
    assert.deepEqual([row.status, row.user_id], ['active', '']);
    assert.equal(
      (await store.getConnection('w1', first.connectionId)).tokens.accessToken,
      'acc-1',
    );
  });

test('two users connect the same account separately', async () => {
  const store = fakeStore();
  await finish(store, await begin(store, { userId: 'u1' }));
  await finish(store, await begin(store, { userId: 'u2' }));
  assert.deepEqual(
    (await store.listConnections('w1'))
      .map((c) => [c.user_id, c.status])
      .sort(),
    [
      ['u1', 'active'],
      ['u2', 'active'],
    ],
  );
});

test('a refresh whose row was deleted meanwhile answers connection_expired', async () => {
  const store = fakeStore();
  const id = await connected(store, { expiresIn: -10 });
  const snapshot = await store.getConnection('w1', id);
  await store.deleteConnection('w1', id);
  const out = await createTokenRefresher().freshAccessToken({
    store,
    env,
    workspaceId: 'w1',
    connection: snapshot,
    fetcher: scriptedFetcher(() =>
      jsonResponse({ access_token: 'a2', expires_in: 3600 }),
    ),
  });
  assert.deepEqual(out, { error: 'connection_expired' });
});

test("starting prunes this workspace's stale pending and failed rows", async () => {
  const store = fakeStore();
  const old = await begin(store, { userId: 'u1' });
  await store.failConnection('w1', old.connectionId, 'denied');
  store.connections.get(old.connectionId).created_at = new Date(
    Date.now() - 25 * 3600 * 1000,
  ).toISOString();
  await begin(store, { userId: 'u2' });
  assert.equal(await summary(store, old.connectionId), null);
});

// ---- connection limit (a plugin's `admit`) -----------------------------------------------------------------------------------------------
// A usable connection already in the store: `status` active or needs_reauth counts toward the limit.
function seed(
  store,
  {
    id,
    workspaceId = 'w1',
    userId = '',
    provider = 'google',
    integration = provider.startsWith('mcp:') ? 'mcp' : 'gmail',
    accountRef = 'me@example.com',
    status = 'active',
  } = {},
) {
  store.connections.set(id, {
    id,
    workspaceId,
    userId,
    provider,
    integration,
    label: id,
    accountRef,
    scopes: [],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
    status,
    status_reason: null,
    expires_at: null,
    last_error_code: null,
    token_version: 0,
    oauth_app: null,
    oauth_client_id: null,
    created_at: new Date().toISOString(),
  });
}

test('start refuses a new connection at the limit and creates no state', async () => {
  const store = fakeStore({ maxConnections: 1 });
  seed(store, { id: 'old' });
  await assert.rejects(() => begin(store), {
    code: 'connection_limit_reached',
  });
  assert.equal(store.states.size, 0);
  assert.equal(store.connections.size, 1);
  const empty = fakeStore({ maxConnections: 0 });
  await assert.rejects(() => begin(empty, { userId: 'u1' }), {
    code: 'connection_limit_reached',
  });
  assert.equal(empty.connections.size, 0);
});

test('start lets a reconnect of a usable connection through at the limit', async () => {
  const store = fakeStore({ maxConnections: 2 });
  seed(store, { id: 'active' });
  seed(store, {
    id: 'stale',
    accountRef: 'other@example.com',
    status: 'needs_reauth',
  });
  assert.ok((await begin(store, { reconnectId: 'active' })).connectionId);
  assert.ok((await begin(store, { reconnectId: 'stale' })).connectionId);
  const zero = fakeStore({ maxConnections: 0 });
  seed(zero, { id: 'mine', userId: 'u1' });
  assert.ok(
    (await begin(zero, { userId: 'u1', reconnectId: 'mine' })).connectionId,
  );
});

test('start refuses a reconnectId that names no usable connection of this user and provider', async () => {
  const store = fakeStore({ maxConnections: 1 });
  seed(store, { id: 'mine' });
  seed(store, { id: 'theirs', userId: 'u2' });
  seed(store, { id: 'broken', status: 'failed' });
  seed(store, { id: 'custom', provider: 'mcp:s1', accountRef: null });
  for (const reconnectId of ['missing', 'theirs', 'broken', 'custom']) {
    await assert.rejects(
      () => begin(store, { reconnectId }),
      { code: 'invalid_input' },
      reconnectId,
    );
  }
  for (const reconnectId of [5, '', null]) {
    await assert.rejects(
      () => begin(fakeStore(), { reconnectId }),
      { code: 'invalid_input' },
      String(reconnectId),
    );
  }
  assert.ok(
    (await begin(fakeStore(), { reconnectId: 'anything' })).connectionId,
  );
});

const revokes = (fetcher) =>
  fetcher.calls.filter((call) => call.url === oauthProviders.google.revokeUrl);

test('a callback for a new account at the limit is refused, failed and revoked', async () => {
  const store = fakeStore({ maxConnections: 2 });
  seed(store, { id: 'old', accountRef: 'old@example.com' });
  const started = await begin(store);
  seed(store, { id: 'filled', accountRef: 'filled@example.com' });
  const fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo('new@example.com'),
    () => new Response(null, { status: 200 }),
  );
  assert.equal(
    (await finish(store, started, fetcher)).result,
    'connection_limit_reached',
  );
  const row = await summary(store, started.connectionId);
  assert.deepEqual(
    [row.status, row.status_reason],
    ['failed', 'connection_limit_reached'],
  );
  assert.equal(revokes(fetcher).length, 1);
  assert.equal(form(revokes(fetcher)[0].init).token, 'ref-1');
  assert.equal(await store.countConnections('w1'), 2);
});

test('a refused account another workspace still uses is not revoked', async () => {
  const store = fakeStore({ maxConnections: 1 });
  const started = await begin(store);
  seed(store, { id: 'filled', accountRef: 'filled@example.com' });
  seed(store, {
    id: 'elsewhere',
    workspaceId: 'w2',
    accountRef: 'new@example.com',
  });
  const fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo('new@example.com'),
    () => new Response(null, { status: 200 }),
  );
  assert.equal(
    (await finish(store, started, fetcher)).result,
    'connection_limit_reached',
  );
  assert.equal(revokes(fetcher).length, 0);
});

test('a reconnect of a known account at the limit settles, from a key and from a dashboard', async () => {
  for (const source of ['api', 'dashboard']) {
    const store = fakeStore({ maxConnections: 1 });
    seed(store, { id: 'mine', accountRef: 'me@example.com' });
    const started = await begin(store, { reconnectId: 'mine', source });
    assert.equal((await finish(store, started)).result, 'reconnected', source);
    assert.equal(await store.countConnections('w1'), 1, source);
  }
});

// ---- per-integration connections: Gmail and YouTube share Google's app and accounts ----------------------------------------------------
const G = 'https://www.googleapis.com/auth/';
const SEND = `${G}gmail.send`;
const YOUTUBE = `${G}youtube.readonly`;
const sharedApp = () =>
  fakeStore({
    app: { ...GOOGLE_APP, scopes: ['openid', 'email', GMAIL, SEND, YOUTUBE] },
  });

test('start rejects google', async () => {
  await assert.rejects(
    () =>
      startAuthorization({
        store: fakeStore(),
        env,
        workspaceId: 'w1',
        provider: 'google',
      }),
    { name: 'OAuthError', code: 'invalid_input' },
  );
});

test("start asks for the integration's permissions the app allows", async () => {
  const store = sharedApp();
  const url = new URL(await start(store));
  assert.equal(url.searchParams.get('scope'), `openid email ${GMAIL} ${SEND}`);
  const [state] = store.states.values();
  assert.deepEqual(
    [state.provider, state.integration, state.scopes],
    ['google', 'gmail', ['openid', 'email', GMAIL, SEND]],
  );
  assert.equal([...store.connections.values()][0].integration, 'gmail');
  assert.equal(
    new URL(await start(store, { scopes: [SEND] })).searchParams.get('scope'),
    `openid email ${SEND}`,
  );
});

test('start with scopes outside the app or integration is invalid_input', async () => {
  for (const scopes of [[YOUTUBE], [`${G}gmail.modify`], 'x', [5], {}]) {
    await assert.rejects(
      () => start(sharedApp(), { scopes }),
      { code: 'invalid_input' },
      JSON.stringify(scopes),
    );
  }
});

test("start choosing none of the integration's permissions is invalid_input; Naver and custom servers have none to choose", async () => {
  await assert.rejects(() => start(sharedApp(), { scopes: [] }), {
    code: 'invalid_input',
  });
  const noGmail = fakeStore({
    app: { ...GOOGLE_APP, scopes: ['openid', 'email', YOUTUBE] },
  });
  await assert.rejects(
    () => start(noGmail),
    { code: 'invalid_input' },
    "the app allows none of Gmail's permissions",
  );
  assert.ok(
    (
      await startAuthorization({
        store: noGmail,
        env,
        workspaceId: 'w1',
        provider: 'youtube',
      })
    ).connectionId,
  );
  const naver = fakeStore({
    app: {
      provider: 'naver',
      clientId: 'n',
      clientSecret: 's',
      scopes: [],
      enabled: true,
    },
  });
  assert.ok(
    (
      await startAuthorization({
        store: naver,
        env,
        workspaceId: 'w1',
        provider: 'naver',
      })
    ).connectionId,
  );
});

test("reconnect of another integration's connection is invalid_input", async () => {
  const store = fakeStore({
    app: { ...GOOGLE_APP, scopes: ['openid', 'email', GMAIL, YOUTUBE] },
    maxConnections: 1,
  });
  seed(store, { id: 'yt', integration: 'youtube' });
  await assert.rejects(() => begin(store, { reconnectId: 'yt' }), {
    code: 'invalid_input',
  });
  assert.ok(
    (
      await startAuthorization({
        store,
        env,
        workspaceId: 'w1',
        provider: 'youtube',
        reconnectId: 'yt',
      })
    ).connectionId,
  );
});

test("the callback saves the state's integration and clipped scopes", async () => {
  const store = sharedApp();
  const started = await begin(store);
  const out = await finish(
    store,
    started,
    scriptedFetcher(
      () => tokenResponse({ scope: `openid email ${GMAIL} ${YOUTUBE}` }),
      () => userinfo(),
    ),
  );
  assert.deepEqual(out, {
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    result: 'connected',
    source: 'api',
  });
  const row = await store.getConnection('w1', started.connectionId);
  assert.deepEqual(
    [row.integration, row.scopes],
    ['gmail', ['openid', 'email', GMAIL]],
  );
});

test('the callback saves only the scopes the connection asked for, even when the grant carries more', async () => {
  const store = sharedApp();
  const started = await begin(store, { scopes: [GMAIL] });
  await finish(
    store,
    started,
    scriptedFetcher(
      () => tokenResponse({ scope: `openid email ${GMAIL} ${SEND}` }),
      () => userinfo(),
    ),
  );
  assert.deepEqual(
    (await store.getConnection('w1', started.connectionId)).scopes,
    ['openid', 'email', GMAIL],
  );
  // A narrower reconnect does not bring back the dropped permission the provider still reports.
  const again = await begin(store, {
    scopes: [GMAIL],
    reconnectId: started.connectionId,
  });
  assert.equal(
    (
      await finish(
        store,
        again,
        scriptedFetcher(
          () => tokenResponse({ scope: `openid email ${GMAIL} ${SEND}` }),
          () => userinfo(),
        ),
      )
    ).result,
    'reconnected',
  );
  assert.deepEqual(
    (await store.getConnection('w1', again.connectionId)).scopes,
    ['openid', 'email', GMAIL],
  );
});

test('the callback saves only the requested scopes the provider granted', async () => {
  const store = sharedApp();
  const started = await begin(store);
  await finish(
    store,
    started,
    scriptedFetcher(
      () => tokenResponse({ scope: `openid email ${SEND}` }),
      () => userinfo(),
    ),
  );
  assert.deepEqual(
    (await store.getConnection('w1', started.connectionId)).scopes,
    ['openid', 'email', SEND],
  );
});

test('a state from before per-integration connections fails as exchange_failed', async () => {
  const store = fakeStore();
  const started = await begin(store);
  for (const row of store.states.values()) delete row.integration;
  const fetcher = scriptedFetcher(
    () => tokenResponse(),
    () => userinfo(),
  );
  assert.equal((await finish(store, started, fetcher)).result, 'failed');
  assert.equal(fetcher.calls.length, 0);
  assert.equal(
    (await summary(store, started.connectionId)).status_reason,
    'exchange_failed',
  );
});

test('connecting the same account to youtube after gmail makes a second connection, and disconnecting it does not revoke', async () => {
  const store = sharedApp();
  const gmail = await begin(store);
  assert.equal((await finish(store, gmail)).result, 'connected');
  const youtube = await startAuthorization({
    store,
    env,
    workspaceId: 'w1',
    provider: 'youtube',
  });
  assert.equal(
    new URL(youtube.authorizeUrl).searchParams.get('scope'),
    `openid email ${YOUTUBE}`,
  );
  assert.equal(
    (
      await finish(
        store,
        youtube,
        scriptedFetcher(
          () => tokenResponse({ scope: `openid email ${YOUTUBE}` }),
          () => userinfo(),
        ),
      )
    ).result,
    'connected',
  );
  const rows = await store.listConnections('w1');
  assert.deepEqual(
    rows.map((c) => [c.id, c.integration, c.status, c.account_ref]),
    [
      [gmail.connectionId, 'gmail', 'active', 'me@example.com'],
      [youtube.connectionId, 'youtube', 'active', 'me@example.com'],
    ],
  );
  const fetcher = scriptedFetcher(() => new Response(null, { status: 200 }));
  assert.equal(
    await disconnectConnection({
      store,
      workspaceId: 'w1',
      connectionId: youtube.connectionId,
      fetcher,
      deleteRow: () => store.deleteConnection('w1', youtube.connectionId),
    }),
    true,
  );
  assert.equal(revokes(fetcher).length, 0);
  assert.equal(store.connections.size, 1);
});
