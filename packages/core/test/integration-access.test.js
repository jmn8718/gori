import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.js';
import { onlyPublic } from './integration-helpers.js';
import { usePlugins } from '../src/plugins.js';

// A plugin that refuses every new connection (plugins.js `admit`), as a full connection limit would.
const full = (t) => {
  usePlugins([
    { name: 'full', admit: async ({ kind }) => kind !== 'connection' },
  ]);
  t.after(() => usePlugins([]));
};

const TOKEN = `gori_${'a'.repeat(64)}`;
const OPERATOR = 'o'.repeat(32);

// A fake store: one workspace key, and key resolution that follows the same rules as the real store (own key if set, else the
// platform key). `open` are the public integrations of the startup config; every other one is private.
function world({ open = [], platform = {}, own = {} } = {}) {
  onlyPublic(open);
  const state = {
    platform: { ...platform },
    own: { ...own },
    used: 0,
    executions: [],
  };
  const store = {
    authenticate: async (token) =>
      token === TOKEN
        ? { id: 'k1', workspace_id: 'w1', scope: null, monthly_call_limit: 10 }
        : null,
    resolveCredentials: async (workspaceId, provider) => {
      const secrets = state.own[provider] ?? state.platform[provider];
      return secrets ? { secrets } : null;
    },
    getPlatformCredentials: async (provider) =>
      state.platform[provider] ?? null,
    listCustomMcpServers: async () => [],
    reserveCall: async (workspaceId, period, max) => {
      if (state.used >= max) return { allowed: false, used: state.used };
      state.used += 1;
      return { allowed: true, used: state.used };
    },
    releaseCall: async () => {
      state.used -= 1;
    },
    reserveRate: async () => ({ allowed: true }),
    listConnections: async () => [],
  };
  const fetched = [];
  const fetcher = async (url, options) => {
    fetched.push(options.headers);
    return Response.json({ documents: [] });
  };
  const recordExecution = async (event) => {
    state.executions.push(event);
  };
  return { state, store, fetched, fetcher, recordExecution };
}
const execute = (tool, key = TOKEN, input = { query: '서울' }) =>
  new Request(`https://gori.test/v1/tools/${tool}/execute`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify(input),
    duplex: 'half',
  });
const get = (path, key = TOKEN) =>
  new Request(`https://gori.test${path}`, {
    headers: { authorization: `Bearer ${key}` },
  });
const mcp = (method, key = TOKEN) =>
  new Request('https://gori.test/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params:
        method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 't', version: '1' },
            }
          : {},
    }),
  });

test('a workspace calling a private integration gets 403 integration_not_enabled before quota and provider', async () => {
  const w = world({
    open: ['dart'],
    platform: { kakao_search: { restApiKey: 'p' } },
  });
  const response = await handleRequest(
    execute('kakao_search.search_places'),
    {},
    w,
  );
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.deepEqual(
    { ...body, execution_id: typeof body.execution_id },
    { error: 'integration_not_enabled', execution_id: 'string' },
  );
  assert.equal(w.fetched.length, 0);
  assert.equal(w.state.used, 0);
  assert.equal(w.state.executions[0].errorCode, 'integration_not_enabled');
});

test('tool lists hide integrations the caller cannot use', async () => {
  const w = world({ open: ['dart'] });
  const listed = (
    await (await handleRequest(get('/v1/tools'), {}, w)).json()
  ).tools.map((tool) => tool.id);
  assert.deepEqual(listed, [
    'dart.list_disclosures',
    'dart.get_company',
    'dart.get_financial_accounts',
    'dart.get_financial_statements',
    'dart.get_financial_ratios',
    'dart.get_dividends',
    'dart.get_executives',
    'dart.get_employees',
    'dart.get_largest_shareholders',
    'dart.get_capital_changes',
    'dart.get_treasury_stock',
    'dart.get_major_holdings',
    'dart.get_insider_holdings',
  ]);
  const tools = (
    await (await handleRequest(mcp('tools/list'), {}, w)).json()
  ).result.tools.map((tool) => tool.name);
  assert.ok(
    tools.length > 0 && !tools.some((name) => name.startsWith('kakao_search')),
    JSON.stringify(tools),
  );
  assert.ok(
    !tools.includes('list_connections'),
    'no connection tool without gmail',
  );
  const { instructions } = (
    await (await handleRequest(mcp('initialize'), {}, w)).json()
  ).result;
  assert.ok(
    instructions.includes('OpenDART') && !instructions.includes('Kakao'),
    instructions,
  );
});

test('the workspace uses its own key, else the platform key', async () => {
  const w = world({
    open: ['kakao_search'],
    platform: { kakao_search: { restApiKey: 'platform' } },
  });
  await handleRequest(execute('kakao_search.search_places'), {}, w);
  w.state.own.kakao_search = { restApiKey: 'own' };
  await handleRequest(execute('kakao_search.search_places'), {}, w);
  assert.deepEqual(
    w.fetched.map((headers) => headers.Authorization),
    ['KakaoAK platform', 'KakaoAK own'],
  );
});

