import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest as handle } from '../src/app.js';
import { operatorStore, withAccess } from './integration-helpers.js';
import { tools as catalog } from '../src/catalog.js';
// Platform keys live in storage. Operator-key tests that pass no store get one: with a kakao platform key when their env
// names one (opEnv, kept only to prove env keys are not what is used), otherwise with none. Pass `store: undefined` for no store.
const handleRequest = (request, env = {}, options = {}) =>
  handle(request, env, {
    ...options,
    store:
      'store' in options
        ? options.store
        : env.GORI_API_KEY
          ? operatorStore(
              env.KAKAO_REST_API_KEY
                ? { kakao_search: { restApiKey: 'operator-kakao' } }
                : {},
            )
          : undefined,
  });
import { fakeStore as oauthStore, GMAIL } from './oauth-helpers.js';
const request = (path, key) =>
  new Request(`https://gori.test${path}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });
test('health is public', async () => {
  assert.equal((await handleRequest(request('/health'))).status, 200);
});
test('API fails closed without configuration', async () => {
  assert.equal((await handleRequest(request('/v1/tools'))).status, 503);
});
test('tool catalog requires authentication', async () => {
  assert.equal(
    (await handleRequest(request('/v1/tools'), { GORI_API_KEY: 'secret' }))
      .status,
    401,
  );
  const response = await handleRequest(request('/v1/tools', 'secret'), {
    GORI_API_KEY: 'secret',
  });
  assert.equal(
    (await response.json()).tools.length,
    catalog.length,
    'every integration is public by default',
  );
});

const executeRequest = (body, key = 'secret') =>
  new Request('https://gori.test/v1/tools/kakao_search.search_places/execute', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body,
    duplex: 'half',
  });
const env = { GORI_API_KEY: 'secret' };

test('body limit counts UTF-8 bytes rather than characters', async () => {
  const response = await handleRequest(
    executeRequest(JSON.stringify({ query: '가'.repeat(90000) })),
    env,
  );
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: 'payload_too_large' });
});

test('body limit accepts exactly 262144 bytes and rejects 262145', async () => {
  const body = JSON.stringify({ query: '서울' });
  const padding = 262144 - new TextEncoder().encode(body).byteLength;
  assert.equal(
    (await handleRequest(executeRequest(body + ' '.repeat(padding)), env))
      .status,
    503,
  );
  assert.equal(
    (await handleRequest(executeRequest(body + ' '.repeat(padding + 1)), env))
      .status,
    413,
  );
});

test('a tool call of about 20 KB is within the body limit', async () => {
  const response = await handleRequest(
    executeRequest(JSON.stringify({ input: { query: 'x'.repeat(20000) } })),
    env,
  );
  assert.notEqual(response.status, 413);
});

test('oversized streams are cancelled without reading the remaining body', async () => {
  let reads = 0;
  let cancelled = false;
  const body = new ReadableStream(
    {
      pull(controller) {
        reads++;
        controller.enqueue(new Uint8Array(131073));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const response = await handleRequest(executeRequest(body), env);
  assert.equal(response.status, 413);
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
});

test('UTF-8 characters split across chunks decode correctly', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ query: '서울' }));
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const response = await handleRequest(executeRequest(body), env);
  assert.deepEqual(await response.json(), { error: 'provider_not_configured' });
});

test('empty or malformed JSON returns invalid_json', async () => {
  for (const body of [null, '{']) {
    const response = await handleRequest(executeRequest(body), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_json' });
  }
});

// Workspace principals: a fake store and a recording fetcher.
const TOKEN = `gori_${'a'.repeat(64)}`;
const fakeStore = (credentials = {}) =>
  withAccess({
    authenticate: async (token) =>
      token === TOKEN ? { id: 'key1', workspace_id: 'A' } : null,
    reserveRate: async () => ({ allowed: true, used: 1 }),
    getProviderCredentials: async (workspace, provider) => {
      const value = credentials[`${workspace}:${provider}`];
      if (value instanceof Error) throw value;
      return value ?? null;
    },
  });
const query = JSON.stringify({ query: '서울' });
const recorder = () => {
  const calls = [];
  return {
    calls,
    fetcher: async (url, options) => {
      calls.push(options.headers);
      return Response.json({ documents: [] });
    },
  };
};
const opEnv = { GORI_API_KEY: 'secret', KAKAO_REST_API_KEY: 'operator-kakao' };

test('operator key uses the platform key from storage', async () => {
  const { calls, fetcher } = recorder();
  const response = await handleRequest(executeRequest(query), opEnv, {
    fetcher,
  });
  assert.equal(response.status, 200);
  assert.equal(calls[0].Authorization, 'KakaoAK operator-kakao');
});
test('workspace key executes with its own credentials', async () => {
  const { calls, fetcher } = recorder();
  const store = fakeStore({ 'A:kakao_search': { restApiKey: 'ws-a-key' } });
  const response = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store,
    fetcher,
  });
  assert.equal(response.status, 200);
  assert.equal(calls[0].Authorization, 'KakaoAK ws-a-key');
});
test('workspace without credentials gets provider_not_connected even when env has them', async () => {
  const { calls, fetcher } = recorder();
  const response = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store: fakeStore(),
    fetcher,
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'provider_not_connected' });
  assert.equal(calls.length, 0);
});
test('unknown or revoked workspace tokens return 401', async () => {
  const other = `gori_${'b'.repeat(64)}`;
  assert.equal(
    (
      await handleRequest(request('/v1/tools', other), opEnv, {
        store: fakeStore(),
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await handleRequest(request('/v1/tools', 'gori_short'), opEnv, {
        store: fakeStore(),
      })
    ).status,
    401,
  );
});
test('workspace tokens without a store return 401', async () => {
  assert.equal(
    (await handleRequest(request('/v1/tools', TOKEN), opEnv)).status,
    401,
  );
});
test('a store without an operator key still accepts workspace keys', async () => {
  assert.equal(
    (
      await handleRequest(
        request('/v1/tools', TOKEN),
        {},
        { store: fakeStore() },
      )
    ).status,
    200,
  );
  assert.equal(
    (await handleRequest(request('/v1/tools', TOKEN), {})).status,
    503,
  );
});
test('undecryptable credentials return credential_unavailable and log no secrets', async () => {
  const logs = [];
  const error = Object.assign(
    new Error('Stored credentials cannot be decrypted'),
    { name: 'CredentialUnavailableError', keyId: 'k0' },
  );
  const response = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store: fakeStore({ 'A:kakao_search': error }),
    log: (line) => logs.push(line),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'credential_unavailable' });
  assert.deepEqual(logs, [
    'credential_unavailable workspace=A provider=kakao_search key=k0',
  ]);
});

// Execution recording.
const recording = () => {
  const events = [];
  return {
    events,
    recordExecution: async (event) => {
      events.push(event);
    },
  };
};
const kakaoStore = () =>
  fakeStore({ 'A:kakao_search': { restApiKey: 'ws-a-key' } });
test('operator execution is recorded without the query text', async () => {
  const { events, recordExecution } = recording();
  const { fetcher } = recorder();
  const secretQuery = JSON.stringify({ query: '비밀 검색어' });
  await handleRequest(executeRequest(secretQuery), opEnv, {
    fetcher,
    recordExecution,
  });
  assert.equal(events.length, 1);
  const [event] = events;
  assert.deepEqual(
    { ...event, durationMs: undefined, startedAt: undefined },
    {
      principal: 'operator',
      workspaceId: null,
      apiKeyId: null,
      toolId: 'kakao_search.search_places',
      outcome: 'success',
      errorCode: null,
      httpStatus: 200,
      providerAttempts: 1,
      durationMs: undefined,
      startedAt: undefined,
      channel: 'http',
      client: null,
      id: event.id,
    },
  );
  assert.ok(Number.isInteger(event.durationMs) && event.durationMs >= 0);
  assert.ok(!Number.isNaN(Date.parse(event.startedAt)));
  assert.ok(!JSON.stringify(events).includes('비밀'));
});
test('workspace execution is recorded with workspace and key ids', async () => {
  const { events, recordExecution } = recording();
  await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store: kakaoStore(),
    fetcher: recorder().fetcher,
    recordExecution,
  });
  assert.equal(events[0].principal, 'workspace');
  assert.equal(events[0].workspaceId, 'A');
  assert.equal(events[0].apiKeyId, 'key1');
});
test('failures are recorded as errors with their code and attempts', async () => {
  const { events, recordExecution } = recording();
  await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store: fakeStore(),
    recordExecution,
  });
  await handleRequest(executeRequest(JSON.stringify({ query: '' })), opEnv, {
    recordExecution,
  });
  await handleRequest(executeRequest('{'), opEnv, { recordExecution });
  await handleRequest(executeRequest('가'.repeat(90000)), opEnv, {
    recordExecution,
  });
  assert.deepEqual(
    events.map((e) => [
      e.outcome,
      e.errorCode,
      e.httpStatus,
      e.providerAttempts,
      e.toolId,
    ]),
    [
      ['error', 'provider_not_connected', 403, 0, 'kakao_search.search_places'],
      ['error', 'invalid_input', 400, 0, 'kakao_search.search_places'],
      ['error', 'invalid_json', 400, 0, 'kakao_search.search_places'],
      ['error', 'payload_too_large', 413, 0, 'kakao_search.search_places'],
    ],
  );
});
test('the response body never includes providerAttempts', async () => {
  const response = await handleRequest(executeRequest(query), opEnv, {
    fetcher: recorder().fetcher,
  });
  assert.deepEqual(Object.keys(await response.json()), ['data']);
});
test('a failing recorder does not change the response and is logged once', async () => {
  const logs = [];
  const run = (options) =>
    handleRequest(executeRequest(query), opEnv, {
      fetcher: recorder().fetcher,
      ...options,
    });
  const plain = await run({});
  const failing = await run({
    recordExecution: async () => {
      throw new Error('disk full');
    },
    log: (line) => logs.push(line),
  });
  assert.equal(failing.status, plain.status);
  assert.deepEqual(await failing.json(), await plain.json());
  assert.deepEqual(logs, [
    'usage_record_failed tool=kakao_search.search_places',
  ]);
});
test('catalog reads, health checks and rejected requests record nothing', async () => {
  const { events, recordExecution } = recording();
  await handleRequest(request('/v1/tools', 'secret'), opEnv, {
    recordExecution,
  });
  await handleRequest(request('/health'), opEnv, { recordExecution });
  await handleRequest(executeRequest(query, 'wrong'), opEnv, {
    recordExecution,
  });
  await handleRequest(
    request('/v1/tools/kakao_search.search_places/execute'),
    opEnv,
    { recordExecution },
  );
  assert.equal(events.length, 0);
});

test('unknown tool names are recorded under a fixed id, not the URL text', async () => {
  const { events, recordExecution } = recording();
  const unknown = new Request(
    `https://gori.test/v1/tools/${'x'.repeat(500)}/execute`,
    {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body: query,
    },
  );
  const response = await handleRequest(unknown, opEnv, { recordExecution });
  assert.equal(response.status, 404);
  assert.deepEqual(
    events.map((e) => [e.toolId, e.errorCode]),
    [['unknown', 'unknown_tool']],
  );
});

