import test from 'node:test';
import { withAccess } from './integration-helpers.js';
import { tools as catalog } from '../src/catalog.js';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.js';
import { runTool } from '../src/run.js';
import { fakeStore as oauthStore, GMAIL } from './oauth-helpers.js';

const TOKEN = `gori_${'a'.repeat(64)}`;
const principal = (scope) => ({
  kind: 'workspace',
  workspaceId: 'w1',
  apiKeyId: 'k1',
  scope,
  credentials: {
    get: async () => ({ secrets: { restApiKey: 'r' } }),
    missing: { status: 403, error: 'provider_not_connected' },
  },
});

// A store whose one key has the given scope, with a Gmail connection so connection-backed calls could succeed.
async function world(scope) {
  const store = withAccess({
    ...oauthStore(),
    authenticate: async (token) =>
      token === TOKEN
        ? { id: 'key1', workspace_id: 'A', monthly_call_limit: null, scope }
        : null,
    getProviderCredentials: async () => ({ restApiKey: 'r' }),
  });
  await store.upsertConnection({
    workspaceId: 'A',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'w@example.com',
    scopes: ['openid', 'email', GMAIL],
    tokens: {
      accessToken: 'access-work',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  const events = [];
  const fetched = [];
  const send = (path, { method = 'GET', body } = {}) =>
    handleRequest(
      new Request(`https://gori.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body), duplex: 'half' } : {}),
      }),
      { GORI_PUBLIC_URL: 'https://gori.test' },
      {
        store,
        fetcher: async (url) => {
          fetched.push(String(url));
          return Response.json({ documents: [] });
        },
        recordExecution: async (event) => {
          events.push(event);
        },
        log: () => {},
      },
    );
  const rpc = (method, params) =>
    send('/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
    });
  return { store, events, fetched, send, rpc };
}

test('a tool outside the scope is refused with 403, recorded, and touches neither quota nor provider', async () => {
  const events = [];
  let reserved = 0;
  let fetched = 0;
  const result = await runTool({
    principal: principal(['dart.*']),
    toolId: 'kakao_search.search_places',
    input: { query: 'x' },
    channel: 'http',
    log: () => {},
    fetcher: async () => {
      fetched += 1;
      return Response.json({});
    },
    recordExecution: async (event) => {
      events.push(event);
    },
    quota: {
      limit: 10,
      reserve: async () => {
        reserved += 1;
        return { allowed: true, used: 1 };
      },
      release: async () => {},
    },
  });
  assert.deepEqual([result.status, result.error], [403, 'tool_not_allowed']);
  assert.deepEqual(
    [events.length, events[0].errorCode, events[0].httpStatus],
    [1, 'tool_not_allowed', 403],
  );
  assert.deepEqual([reserved, fetched], [0, 0]);
});

test('GET /v1/tools shows a scoped key only its tools', async () => {
  const scoped = await world(['kakao_search.search_places']);
  assert.deepEqual(
    (await (await scoped.send('/v1/tools')).json()).tools.map(
      (tool) => tool.id,
    ),
    ['kakao_search.search_places'],
  );
  const all = await world(null);
  assert.equal(
    (await (await all.send('/v1/tools')).json()).tools.length,
    catalog.length,
  );
});

test('connection routes refuse a scope without connection tools', async () => {
  const kakao = await world(['kakao_search.*']);
  for (const [path, init] of [
    ['/v1/connections', {}],
    ['/v1/connections/start', { method: 'POST', body: { provider: 'gmail' } }],
  ]) {
    const response = await kakao.send(path, init);
    assert.deepEqual(
      [response.status, await response.json()],
      [403, { error: 'tool_not_allowed' }],
      path,
    );
  }
  const gmail = await world(['gmail.*']);
  assert.equal((await gmail.send('/v1/connections')).status, 200);
});

test('tools/list hides tools and list_connections outside the scope', async () => {
  const dart = await world(['dart.*']);
  assert.deepEqual(
    (await (await dart.rpc('tools/list')).json()).result.tools.map(
      (tool) => tool.name,
    ),
    [
      'dart_list_disclosures',
      'dart_get_company',
      'dart_get_financial_accounts',
      'dart_get_financial_statements',
      'dart_get_financial_ratios',
      'dart_get_dividends',
      'dart_get_executives',
      'dart_get_employees',
      'dart_get_largest_shareholders',
      'dart_get_capital_changes',
      'dart_get_treasury_stock',
      'dart_get_major_holdings',
      'dart_get_insider_holdings',
    ],
  );
  const gmail = await world(['gmail.get_message']);
  assert.deepEqual(
    (await (await gmail.rpc('tools/list')).json()).result.tools.map(
      (tool) => tool.name,
    ),
    ['gmail_get_message', 'list_connections', 'get_approval'],
  );
});

test('MCP tools/call outside the scope is tool_not_allowed and recorded', async () => {
  const dart = await world(['dart.*']);
  const called = (
    await (
      await dart.rpc('tools/call', {
        name: 'gmail_get_message',
        arguments: { id: 'm1' },
      })
    ).json()
  ).result;
  assert.equal(called.isError, true);
  assert.match(called.content[0].text, /^tool_not_allowed: /);
  assert.deepEqual(
    dart.events.map((event) => event.errorCode),
    ['tool_not_allowed'],
  );
  assert.deepEqual(dart.fetched, []);
  const listed = (
    await (
      await dart.rpc('tools/call', { name: 'list_connections', arguments: {} })
    ).json()
  ).result;
  assert.equal(listed.isError, true);
  assert.match(listed.content[0].text, /^tool_not_allowed: /);
  assert.ok(!JSON.stringify(listed).includes('w@example.com'));
});
