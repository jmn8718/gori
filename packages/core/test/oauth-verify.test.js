import test from 'node:test';
import assert from 'node:assert/strict';
import { completeAuthorization } from '../src/oauth/flow.js';
import { startVerification } from '../src/oauth/verify.js';
import {
  fakeStore,
  scriptedFetcher,
  jsonResponse,
  GOOGLE_APP,
} from './oauth-helpers.js';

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
const stateOf = (url) => new URL(url).searchParams.get('state');
const raw = (text) =>
  new Response(text, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const KAKAO_ME =
  '{"id":9007199254740993,"kakao_account":{"profile":{"nickname":"x"}}}';
const logger = () => {
  const lines = [];
  const log = (line) => lines.push(String(line));
  log.lines = lines;
  return log;
};
const HOUR = 60 * 60 * 1000;

async function setup(
  provider = 'kakao',
  app = KAKAO_APP,
  expiresAt = new Date(Date.now() + HOUR).toISOString(),
) {
  const store = fakeStore({ app });
  store.connections.set('c1', {
    id: 'c1',
    workspaceId: 'w1',
    userId: 'u1',
    provider,
    label: 'a',
    accountRef: '9007199254740993',
    scopes: ['profile_nickname', 'talk_calendar'],
    tokens: { accessToken: 'old', refreshToken: 'oldr', expiresAt: 'x' },
    status: 'active',
    token_version: 3,
    oauth_app: 'platform',
    oauth_client_id: app.clientId,
  });
  store.approvals.set('a1', {
    id: 'a1',
    status: 'pending',
    expiresAt,
    connectionId: 'c1',
  });
  return store;
}
const start = (store, extra = {}) =>
  startVerification({
    store,
    env,
    workspaceId: 'w1',
    connectionId: 'c1',
    approvalId: 'a1',
    force: true,
    ...extra,
  });

test('a forced Kakao verify asks for login with base scopes only and adds no connection', async () => {
  const store = await setup();
  const url = new URL((await start(store)).authorizeUrl);
  assert.equal(url.searchParams.get('prompt'), 'login');
  assert.equal(url.searchParams.get('scope'), 'profile_nickname');
  assert.equal(url.searchParams.get('client_id'), 'kid');
  assert.equal(store.connections.size, 1);
  const [saved] = store.states.values();
  assert.deepEqual(
    [saved.purpose, saved.approvalId, saved.connectionId],
    ['verify', 'a1', 'c1'],
  );
});

test('startVerification returns the raw state of its URL and when it ends, for binding to the browser', async () => {
  const store = await setup();
  const { authorizeUrl, state, expiresAt } = await start(store);
  assert.equal(stateOf(authorizeUrl), state);
  assert.equal([...store.states.values()][0].expiresAt, expiresAt);
});

test('a quick verify sends no prompt', async () => {
  const store = await setup();
  assert.equal(
    new URL(
      (await start(store, { force: false })).authorizeUrl,
    ).searchParams.has('prompt'),
    false,
  );
});

test('a forced Naver verify asks to reauthenticate', async () => {
  const store = await setup('naver', NAVER_APP);
  assert.equal(
    new URL((await start(store)).authorizeUrl).searchParams.get('auth_type'),
    'reauthenticate',
  );
});

test('the state ends with the approval when that is sooner than ten minutes', async () => {
  const soon = new Date(Date.now() + 60 * 1000).toISOString();
  const store = await setup('kakao', KAKAO_APP, soon);
  await start(store);
  assert.equal([...store.states.values()][0].expiresAt, soon);
});

test('a missing or settled approval and a missing connection are invalid_input', async () => {
  const store = await setup();
  await assert.rejects(start(store, { approvalId: 'nope' }), {
    code: 'invalid_input',
  });
  store.approvals.get('a1').status = 'approved';
  await assert.rejects(start(store), { code: 'invalid_input' });
  store.approvals.get('a1').status = 'pending';
  await assert.rejects(start(store, { connectionId: 'nope' }), {
    code: 'invalid_input',
  });
});

test('an approval for another connection is invalid_input', async () => {
  const store = await setup();
  store.connections.set('c2', { ...store.connections.get('c1'), id: 'c2' });
  await assert.rejects(start(store, { connectionId: 'c2' }), {
    code: 'invalid_input',
  });
  assert.equal(store.states.size, 0);
});

test('a restricted Google approval asks to pick the account and never forces a password', async () => {
  const store = await setup('google', GOOGLE_APP);
  const params = new URL((await start(store)).authorizeUrl).searchParams;
  assert.equal(params.get('prompt'), 'select_account');
  assert.equal(
    new URL(
      (await start(store, { force: false })).authorizeUrl,
    ).searchParams.get('prompt'),
    'select_account',
  );
});

test('an Instagram restricted approval forces re-login, a quick one does not', async () => {
  const store = await setup('instagram', {
    provider: 'instagram',
    clientId: 'iid',
    clientSecret: 'isecret',
    scopes: ['instagram_business_basic'],
    enabled: true,
  });
  assert.equal(
    new URL((await start(store)).authorizeUrl).searchParams.get('force_reauth'),
    'true',
  );
  assert.equal(
    new URL(
      (await start(store, { force: false })).authorizeUrl,
    ).searchParams.has('force_reauth'),
    false,
  );
});

test('a verify callback returns the signed-in account and leaves the connection, revoke and audit alone', async () => {
  const store = await setup();
  const before = structuredClone(store.connections.get('c1'));
  const fetcher = scriptedFetcher(
    () => jsonResponse({ access_token: 'k-acc' }),
    () => raw(KAKAO_ME),
  );
  const state = stateOf((await start(store)).authorizeUrl);
  const out = await completeAuthorization({
    store,
    env,
    code: 'c',
    state,
    fetcher,
  });
  assert.deepEqual(out, {
    workspaceId: 'w1',
    purpose: 'verify',
    approvalId: 'a1',
    connectionId: 'c1',
    accountRef: '9007199254740993',
    result: 'verified',
  });
  assert.equal(fetcher.calls.length, 2);
  assert.ok(!fetcher.calls.some((call) => /revoke|unlink/.test(call.url)));
  assert.deepEqual(store.connections.get('c1'), before);
  assert.equal(store.audit.length, 0);
});

test('a provider error is denied', async () => {
  const store = await setup();
  const state = stateOf((await start(store)).authorizeUrl);
  const out = await completeAuthorization({
    store,
    env,
    error: 'access_denied',
    state,
    fetcher: scriptedFetcher(),
  });
  assert.deepEqual([out.result, out.accountRef], ['denied', null]);
});

test('a failed exchange is failed and the log holds no token', async () => {
  const store = await setup();
  const log = logger();
  const state = stateOf((await start(store)).authorizeUrl);
  const out = await completeAuthorization({
    store,
    env,
    code: 'secret-code',
    state,
    fetcher: scriptedFetcher(() =>
      jsonResponse({ error: 'bad', access_token: 'leak' }, 400),
    ),
    log,
  });
  assert.equal(out.result, 'failed');
  assert.ok(
    log.lines.length > 0 &&
      log.lines.every((line) => !/secret-code|leak|ksecret/.test(line)),
  );
});

test('a replaced workspace client fails the verify', async () => {
  const store = await setup();
  store.connections.get('c1').oauth_app = 'workspace';
  store.connections.get('c1').oauth_client_id = 'mine';
  store.workspaceApps.set('w1:kakao', {
    clientId: 'mine',
    clientSecret: 's',
    scopes: ['profile_nickname'],
  });
  const state = stateOf((await start(store)).authorizeUrl);
  store.workspaceApps.set('w1:kakao', {
    clientId: 'other',
    clientSecret: 's',
    scopes: ['profile_nickname'],
  });
  const out = await completeAuthorization({
    store,
    env,
    code: 'c',
    state,
    fetcher: scriptedFetcher(),
  });
  assert.equal(out.result, 'failed');
});