test('/mcp is authenticated before any JSON-RPC handling', async () => {
  const post = (
    key,
    body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
  ) =>
    new Request('https://gori.test/mcp', {
      method: 'POST',
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body,
      duplex: 'half',
    });
  const missing = await handleRequest(post(undefined, 'not json'), {
    GORI_API_KEY: 'secret',
  });
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer realm="gori"');
  assert.deepEqual(await missing.json(), { error: 'unauthorized' });
  assert.equal(
    (await handleRequest(post('wrong'), { GORI_API_KEY: 'secret' })).status,
    401,
  );
  assert.equal((await handleRequest(post('secret'), {})).status, 503);
  const ok = await handleRequest(post('secret'), { GORI_API_KEY: 'secret' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.serverInfo.name, 'gori');
});
test('GET /mcp with a valid key is 405 and /health stays public', async () => {
  const response = await handleRequest(
    new Request('https://gori.test/mcp', {
      headers: { authorization: 'Bearer secret' },
    }),
    { GORI_API_KEY: 'secret' },
  );
  assert.equal(response.status, 405);
  assert.equal(
    (await handleRequest(request('/health'), { GORI_API_KEY: 'secret' }))
      .status,
    200,
  );
});

// Monthly quota: a fake store with an in-memory counter.
const quotaStore = ({ limit = null, used = 0 } = {}) => {
  const state = { used, reserved: 0 };
  return {
    state,
    ...fakeStore({ 'A:kakao_search': { restApiKey: 'ws' } }),
    authenticate: async (token) =>
      token === TOKEN
        ? { id: 'key1', workspace_id: 'A', monthly_call_limit: limit }
        : null,
    reserveRate: async () => ({ allowed: true, used: 1 }),
    reserveCall: async (workspace, period, max) => {
      state.reserved += 1;
      if (state.used >= max) return { allowed: false, used: state.used };
      state.used += 1;
      return { allowed: true, used: state.used };
    },
    releaseCall: async () => {
      state.used = Math.max(0, state.used - 1);
    },
  };
};
const resetOf = (response) => response.headers.get('x-gori-quota-reset');

test('quota: a limited workspace key gets the quota headers and no quota field in the body', async () => {
  const response = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store: quotaStore({ limit: 3 }),
    fetcher: recorder().fetcher,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    [
      response.headers.get('x-gori-quota-limit'),
      response.headers.get('x-gori-quota-remaining'),
    ],
    ['3', '2'],
  );
  assert.match(resetOf(response), /^\d{4}-\d{2}-01T00:00:00\.000Z$/);
  assert.deepEqual(await response.json(), { data: { documents: [] } });
});
test('quota: the call after the limit is 429 quota_exceeded with Retry-After and never reaches the provider', async () => {
  const { calls, fetcher } = recorder();
  const store = quotaStore({ limit: 1 });
  assert.equal(
    (
      await handleRequest(executeRequest(query, TOKEN), opEnv, {
        store,
        fetcher,
      })
    ).status,
    200,
  );
  const refused = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store,
    fetcher,
  });
  assert.equal(refused.status, 429);
  assert.deepEqual(await refused.json(), { error: 'quota_exceeded' });
  assert.ok(Number(refused.headers.get('retry-after')) > 0);
  assert.equal(refused.headers.get('x-gori-quota-remaining'), '0');
  assert.equal(calls.length, 1);
});
test('quota: a failed call gives its unit back', async () => {
  const store = quotaStore({ limit: 1 });
  const failing = async () => new Response('no', { status: 500 });
  assert.equal(
    (
      await handleRequest(executeRequest(query, TOKEN), opEnv, {
        store,
        fetcher: failing,
      })
    ).status,
    502,
  );
  assert.equal(store.state.used, 0);
});
test('quota: no limit, or the operator key, means no headers and no counter calls', async () => {
  const store = quotaStore({ limit: null });
  const unlimited = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store,
    fetcher: recorder().fetcher,
  });
  assert.equal(unlimited.headers.get('x-gori-quota-limit'), null);
  const operator = await handleRequest(
    executeRequest(query),
    { ...opEnv, GORI_DEFAULT_MONTHLY_CALLS: '1' },
    { store, fetcher: recorder().fetcher },
  );
  assert.equal(operator.headers.get('x-gori-quota-limit'), null);
  assert.equal(store.state.reserved, 0);
});
test('quota: the default applies when the workspace limit is null, and a workspace limit of 0 overrides a default', async () => {
  const byDefault = quotaStore({ limit: null });
  const r1 = await handleRequest(
    executeRequest(query, TOKEN),
    { ...opEnv, GORI_DEFAULT_MONTHLY_CALLS: '5' },
    { store: byDefault, fetcher: recorder().fetcher },
  );
  assert.equal(r1.headers.get('x-gori-quota-limit'), '5');
  const zero = await handleRequest(
    executeRequest(query, TOKEN),
    { ...opEnv, GORI_DEFAULT_MONTHLY_CALLS: '5' },
    { store: quotaStore({ limit: 0 }), fetcher: recorder().fetcher },
  );
  assert.equal(zero.status, 429);
});
test('quota: the same counter limits MCP tool calls', async () => {
  const store = quotaStore({ limit: 1 });
  const mcp = () =>
    handleRequest(
      new Request('https://gori.test/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'kakao_search_search_places',
            arguments: { query: 'x' },
          },
        }),
      }),
      opEnv,
      { store, fetcher: recorder().fetcher },
    );
  assert.equal((await (await mcp()).json()).result.isError, undefined);
  const refused = (await (await mcp()).json()).result;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^quota_exceeded: /);
});