test('the operator key uses platform keys and gets no private integration', async () => {
  const env = { GORI_API_KEY: OPERATOR };
  const w = world({
    open: ['kakao_search'],
    platform: {
      kakao_search: { restApiKey: 'platform' },
      dart: { apiKey: 'd' },
    },
  });
  assert.equal(
    (
      await handleRequest(
        execute('kakao_search.search_places', OPERATOR),
        env,
        w,
      )
    ).status,
    200,
  );
  assert.equal(w.fetched[0].Authorization, 'KakaoAK platform');
  const off = await handleRequest(
    execute('dart.get_company', OPERATOR, { corp_code: '00126380' }),
    env,
    w,
  );
  assert.deepEqual(
    [off.status, (await off.json()).error],
    [403, 'integration_not_enabled'],
  );
  onlyPublic(['kakao_search', 'dart']);
  delete w.state.platform.dart;
  const dart = await handleRequest(
    execute('dart.get_company', OPERATOR, { corp_code: '00126380' }),
    env,
    w,
  );
  assert.deepEqual(
    [dart.status, (await dart.json()).error],
    [503, 'provider_not_configured'],
  );
  assert.equal(w.fetched.length, 1);
});

test('environment keys are ignored', async () => {
  const env = { GORI_API_KEY: OPERATOR, KAKAO_REST_API_KEY: 'from-env' };
  const w = world({ open: ['kakao_search'] });
  const response = await handleRequest(
    execute('kakao_search.search_places', OPERATOR),
    env,
    w,
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [503, 'provider_not_configured'],
  );
  assert.equal(w.fetched.length, 0);
});

test('starting a connection for a provider that is not allowed gives 403 integration_not_enabled', async () => {
  const w = world({ open: ['kakao_search'] });
  const response = await handleRequest(
    new Request('https://gori.test/v1/connections/start', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ provider: 'gmail' }),
    }),
    { GORI_PUBLIC_URL: 'https://gori.test' },
    w,
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [403, 'integration_not_enabled'],
  );
});

test('the operator without storage has no platform key to use, and never an environment key', async () => {
  onlyPublic(['kakao_search']);
  const response = await handleRequest(
    execute('kakao_search.search_places', OPERATOR),
    { GORI_API_KEY: OPERATOR, KAKAO_REST_API_KEY: 'from-env' },
    { fetcher: async () => Response.json({}) },
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [503, 'provider_not_configured'],
  );
});

test('starting a connection at the connection limit gives 403 connection_limit_reached', async (t) => {
  const w = world({ open: ['gmail'] });
  w.store.getWorkspace = async (id) => ({ id });
  full(t);
  const response = await handleRequest(
    new Request('https://gori.test/v1/connections/start', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ provider: 'gmail' }),
    }),
    { GORI_PUBLIC_URL: 'https://gori.test' },
    w,
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [403, 'connection_limit_reached'],
  );
});

test('a workspace with YouTube but not Gmail may start a YouTube connection, not a Gmail one', async (t) => {
  const start = (w, provider) =>
    handleRequest(
      new Request('https://gori.test/v1/connections/start', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ provider }),
      }),
      { GORI_PUBLIC_URL: 'https://gori.test' },
      w,
    );
  // Past the integration check, the next refusal is the connection limit: proof the guard let it through.
  const youtube = world({ open: ['youtube'] });
  youtube.store.getWorkspace = async (id) => ({ id });
  full(t);
  const through = await start(youtube, 'youtube');
  assert.deepEqual(
    [through.status, (await through.json()).error],
    [403, 'connection_limit_reached'],
  );
  const gmail = await start(youtube, 'gmail');
  assert.deepEqual(
    [gmail.status, (await gmail.json()).error],
    [403, 'integration_not_enabled'],
  );
  const onlyGmail = world({ open: ['gmail'] });
  const refused = await start(onlyGmail, 'youtube');
  assert.deepEqual(
    [refused.status, (await refused.json()).error],
    [403, 'integration_not_enabled'],
  );
  const google = await start(onlyGmail, 'google');
  assert.deepEqual(
    [google.status, (await google.json()).error],
    [400, 'invalid_input'],
  );
});

test('GET /v1/tools marks every built-in read and a custom tool by its server hints', async () => {
  const w = world({ open: ['kakao_search', 'mcp'] });
  const tool = (name, annotations) => ({
    name,
    title: '',
    description: '',
    inputSchema: { type: 'object' },
    ...(annotations ? { annotations } : {}),
  });
  w.store.listCustomMcpServers = async () => [
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme',
      tools: [tool('plain'), tool('look', { readOnlyHint: true })],
    },
  ];
  const { tools } = await (await handleRequest(get('/v1/tools'), {}, w)).json();
  const access = Object.fromEntries(
    tools.map((entry) => [entry.id, entry.access]),
  );
  assert.deepEqual(access, {
    'kakao_search.search_places': 'read',
    'kakao_search.search_address': 'read',
    'mcp.acme.plain': 'write',
    'mcp.acme.look': 'read',
  });
});
