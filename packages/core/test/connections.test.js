import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectionResolver } from '../src/connections.js';
import { createTokenRefresher } from '../src/oauth/flow.js';
import {
  GMAIL,
  GOOGLE_APP,
  fakeStore,
  scriptedFetcher,
  jsonResponse,
} from './oauth-helpers.js';

const env = {};
const YOUTUBE = 'https://www.googleapis.com/auth/youtube.readonly';
const connect = (
  store,
  {
    workspaceId = 'w1',
    integration = 'gmail',
    label,
    accountRef = `${label}@example.com`,
    scopes = ['openid', 'email', GMAIL],
    expiresInMs = 3_600_000,
    status,
  } = {},
) =>
  store
    .upsertConnection({
      workspaceId,
      provider: 'google',
      integration,
      label,
      accountRef,
      scopes,
      tokens: {
        accessToken: `access-${label}`,
        refreshToken: `refresh-${label}`,
        expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      },
    })
    .then(async (saved) => {
      if (status)
        await store.markConnection(
          workspaceId,
          saved.id,
          status,
          'invalid_grant',
        );
      return saved;
    });
const resolver = (store, extra = {}) =>
  createConnectionResolver({
    store,
    env,
    workspaceId: 'w1',
    fetcher: scriptedFetcher(() => jsonResponse({})),
    log: () => {},
    refresher: createTokenRefresher(),
    ...extra,
  });
const want = { provider: 'google', integration: 'gmail', scope: GMAIL };

test('one connection and no name: it is used', async () => {
  const store = fakeStore();
  const { id } = await connect(store, { label: 'work' });
  assert.deepEqual(await resolver(store).resolve(want), {
    ok: true,
    connectionId: id,
    accessToken: 'access-work',
    accountRef: 'work@example.com',
  });
});

test('several connections and no name is connection_required and lists the labels', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work' });
  await connect(store, { label: 'home' });
  assert.deepEqual(await resolver(store).resolve(want), {
    ok: false,
    status: 409,
    error: 'connection_required',
    connections: ['home', 'work'],
  });
});

test('no connection at all is connection_required with an empty list', async () => {
  assert.deepEqual(await resolver(fakeStore()).resolve(want), {
    ok: false,
    status: 409,
    error: 'connection_required',
    connections: [],
  });
});

test('a name matches a label first and an id second', async () => {
  const store = fakeStore();
  const work = await connect(store, { label: 'work' });
  const home = await connect(store, { label: 'home' });
  assert.equal(
    (await resolver(store).resolve({ ...want, name: 'home' })).connectionId,
    home.id,
  );
  assert.equal(
    (await resolver(store).resolve({ ...want, name: work.id })).connectionId,
    work.id,
  );
  assert.deepEqual(
    await resolver(store).resolve({ ...want, name: 'missing' }),
    { ok: false, status: 404, error: 'connection_not_found' },
  );
});

test("another workspace's id or label is connection_not_found and reveals nothing", async () => {
  const store = fakeStore();
  const theirs = await connect(store, {
    workspaceId: 'w2',
    label: 'secret-label',
  });
  await connect(store, { label: 'mine' });
  for (const name of [theirs.id, 'secret-label']) {
    const out = await resolver(store).resolve({ ...want, name });
    assert.deepEqual(out, {
      ok: false,
      status: 404,
      error: 'connection_not_found',
    });
  }
  const onlyTheirs = fakeStore();
  await connect(onlyTheirs, { workspaceId: 'w2', label: 'secret-label' });
  assert.deepEqual(await resolver(onlyTheirs).resolve(want), {
    ok: false,
    status: 409,
    error: 'connection_required',
    connections: [],
  });
  assert.deepEqual(await resolver(onlyTheirs).list(), []);
});

test('a connection that needs re-authorisation is connection_expired', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work', status: 'needs_reauth' });
  assert.deepEqual(await resolver(store).resolve(want), {
    ok: false,
    status: 409,
    error: 'connection_expired',
  });
});

test('a connection granted fewer scopes than the tool needs is connection_scope_missing', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work', scopes: ['openid', 'email'] });
  assert.deepEqual(await resolver(store).resolve(want), {
    ok: false,
    status: 409,
    error: 'connection_scope_missing',
  });
});

test('a provider that is not configured or is disabled is provider_disabled', async () => {
  for (const app of [null, { ...GOOGLE_APP, enabled: false }]) {
    const store = fakeStore({ app });
    await connect(store, { label: 'work' });
    assert.deepEqual(await resolver(store).resolve(want), {
      ok: false,
      status: 409,
      error: 'provider_disabled',
    });
  }
});

test('an expired access token is refreshed and a failed refresh maps to the right status', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work', expiresInMs: -1000 });
  const fresh = await resolver(store, {
    fetcher: scriptedFetcher(() =>
      jsonResponse({ access_token: 'renewed', expires_in: 3600 }),
    ),
  }).resolve(want);
  assert.equal(fresh.accessToken, 'renewed');
  const down = fakeStore();
  await connect(down, { label: 'work', expiresInMs: -1000 });
  assert.deepEqual(
    await resolver(down, {
      fetcher: scriptedFetcher(() => new Response('', { status: 503 })),
    }).resolve(want),
    { ok: false, status: 502, error: 'provider_unavailable' },
  );
  const revoked = fakeStore();
  await connect(revoked, { label: 'work', expiresInMs: -1000 });
  assert.deepEqual(
    await resolver(revoked, {
      fetcher: scriptedFetcher(() =>
        jsonResponse({ error: 'invalid_grant' }, 400),
      ),
    }).resolve(want),
    { ok: false, status: 409, error: 'connection_expired' },
  );
});