test('quota: a provider 429 never carries Retry-After, even when the unit could not be released', async () => {
  const store = {
    ...quotaStore({ limit: 1 }),
    releaseCall: async () => {
      throw new Error('db');
    },
  };
  const response = await handleRequest(executeRequest(query, TOKEN), opEnv, {
    store,
    fetcher: async () => new Response('slow down', { status: 429 }),
    log: () => {},
  });
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: 'provider_rate_limited' });
  assert.equal(response.headers.get('retry-after'), null);
});
test('quota: POST /v1/tools/unknown/execute is a plain 404 unknown_tool, even for an exhausted workspace', async () => {
  const store = quotaStore({ limit: 0 });
  const response = await handleRequest(
    new Request('https://gori.test/v1/tools/unknown/execute', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: query,
    }),
    opEnv,
    { store },
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [404, 'unknown_tool'],
  );
  assert.equal(store.state.reserved, 0);
});

// ---- connection-backed tools, end to end ---------------------------------------------------------------------------------------------
const gmailWorld = async ({ labels = ['work'], other = false } = {}) => {
  const store = withAccess({
    ...oauthStore(),
    authenticate: async (token) =>
      token === TOKEN
        ? { id: 'key1', workspace_id: 'A', monthly_call_limit: null }
        : null,
    getProviderCredentials: async () => null,
  });
  for (const label of labels) {
    await store.upsertConnection({
      workspaceId: 'A',
      provider: 'google',
      integration: 'gmail',
      label,
      accountRef: `${label}@example.com`,
      scopes: ['openid', 'email', GMAIL],
      tokens: {
        accessToken: `access-${label}`,
        refreshToken: 'r',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
  }
  if (other)
    await store.upsertConnection({
      workspaceId: 'B',
      provider: 'google',
      integration: 'gmail',
      label: 'theirs',
      accountRef: 't@example.com',
      scopes: ['openid', 'email', GMAIL],
      tokens: {
        accessToken: 'access-theirs',
        refreshToken: 'r',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization });
    return String(url).includes('/messages?')
      ? Response.json({ messages: [{ id: 'm1', threadId: 't1' }] })
      : Response.json({
          id: 'm1',
          threadId: 't1',
          snippet: 'hi',
          payload: {
            headers: [
              { name: 'From', value: 'a@x' },
              { name: 'Subject', value: 'S' },
              { name: 'Date', value: 'D' },
            ],
          },
        });
  };
  return { store, fetcher, calls };
};
const gmailRequest = (body, tool = 'gmail.search_messages') =>
  new Request(`https://gori.test/v1/tools/${tool}/execute`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
    duplex: 'half',
  });

test('a Gmail call with one connection returns messages and no internal fields', async () => {
  const { store, fetcher, calls } = await gmailWorld();
  const response = await handleRequest(
    gmailRequest({ query: 'is:unread' }),
    {},
    { store, fetcher },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, {
    data: {
      messages: [
        {
          id: 'm1',
          thread_id: 't1',
          snippet: 'hi',
          from: 'a@x',
          subject: 'S',
          date: 'D',
        },
      ],
    },
  });
  assert.ok(calls.every((call) => call.auth === 'Bearer access-work'));
});

test('several connections and no name is a 409 listing the labels; naming one works', async () => {
  const { store, fetcher, calls } = await gmailWorld({
    labels: ['work', 'home'],
  });
  const ambiguous = await handleRequest(
    gmailRequest({ query: 'x' }),
    {},
    { store, fetcher },
  );
  assert.equal(ambiguous.status, 409);
  assert.deepEqual(await ambiguous.json(), {
    error: 'connection_required',
    connections: ['home', 'work'],
  });
  assert.equal(calls.length, 0);
  const named = await handleRequest(
    gmailRequest({ query: 'x', connection: 'home' }),
    {},
    { store, fetcher },
  );
  assert.equal(named.status, 200);
  assert.ok(calls.every((call) => call.auth === 'Bearer access-home'));
});

test("a workspace cannot use another workspace's connection by label or id", async () => {
  const { store, fetcher, calls } = await gmailWorld({ other: true });
  const theirs = [...store.connections.values()].find(
    (c) => c.workspaceId === 'B',
  );
  for (const connection of ['theirs', theirs.id]) {
    const response = await handleRequest(
      gmailRequest({ query: 'x', connection }),
      {},
      { store, fetcher },
    );
    assert.deepEqual(
      [response.status, (await response.json()).error],
      [404, 'connection_not_found'],
    );
  }
  assert.equal(calls.length, 0);
});

test('the operator key cannot use connection tools', async () => {
  const { store, fetcher } = await gmailWorld();
  const response = await handleRequest(
    new Request('https://gori.test/v1/tools/gmail.search_messages/execute', {
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      body: JSON.stringify({ query: 'x' }),
      duplex: 'half',
    }),
    { GORI_API_KEY: 'secret' },
    { store, fetcher },
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [403, 'provider_not_connected'],
  );
});

test('the Gmail tools appear in the catalog', async () => {
  const response = await handleRequest(request('/v1/tools', 'secret'), {
    GORI_API_KEY: 'secret',
  });
  const ids = (await response.json()).tools.map((tool) => tool.id);
  assert.ok(
    ids.includes('gmail.search_messages') && ids.includes('gmail.get_message'),
  );
});

test('connection routes need storage and a workspace key', async () => {
  const noStore = await handleRequest(
    new Request('https://gori.test/v1/connections', {
      headers: { authorization: 'Bearer secret' },
    }),
    { GORI_API_KEY: 'secret' },
    { store: undefined },
  );
  assert.equal(noStore.status, 404);
  const { store } = await gmailWorld();
  const operator = await handleRequest(
    new Request('https://gori.test/v1/connections', {
      headers: { authorization: 'Bearer secret' },
    }),
    { GORI_API_KEY: 'secret' },
    { store },
  );
  assert.equal(operator.status, 403);
  const mine = await handleRequest(
    new Request('https://gori.test/v1/connections', {
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
    {},
    { store },
  );
  assert.deepEqual(
    (await mine.json()).connections.map((c) => c.label),
    ['work'],
  );
});

const connectionRequest = (id, init = {}) =>
  new Request(`https://gori.test/v1/connections${id ? `/${id}` : ''}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
    },
    ...(init.body ? { body: JSON.stringify(init.body), duplex: 'half' } : {}),
  });

test('GET /v1/connections and /v1/connections/{id} say which integration a connection belongs to', async () => {
  const { store } = await gmailWorld();
  const [work] = store.connections.keys();
  assert.deepEqual(
    (
      await (await handleRequest(connectionRequest(), {}, { store })).json()
    ).connections.map((c) => [c.provider, c.integration]),
    [['google', 'gmail']],
  );
  assert.equal(
    (await (await handleRequest(connectionRequest(work), {}, { store })).json())
      .integration,
    'gmail',
  );
  const mcp = await handleRequest(
    new Request('https://gori.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_connections', arguments: {} },
      }),
      duplex: 'half',
    }),
    {},
    { store },
  );
  assert.deepEqual(
    (await mcp.json()).result.structuredContent.connections.map((c) => [
      c.provider,
      c.integration,
    ]),
    [['google', 'gmail']],
  );
});

test('PATCH /v1/connections/{id} narrows scopes to ones held, keeping the base scopes, and audits connection.scopes.set', async () => {
  const SEND = 'https://www.googleapis.com/auth/gmail.send';
  const { store } = await gmailWorld();
  const [work] = store.connections.values();
  work.scopes = ['openid', 'email', GMAIL, SEND];
  const patch = (body) =>
    handleRequest(
      connectionRequest(work.id, { method: 'PATCH', body }),
      {},
      { store },
    );
  const narrowed = await patch({ scopes: [SEND] });
  assert.deepEqual(
    [narrowed.status, await narrowed.json()],
    [200, { id: work.id, scopes: ['openid', 'email', SEND] }],
  );
  assert.deepEqual(work.scopes, ['openid', 'email', SEND]);
  assert.deepEqual(store.audit.at(-1), {
    workspaceId: 'A',
    action: 'connection.scopes.set',
    targetId: work.id,
    actor: 'api',
    details: { scopes: ['openid', 'email', SEND], user_id: '' },
  });
  // Widening, keeping only base scopes, nothing, or a malformed body change nothing.
  for (const body of [
    { scopes: [GMAIL] },
    { scopes: ['openid', 'email'] },
    { scopes: [] },
    { scopes: SEND },
    { scopes: [5] },
    { scopes: [SEND], extra: 1 },
  ]) {
    const response = await patch(body);
    assert.deepEqual(
      [JSON.stringify(body), response.status, (await response.json()).error],
      [JSON.stringify(body), 400, 'invalid_input'],
    );
  }
  assert.deepEqual(work.scopes, ['openid', 'email', SEND]);
  const both = await patch({ label: 'office', scopes: [SEND] });
  assert.deepEqual(
    [both.status, await both.json()],
    [200, { id: work.id, label: 'office', scopes: ['openid', 'email', SEND] }],
  );
  assert.equal(work.label, 'office');
});

test('PATCH scopes on a connection whose integration has no permissions to choose, or a pending one, is refused', async () => {
  const { store } = await gmailWorld();
  const naver = await store.upsertConnection({
    workspaceId: 'A',
    provider: 'naver',
    integration: 'naver',
    label: 'n',
    accountRef: 'n1',
    scopes: [],
    tokens: { accessToken: 'a' },
  });
  const custom = await store.upsertConnection({
    workspaceId: 'A',
    provider: 'mcp:s1',
    integration: 'mcp',
    label: 'm',
    accountRef: null,
    scopes: ['read'],
    tokens: { accessToken: 'a' },
  });
  for (const [id, scopes] of [
    [naver.id, []],
    [custom.id, ['read']],
  ]) {
    const response = await handleRequest(
      connectionRequest(id, { method: 'PATCH', body: { scopes } }),
      {},
      { store },
    );
    assert.deepEqual(
      [response.status, (await response.json()).error],
      [400, 'invalid_input'],
    );
  }
  const { id } = await store.createPendingConnection({
    workspaceId: 'A',
    userId: '',
    provider: 'google',
    integration: 'gmail',
    requestedLabel: null,
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
  const pending = await handleRequest(
    connectionRequest(id, { method: 'PATCH', body: { scopes: [GMAIL] } }),
    {},
    { store },
  );
  assert.deepEqual(
    [pending.status, (await pending.json()).error],
    [409, 'connection_pending'],
  );
});

test('PATCH /v1/connections/{id} refuses a label storage would refuse (a C1 control character) with 400, not a 500', async () => {
  const { store } = await gmailWorld();
  const [work] = store.connections.values();
  const response = await handleRequest(
    connectionRequest(work.id, {
      method: 'PATCH',
      body: { label: 'a\u0085b' },
    }),
    {},
    { store },
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [400, 'invalid_input'],
  );
});

test('execute returns the recorded execution id, on success and on an error', async () => {
  const { events, recordExecution } = recording();
  const ok = await handleRequest(
    executeRequest(JSON.stringify({ query: 'x' })),
    opEnv,
    { fetcher: recorder().fetcher, recordExecution },
  );
  assert.equal((await ok.json()).execution_id, events[0].id);
  const bad = await handleRequest(executeRequest(JSON.stringify({})), opEnv, {
    fetcher: recorder().fetcher,
    recordExecution,
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), {
    error: 'invalid_input',
    execution_id: events[1].id,
  });
});

test('execute without recording returns no execution id', async () => {
  const response = await handleRequest(
    executeRequest(JSON.stringify({ query: 'x' })),
    opEnv,
    { fetcher: recorder().fetcher },
  );
  assert.equal('execution_id' in (await response.json()), false);
});

// A workspace with one custom MCP server tool (a write: no readOnlyHint), a remote that counts its calls, and in-memory keys and audit.
const writeWorld = () => {
  const rows = new Map();
  const audit = [];
  let remoteCalls = 0;
  const store = withAccess({
    authenticate: async (token) =>
      token === TOKEN ? { id: 'key1', workspace_id: 'A' } : null,
    reserveRate: async () => ({ allowed: true }),
    listCustomMcpServers: async () => [
      {
        id: 's1',
        slug: 'acme',
        name: 'Acme',
        tools: [
          {
            name: 'make',
            title: '',
            description: '',
            inputSchema: { type: 'object' },
          },
        ],
      },
    ],
    getCustomMcpServer: async () => ({
      url: 'https://mcp.example.com/mcp',
      auth: 'api_key',
      headerName: 'Authorization',
      headerPrefix: 'Bearer',
      apiKey: 'k',
    }),
    getIdempotencyKey: async (workspaceId, key) =>
      rows.get(`${workspaceId}:${key}`) ?? null,
    claimIdempotencyKey: async ({ workspaceId, key, fingerprint, toolId }) => {
      const id = `${workspaceId}:${key}`;
      if (rows.has(id)) return { claimed: false, existing: rows.get(id) };
      rows.set(id, { fingerprint, toolId });
      return { claimed: true };
    },
    finishIdempotencyKey: async (workspaceId, key, outcome) => {
      Object.assign(rows.get(`${workspaceId}:${key}`), outcome, {
        finishedAt: new Date().toISOString(),
      });
    },
    releaseIdempotencyKey: async (workspaceId, key) => {
      rows.delete(`${workspaceId}:${key}`);
    },
    recordAuditEvent: async (event) => {
      audit.push(event);
    },
    listAuditEvents: async () => audit,
  });
  const fetcher = async (url, init) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    const body = JSON.parse(init.body);
    if (!('id' in body)) return new Response(null, { status: 202 });
    let result = {};
    if (body.method === 'initialize')
      result = {
        protocolVersion: '2025-06-18',
        capabilities: {},
        serverInfo: { name: 'r', version: '1' },
      };
    if (body.method === 'tools/call') {
      remoteCalls += 1;
      result = { content: [{ type: 'text', text: 'made' }] };
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  };
  return {
    store,
    fetcher,
    audit,
    recordExecution: async () => {},
    remoteCalls: () => remoteCalls,
  };
};
const makeRequest = (headers) =>
  new Request('https://gori.test/v1/tools/mcp.acme.make/execute', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify({ x: 1 }),
    duplex: 'half',
  });
const callMcp = (name, args) =>
  new Request('https://gori.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    duplex: 'half',
  });

test('the execute route reads Idempotency-Key and answers a replay with the header', async () => {
  const w = writeWorld();
  const first = await handleRequest(
    makeRequest({ 'idempotency-key': 'k1' }),
    {},
    w,
  );
  assert.equal(first.status, 200);
  const { execution_id: executionId } = await first.json();
  const second = await handleRequest(
    makeRequest({ 'idempotency-key': 'k1' }),
    {},
    w,
  );
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(await second.json(), {
    replayed: true,
    execution_id: executionId,
  });
  assert.equal(w.remoteCalls(), 1);
  assert.equal(
    (await handleRequest(makeRequest({ 'idempotency-key': 'bad key' }), {}, w))
      .status,
    400,
  );
});

test('/mcp passes idempotency_key to runTool and reports a replay', async () => {
  const w = writeWorld();
  const run = async () =>
    (
      await (
        await handleRequest(
          callMcp('mcp_acme_make', { idempotency_key: 'k2' }),
          {},
          w,
        )
      ).json()
    ).result;
  assert.equal((await run()).isError, undefined);
  const replay = await run();
  assert.match(replay.content[0].text, /^already_done: /);
  assert.equal(replay._meta['gori/replayed'], true);
  assert.equal(w.remoteCalls(), 1);
});

test('a tool.write audit event records actor api and the end user', async () => {
  const w = writeWorld();
  await handleRequest(
    makeRequest({ 'idempotency-key': 'k3', 'gori-user-id': 'user-7' }),
    {},
    w,
  );
  const [event] = await w.store.listAuditEvents({ workspaceId: 'A' });
  assert.equal(event.action, 'tool.write');
  assert.equal(event.actor, 'api');
  assert.equal(event.workspaceId, 'A');
  assert.equal(event.details.user_id, 'user-7');
  assert.equal(event.details.tool_id, 'mcp.acme.make');
});

test('the operator key ignores a key on a read tool', async () => {
  const { fetcher } = recorder();
  const response = await handleRequest(
    new Request(
      'https://gori.test/v1/tools/kakao_search.search_places/execute',
      {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'idempotency-key': 'k1' },
        body: query,
        duplex: 'half',
      },
    ),
    opEnv,
    { fetcher },
  );
  assert.equal(response.status, 200);
});