test('stored credentials that cannot be decrypted are credential_unavailable and are logged without detail', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work' });
  store.getConnection = async () => {
    const error = new Error('Stored credentials cannot be decrypted');
    error.name = 'CredentialUnavailableError';
    error.keyId = 'k9';
    throw error;
  };
  const lines = [];
  const out = await resolver(store, {
    log: (line) => lines.push(line),
  }).resolve(want);
  assert.deepEqual(out, {
    ok: false,
    status: 500,
    error: 'credential_unavailable',
  });
  assert.deepEqual(lines, [
    'credential_unavailable workspace=w1 provider=google key=k9',
  ]);
});

test('list returns the safe fields of this workspace only', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work' });
  await connect(store, { workspaceId: 'w2', label: 'other' });
  const listed = await resolver(store).list();
  assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(), [
    'account_ref',
    'approval_signin',
    'expires_at',
    'id',
    'integration',
    'label',
    'provider',
    'scopes',
    'status',
    'status_reason',
  ]);
});

test('markRejected marks the connection needs_reauth with token_rejected and audits it', async () => {
  const store = fakeStore();
  const { id } = await connect(store, { label: 'work' });
  await resolver(store).markRejected(id);
  const row = await store.getConnection('w1', id);
  assert.deepEqual(
    [row.status, row.last_error_code],
    ['needs_reauth', 'token_rejected'],
  );
  assert.deepEqual(
    store.audit.map((event) => [
      event.action,
      event.targetId,
      event.actor,
      event.details,
    ]),
    [
      [
        'connection.reauth_required',
        id,
        'oauth',
        { provider: 'google', label: 'work' },
      ],
    ],
  );
  assert.deepEqual(
    store.webhooks.map((event) => [
      event.type,
      event.payload.data.connection_id,
    ]),
    [['connection.expired', id]],
  );
  assert.deepEqual(await resolver(store).resolve(want), {
    ok: false,
    status: 409,
    error: 'connection_expired',
  });
});

test('markRejected never throws: a store failure is logged without detail', async () => {
  const store = fakeStore();
  const { id } = await connect(store, { label: 'work' });
  store.markConnection = async () => {
    throw new Error('db down: secret detail');
  };
  const lines = [];
  await resolver(store, {
    log: (line) => lines.push(String(line)),
  }).markRejected(id);
  assert.deepEqual(lines, ['connection_mark_failed workspace=w1']);
});

test('markRejected leaves a connection whose token changed since the call (refreshed or reconnected) alone', async () => {
  const store = fakeStore();
  const { id } = await connect(store, { label: 'work' });
  await resolver(store).markRejected(id, 'an-older-token');
  const row = await store.getConnection('w1', id);
  assert.equal(row.status, 'active');
  assert.deepEqual(store.audit, []);
});

test('markRejected does not mark tokens another process saved after it read the row', async () => {
  const store = fakeStore();
  const { id } = await connect(store, { label: 'work' });
  const read = store.getConnection;
  store.getConnection = async (...args) => {
    const row = await read(...args);
    await store.saveRefreshedTokens('w1', id, row.token_version, {
      accessToken: 'fresh',
      refreshToken: 'fresh-refresh',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    return row;
  };
  await resolver(store).markRejected(id, 'access-work');
  store.getConnection = read;
  const row = await store.getConnection('w1', id);
  assert.deepEqual([row.status, row.tokens.accessToken], ['active', 'fresh']);
  assert.deepEqual(store.audit, []);
});

test('an array of scopes needs every one', async () => {
  const store = fakeStore();
  await connect(store, { label: 'work', scopes: ['openid', 'email', GMAIL] });
  assert.equal(
    (await resolver(store).resolve({ ...want, scope: [GMAIL, 'openid'] })).ok,
    true,
  );
  assert.deepEqual(
    await resolver(store).resolve({ ...want, scope: [GMAIL, 'missing'] }),
    { ok: false, status: 409, error: 'connection_scope_missing' },
  );
});

test("resolve only considers the tool's integration", async () => {
  const store = fakeStore();
  await connect(store, { label: 'work', integration: 'gmail' });
  const youtube = await connect(store, {
    label: 'work',
    integration: 'youtube',
    scopes: ['openid', 'email', YOUTUBE],
  });
  assert.deepEqual(
    await resolver(store).resolve({
      provider: 'google',
      integration: 'youtube',
      scope: YOUTUBE,
    }),
    {
      ok: true,
      connectionId: youtube.id,
      accessToken: 'access-work',
      accountRef: 'work@example.com',
    },
  );
});

test('the same label on two integrations resolves by integration', async () => {
  const store = fakeStore();
  const gmail = await connect(store, { label: 'work', integration: 'gmail' });
  const youtube = await connect(store, {
    label: 'work',
    integration: 'youtube',
    scopes: ['openid', 'email', YOUTUBE],
  });
  assert.equal(
    (await resolver(store).resolve({ ...want, name: 'work' })).connectionId,
    gmail.id,
  );
  assert.equal(
    (
      await resolver(store).resolve({
        provider: 'google',
        integration: 'youtube',
        scope: YOUTUBE,
        name: 'work',
      })
    ).connectionId,
    youtube.id,
  );
});

test('safe connections include integration', async () => {
  const store = fakeStore();
  const { id } = await connect(store, { label: 'work', integration: 'gmail' });
  assert.equal((await resolver(store).list())[0].integration, 'gmail');
  assert.equal((await resolver(store).get(id)).integration, 'gmail');
});
