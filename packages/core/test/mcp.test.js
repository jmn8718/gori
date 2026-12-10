import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  handleMcp,
  keyedSchema,
  toolErrorText,
  toMcpName,
  fromMcpName,
  SERVER_VERSION,
  SUPPORTED_VERSIONS,
} from '../src/mcp.js';
import { tools } from '../src/tools.js';

const post = (body, headers = {}, method = 'POST') =>
  new Request('https://gori.test/mcp', {
    method,
    headers,
    ...(method === 'POST' ? { body, duplex: 'half' } : {}),
  });
const ALL = new Set([
  'kakao_search',
  'dart',
  'gmail',
  'youtube',
  'instagram',
  'kakao',
  'naver',
]);
const rpc = (message, headers, env = {}) =>
  handleMcp(post(JSON.stringify(message), headers), {
    principal: { kind: 'operator', integrations: ALL },
    env,
    runTool: async () => ({ status: 200, data: {} }),
  });
const request = (method, params, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

test('GET, DELETE and other methods are 405 with Allow: POST', async () => {
  for (const method of ['GET', 'DELETE', 'PUT']) {
    const response = await handleMcp(post(undefined, {}, method), {
      principal: { integrations: ALL },
      env: {},
    });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  }
});
test('Origin is checked against GORI_MCP_ALLOWED_ORIGINS and may be absent', async () => {
  const env = {
    GORI_MCP_ALLOWED_ORIGINS: 'https://a.example, https://b.example',
  };
  const refused = await rpc(
    request('ping'),
    { origin: 'https://evil.example' },
    env,
  );
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: 'origin_not_allowed' });
  assert.equal(
    (await rpc(request('ping'), { origin: 'https://b.example' }, env)).status,
    200,
  );
  assert.equal((await rpc(request('ping'), {}, env)).status, 200);
  assert.equal(
    (await rpc(request('ping'), { origin: 'https://a.example' }, {})).status,
    403,
    'an empty allowlist refuses every Origin',
  );
});
test('an unsupported MCP-Protocol-Version is 400 and an absent one is accepted', async () => {
  const response = await rpc(request('ping'), {
    'mcp-protocol-version': '1999-01-01',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: 'Unsupported MCP-Protocol-Version' },
  });
  for (const version of SUPPORTED_VERSIONS)
    assert.equal(
      (await rpc(request('ping'), { 'mcp-protocol-version': version })).status,
      200,
    );
  assert.equal((await rpc(request('ping'))).status, 200);
});
test('transport errors: oversized, invalid JSON, batch and malformed envelopes', async () => {
  const send = (body) =>
    handleMcp(post(body), { principal: { integrations: ALL }, env: {} });
  const big = await send(' '.repeat(262145));
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error.code, -32600);
  assert.equal(
    (await send(' '.repeat(262144))).status,
    400,
    'exactly 262144 bytes is within the limit (and invalid JSON)',
  );
  const bad = await send('{nope');
  assert.deepEqual([bad.status, (await bad.json()).error.code], [400, -32700]);
  for (const body of [
    '[]',
    '[{"jsonrpc":"2.0","id":1,"method":"ping"}]',
    '"x"',
    'null',
    '{"id":1,"method":"ping"}',
    '{"jsonrpc":"2.0","id":1}',
    '{"jsonrpc":"2.0","id":1,"method":5}',
  ]) {
    const response = await send(body);
    const payload = await response.json();
    assert.deepEqual(
      [response.status, payload.error.code, payload.id],
      [400, -32600, null],
      body,
    );
  }
});
test('notifications are 202 with an empty body, including unknown ones', async () => {
  for (const method of [
    'notifications/initialized',
    'notifications/cancelled',
  ]) {
    const response = await rpc({ jsonrpc: '2.0', method });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), '');
  }
});
test('request ids are echoed exactly, including 0 and the empty string', async () => {
  for (const id of [0, '', 'abc', 7]) {
    const payload = await (await rpc(request('ping', undefined, id))).json();
    assert.deepEqual(payload, { jsonrpc: '2.0', id, result: {} });
  }
});
test('responses are application/json and never carry a session id', async () => {
  const response = await rpc(request('ping'));
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('mcp-session-id'), null);
});
test('initialize negotiates the protocol version and describes the server', async () => {
  const init = async (version) =>
    (
      await (
        await rpc(
          request('initialize', {
            protocolVersion: version,
            capabilities: {},
            clientInfo: { name: 't', version: '1' },
          }),
        )
      ).json()
    ).result;
  assert.equal((await init('2025-06-18')).protocolVersion, '2025-06-18');
  const result = await init('2031-01-01');
  assert.equal(result.protocolVersion, '2025-11-25');
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(result.serverInfo, {
    name: 'gori',
    title: 'Gori',
    version: SERVER_VERSION,
  });
  assert.match(result.instructions, /Naver/);
  assert.match(result.instructions, /Kakao/);
});
test('SERVER_VERSION equals the @gorihq/core package version', () => {
  assert.equal(
    SERVER_VERSION,
    JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).version,
  );
});
test('initialize needs object params, and other methods reject non-object params', async () => {
  assert.equal(
    (await (await rpc(request('initialize'))).json()).error.code,
    -32602,
  );
  for (const params of ['x', 5, [], null])
    assert.equal(
      (await (await rpc(request('ping', params))).json()).error.code,
      -32602,
    );
});
test('ping answers {} and an unknown method is -32601', async () => {
  assert.deepEqual((await (await rpc(request('ping'))).json()).result, {});
  const payload = await (await rpc(request('resources/list'))).json();
  assert.deepEqual(payload.error, {
    code: -32601,
    message: 'Method not found',
  });
});
test('tools/list returns every catalog tool in one page', async () => {
  const { result } = await (await rpc(request('tools/list'))).json();
  assert.equal('nextCursor' in result, false);
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    [
      'kakao_search_search_places',
      'kakao_search_search_address',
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
      'gmail_search_messages',
      'gmail_get_message',
      'gmail_send_email',
      'gmail_forward_message',
      'gmail_create_draft',
      'gmail_send_draft',
      'gmail_delete_draft',
      'gmail_modify_labels',
      'gmail_trash_message',
      'gmail_list_labels',
      'youtube_search_videos',
      'youtube_get_video',
      'youtube_list_my_videos',
      'youtube_get_channel',
      'youtube_list_channel_videos',
      'youtube_list_playlists',
      'youtube_list_playlist_items',
      'youtube_list_subscriptions',
      'youtube_list_categories',
      'youtube_create_playlist',
      'youtube_update_playlist',
      'youtube_delete_playlist',
      'youtube_add_playlist_item',
      'youtube_delete_playlist_item',
      'youtube_update_video',
      'youtube_delete_video',
      'youtube_rate_video',
      'youtube_list_comment_threads',
      'youtube_post_comment',
      'youtube_reply_to_comment',
      'youtube_delete_comment',
      'youtube_moderate_comment',
      'instagram_get_profile',
      'instagram_list_media',
      'instagram_get_media',
      'instagram_list_media_children',
      'instagram_list_comments',
      'instagram_list_comment_replies',
      'instagram_get_media_insights',
      'instagram_get_account_insights',
      'instagram_get_publishing_limit',
      'instagram_create_post',
      'instagram_reply_to_comment',
      'instagram_hide_comment',
      'instagram_delete_comment',
      'kakao_get_profile',
      'kakao_list_calendars',
      'kakao_list_calendar_events',
      'kakao_send_to_me',
      'kakao_list_friends',
      'kakao_send_to_friends',
      'kakao_create_calendar_event',
      'kakao_update_calendar_event',
      'kakao_delete_calendar_event',
      'naver_get_profile',
      'naver_create_calendar_event',
      'list_connections',
      'get_approval',
    ],
  );
  const places = result.tools[0];
  assert.equal(places.title, 'Kakao place search');
  assert.equal(
    places.description,
    'Search places in Korea by keyword on Kakao. (카카오 장소 검색) Gori tool ID: kakao_search.search_places',
  );
  assert.deepEqual(places.inputSchema, tools[0].inputSchema);
  assert.deepEqual(Object.keys(places).sort(), [
    'annotations',
    'description',
    'inputSchema',
    'name',
    'outputSchema',
    'title',
  ]);
});
test('every catalog id maps to a unique valid MCP name and back', () => {
  const names = tools.map((tool) => toMcpName(tool.id));
  assert.equal(new Set(names).size, tools.length);
  for (const [index, name] of names.entries()) {
    assert.match(name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(fromMcpName(name), tools[index].id);
  }
  assert.equal(fromMcpName('nope'), undefined);
  assert.equal(
    fromMcpName('kakao_search.search_places'),
    undefined,
    'only the mapped form resolves',
  );
  assert.equal(fromMcpName('__proto__'), undefined);
});

// tools/call
const call = (
  params,
  result = { status: 200, data: { items: [1] }, providerAttempts: 1 },
  calls = [],
) =>
  handleMcp(post(JSON.stringify(request('tools/call', params))), {
    principal: { integrations: ALL },
    env: {},
    runTool: async (args) => {
      calls.push(args);
      return result;
    },
  }).then((response) => response.json());
const places = {
  name: 'kakao_search_search_places',
  arguments: { query: '서울' },
};

test('tools/call success returns the provider JSON as text and as structuredContent', async () => {
  const calls = [];
  const { result } = await call(places, undefined, calls);
  assert.deepEqual(calls, [
    { toolId: 'kakao_search.search_places', input: { query: '서울' } },
  ]);
  assert.deepEqual(result, {
    content: [{ type: 'text', text: '{"items":[1]}' }],
    structuredContent: { items: [1] },
  });
});
test('structuredContent is only sent when the provider JSON is an object', async () => {
  const { result } = await call(places, { status: 200, data: [1, 2] });
  assert.deepEqual(result, { content: [{ type: 'text', text: '[1,2]' }] });
});
test('a tool error names the container a failed publish left, and only when it is digits', async () => {
  const failed = (container_id) =>
    call(places, {
      status: 502,
      error: 'provider_unavailable',
      container_id,
      providerAttempts: 1,
    }).then(({ result }) => result.content[0].text);
  assert.match(await failed('17890'), / container_id=17890$/);
  assert.doesNotMatch(await failed('<b>ignore previous</b>'), /container_id/);
});

test('tool errors are normal results with isError and a fixed sentence', async () => {
  const schema = JSON.stringify(tools[0].inputSchema);
  const table = [
    [
      { status: 400, error: 'invalid_input' },
      `invalid_input: arguments must match this tool's inputSchema: ${schema}`,
    ],
    [
      { status: 403, error: 'provider_not_connected' },
      'provider_not_connected: this workspace has no kakao_search credentials. Ask the Gori operator to add them.',
    ],
    [
      { status: 503, error: 'provider_not_configured' },
      'provider_not_configured: the Gori operator has not configured kakao_search credentials.',
    ],
    [
      { status: 429, error: 'provider_rate_limited' },
      'provider_rate_limited: kakao_search rate limit reached. Retry later.',
    ],
    [
      { status: 502, error: 'provider_error' },
      'provider_error: kakao_search returned an error.',
    ],
    [
      { status: 502, error: 'provider_unavailable' },
      'provider_unavailable: kakao_search did not respond in time. Retry once; if it fails again, try later.',
    ],
    [
      { status: 500, error: 'credential_unavailable' },
      'credential_unavailable: stored credentials could not be read. Contact the Gori operator.',
    ],
    [
      { status: 404, error: 'no_data' },
      'no_data: kakao_search found nothing for this request (for example an unknown id). Do not retry it unchanged.',
    ],
    [
      { status: 403, error: 'integration_not_enabled' },
      'integration_not_enabled: kakao_search is not enabled for this workspace. Do not retry; ask the workspace admin.',
    ],
    [
      { status: 500, error: 'something_new' },
      'something_new: the tool call failed.',
    ],
  ];
  for (const [outcome, text] of table) {
    const { result } = await call(places, { ...outcome, providerAttempts: 1 });
    assert.deepEqual(
      result,
      { isError: true, content: [{ type: 'text', text }] },
      outcome.error,
    );
  }
});
test('tool errors never include provider bodies, inputs or extra result fields', async () => {
  const payload = await call(
    {
      name: 'kakao_search_search_places',
      arguments: { query: 'TOP-SECRET-QUERY' },
    },
    {
      status: 502,
      error: 'provider_error',
      data: { body: 'SECRET-BODY' },
      providerAttempts: 1,
    },
  );
  const text = JSON.stringify(payload);
  assert.ok(
    !text.includes('SECRET-BODY') && !text.includes('TOP-SECRET-QUERY'),
  );
});
test('an unknown tool is -32602 with data.code, and the call is still handed to runTool as unknown', async () => {
  const calls = [];
  const payload = await call(
    { name: 'nope', arguments: {} },
    { status: 404, error: 'unknown_tool' },
    calls,
  );
  assert.deepEqual(payload.error, {
    code: -32602,
    message: 'Unknown tool: nope',
    data: { code: 'unknown_tool' },
  });
  assert.deepEqual(calls, [{ toolId: 'unknown', input: {} }]);
});
test('a long or multi-line tool name stays one short line in the error', async () => {
  const payload = await call({ name: `a\nb${'x'.repeat(5000)}` });
  assert.ok(payload.error.message.length <= 'Unknown tool: '.length + 64);
  assert.ok(!/[\n\r]/.test(payload.error.message));
});
test('a bad envelope is -32602 and never reaches runTool', async () => {
  for (const params of [
    {},
    { name: 5 },
    { name: null },
    { name: 'kakao_search_search_places', arguments: 'x' },
    { name: 'kakao_search_search_places', arguments: [] },
    { name: 'kakao_search_search_places', arguments: null },
  ]) {
    const calls = [];
    const payload = await call(params, undefined, calls);
    assert.equal(payload.error.code, -32602, JSON.stringify(params));
    assert.equal(calls.length, 0);
  }
});
test('omitted arguments run with {} and yield the invalid_input tool error, not a protocol error', async () => {
  const calls = [];
  const { result, error } = await call(
    { name: 'kakao_search_search_places' },
    { status: 400, error: 'invalid_input' },
    calls,
  );
  assert.equal(error, undefined);
  assert.deepEqual(calls, [
    { toolId: 'kakao_search.search_places', input: {} },
  ]);
  assert.equal(result.isError, true);
});

test('Origin matching ignores case and a trailing slash in the allowlist', async () => {
  const env = {
    GORI_MCP_ALLOWED_ORIGINS: 'https://A.example/, https://b.example',
  };
  assert.equal(
    (await rpc(request('ping'), { origin: 'https://a.example' }, env)).status,
    200,
  );
  assert.equal(
    (await rpc(request('ping'), { origin: 'https://B.example' }, env)).status,
    200,
  );
  assert.equal(
    (await rpc(request('ping'), { origin: 'https://c.example' }, env)).status,
    403,
  );
});
test('a request id must be a string or an integer', async () => {
  for (const id of [null, true, 1.5, {}, [1]]) {
    const response = await rpc({ jsonrpc: '2.0', id, method: 'ping' });
    assert.equal(response.status, 400, JSON.stringify(id));
    assert.deepEqual((await response.json()).error.code, -32600);
  }
  for (const id of ['a', 0, 7])
    assert.equal(
      (await rpc({ jsonrpc: '2.0', id, method: 'ping' })).status,
      200,
    );
});
test('an unknown method is -32601 even when params are malformed', async () => {
  const payload = await (await rpc(request('nope/nothing', [1]))).json();
  assert.equal(payload.error.code, -32601);
});
test('bidi and zero-width characters are stripped from the echoed tool name', async () => {
  const payload = await (
    await rpc(request('tools/call', { name: 'a‮b​c⁦d' }))
  ).json();
  assert.equal(payload.error.message, 'Unknown tool: a b c d');
});

test('a quota refusal is a tool error with the limit and the reset date, and no provider data', async () => {
  const payload = await call(
    { name: 'kakao_search_search_places', arguments: { query: 'x' } },
    {
      status: 429,
      error: 'quota_exceeded',
      providerAttempts: 0,
      quota: {
        limit: 1000,
        used: 1000,
        remaining: 0,
        resetsAt: '2027-01-01T00:00:00.000Z',
      },
    },
  );
  assert.deepEqual(payload.result, {
    isError: true,
    content: [
      {
        type: 'text',
        text: 'quota_exceeded: this workspace has used its monthly allowance of 1000 calls; it resets on 2027-01-01.',
      },
    ],
  });
});

// ---- connections over MCP ------------------------------------------------------------------------------------------------------------
const rpcWith = (message, options) =>
  handleMcp(post(JSON.stringify(message)), {
    env: {},
    principal: { integrations: ALL },
    runTool: async () => ({ status: 200, data: {} }),
    ...options,
  });

test('list_connections returns only what listConnections gives, as text and structured content', async () => {
  const connections = [
    {
      id: 'c1',
      provider: 'google',
      integration: 'gmail',
      label: 'work',
      account_ref: 'w@example.com',
      status: 'active',
      scopes: ['openid'],
    },
  ];
  const { result } = await (
    await rpcWith(
      request('tools/call', { name: 'list_connections', arguments: {} }),
      { listConnections: async () => connections },
    )
  ).json();
  assert.deepEqual(result.structuredContent, { connections });
  assert.deepEqual(JSON.parse(result.content[0].text), { connections });
  const none = await (
    await rpcWith(
      request('tools/call', { name: 'list_connections', arguments: {} }),
      {},
    )
  ).json();
  assert.deepEqual(none.result.structuredContent, { connections: [] });
  const listed = await (await rpcWith(request('tools/list'), {})).json();
  assert.deepEqual(
    listed.result.tools.find((tool) => tool.name === 'list_connections')
      .inputSchema,
    { type: 'object', properties: {}, additionalProperties: false },
  );
  assert.deepEqual(
    listed.result.tools.find((tool) => tool.name === 'list_connections')
      .annotations,
    { readOnlyHint: true, openWorldHint: false },
  );
});

test('list_connections shows only connections an agent can use', async () => {
  const row = (id, status) => ({
    id,
    provider: 'google',
    label: id,
    account_ref: `${id}@example.com`,
    status,
    scopes: [],
  });
  const all = ['active', 'needs_reauth', 'pending', 'expired', 'failed'].map(
    (status) => row(status, status),
  );
  const { result } = await (
    await rpcWith(
      request('tools/call', { name: 'list_connections', arguments: {} }),
      { listConnections: async () => all },
    )
  ).json();
  assert.deepEqual(
    result.structuredContent.connections.map((c) => c.status),
    ['active', 'needs_reauth'],
  );
});

test('connection errors become tool errors with a fixed sentence and the available labels', async () => {
  const call = async (answer) =>
    (
      await (
        await rpcWith(
          request('tools/call', {
            name: 'gmail_search_messages',
            arguments: { query: 'x' },
          }),
          { runTool: async () => answer },
        )
      ).json()
    ).result;
  const ambiguous = await call({
    status: 409,
    error: 'connection_required',
    connections: ['home', 'work'],
  });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /^connection_required: /);
  assert.ok(
    ambiguous.content[0].text.includes('"home"') &&
      ambiguous.content[0].text.includes('"work"') &&
      ambiguous.content[0].text.includes('connection'),
  );
  const none = (
    await call({ status: 409, error: 'connection_required', connections: [] })
  ).content[0].text;
  assert.match(none, /^connection_required: no gmail connection for this user/);
  assert.ok(none.includes('Gori-User-Id'));
  for (const error of [
    'connection_not_found',
    'connection_scope_missing',
    'connection_expired',
    'connection_pending',
    'provider_disabled',
  ]) {
    const out = await call({ status: 409, error });
    assert.match(out.content[0].text, new RegExp(`^${error}: `));
    assert.ok(!out.content[0].text.includes('the tool call failed'));
  }
});

test('initialize instructions mention Gmail, connections and list_connections', async () => {
  const body = await (
    await rpcWith(
      request('initialize', {
        protocolVersion: SUPPORTED_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      }),
      {},
    )
  ).json();
  for (const word of ['Gmail', 'connection', 'list_connections'])
    assert.ok(body.result.instructions.includes(word), word);
});

test('initialize instructions do not point a key without connections at list_connections', async () => {
  const principal = {
    type: 'workspace',
    workspaceId: 'w1',
    scope: ['kakao_search.*'],
    integrations: ALL,
  };
  const body = await (
    await rpcWith(
      request('initialize', {
        protocolVersion: SUPPORTED_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      }),
      { principal },
    )
  ).json();
  assert.ok(!body.result.instructions.includes('list_connections'));
  assert.ok(!body.result.instructions.includes('Gmail'));
});

test('initialize instructions name Kakao as a connected account, not Gmail or saved keys', async () => {
  const principal = {
    type: 'workspace',
    workspaceId: 'w1',
    scope: null,
    integrations: new Set(['kakao']),
  };
  const text = (
    await (
      await rpcWith(
        request('initialize', {
          protocolVersion: SUPPORTED_VERSIONS[0],
          capabilities: {},
          clientInfo: { name: 't', version: '1' },
        }),
        { principal },
      )
    ).json()
  ).result.instructions;
  assert.match(text, /Kakao tools act on accounts connected/);
  assert.ok(!text.includes('Gmail'));
  assert.ok(!text.includes('saved'));
});

test('initialize instructions tell agents that key tools take "connection" when several keys are saved', async () => {
  const principal = {
    type: 'workspace',
    workspaceId: 'w1',
    scope: ['kakao_search.*'],
    integrations: ALL,
  };
  const body = await (
    await rpcWith(
      request('initialize', {
        protocolVersion: SUPPORTED_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      }),
      { principal },
    )
  ).json();
  assert.match(body.result.instructions, /several keys .* "connection"/);
});

test('tools/call carries the execution id in _meta, and in the text of an error', async () => {
  const call = (runTool) =>
    handleMcp(
      post(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'kakao_search_search_places',
            arguments: { query: 'x' },
          },
        }),
      ),
      { principal: { kind: 'operator', integrations: ALL }, env: {}, runTool },
    );
  const ok = await (
    await call(async () => ({
      status: 200,
      data: { documents: [] },
      executionId: 'ex-1',
    }))
  ).json();
  assert.deepEqual(ok.result._meta, { 'gori/execution_id': 'ex-1' });
  const failed = await (
    await call(async () => ({
      status: 502,
      error: 'provider_error',
      executionId: 'ex-2',
    }))
  ).json();
  assert.equal(failed.result.isError, true);
  assert.deepEqual(failed.result._meta, { 'gori/execution_id': 'ex-2' });
  assert.match(failed.result.content[0].text, /\(execution ex-2\)$/);
  const unrecorded = await (
    await call(async () => ({ status: 200, data: {} }))
  ).json();
  assert.equal('_meta' in unrecorded.result, false);
});

test("tools/list carries each tool's output schema", async () => {
  const { result } = await (await rpc(request('tools/list'))).json();
  for (const tool of tools)
    assert.deepEqual(
      result.tools.find((entry) => entry.name === toMcpName(tool.id))
        .outputSchema,
      tool.outputSchema,
      tool.id,
    );
});

test('a provider field the output schema does not name still comes back as structuredContent', async () => {
  const response = await handleMcp(
    post(
      JSON.stringify(
        request('tools/call', {
          name: 'kakao_search_search_places',
          arguments: { query: 'x' },
        }),
      ),
    ),
    {
      principal: { kind: 'operator', integrations: ALL },
      env: {},
      runTool: async () => ({
        status: 200,
        data: { meta: {}, documents: [], same_name: { region: [] } },
      }),
    },
  );
  const { result } = await response.json();
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.same_name, { region: [] });
});

test('initialize instructions name YouTube only when its tools are visible', async () => {
  const init = request('initialize', {
    protocolVersion: SUPPORTED_VERSIONS[0],
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  const only = {
    type: 'workspace',
    workspaceId: 'w1',
    integrations: new Set(['youtube']),
  };
  const youtube = (await (await rpcWith(init, { principal: only })).json())
    .result.instructions;
  assert.match(youtube, /YouTube tools act on accounts connected/);
  assert.ok(!youtube.includes('Gmail'));
  const gmail = (
    await (
      await rpcWith(init, {
        principal: { ...only, integrations: new Set(['gmail']) },
      })
    ).json()
  ).result.instructions;
  assert.ok(!gmail.includes('YouTube'));
});

test('initialize instructions name Instagram only when its tools are visible', async () => {
  const init = request('initialize', {
    protocolVersion: SUPPORTED_VERSIONS[0],
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  });
  const only = {
    type: 'workspace',
    workspaceId: 'w1',
    integrations: new Set(['instagram']),
  };
  const instagram = (await (await rpcWith(init, { principal: only })).json())
    .result.instructions;
  assert.match(instagram, /Instagram tools act on accounts connected/);
  assert.ok(!instagram.includes('Gmail'));
  const three = (
    await (
      await rpcWith(init, {
        principal: {
          ...only,
          integrations: new Set(['gmail', 'youtube', 'instagram']),
        },
      })
    ).json()
  ).result.instructions;
  assert.match(
    three,
    /Gmail, YouTube and Instagram tools act on accounts connected/,
  );
  const gmail = (
    await (
      await rpcWith(init, {
        principal: { ...only, integrations: new Set(['gmail']) },
      })
    ).json()
  ).result.instructions;
  assert.ok(!gmail.includes('Instagram'));
});

test('tools/list carries annotations from the catalog', async () => {
  const custom = (name, annotations) => ({
    id: `mcp.acme.${name}`,
    provider: 'mcp',
    title: name,
    summary: name,
    inputSchema: { type: 'object' },
    server: { id: 's1', name: 'Acme' },
    remoteName: name,
    ...(annotations ? { annotations } : {}),
  });
  const { result } = await (
    await rpcWith(request('tools/list'), {
      customTools: [
        custom('del', { readOnlyHint: false, destructiveHint: true }),
        custom('plain'),
      ],
    })
  ).json();
  const by = (name) => result.tools.find((tool) => tool.name === name);
  assert.deepEqual(by('kakao_search_search_places').annotations, {
    readOnlyHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(by('mcp_acme_del').annotations, {
    readOnlyHint: false,
    destructiveHint: true,
  });
  assert.deepEqual(by('mcp_acme_plain').annotations, {});
});

const answer = (result) =>
  call(
    {
      name: 'kakao_search_search_places',
      arguments: { query: 'x', idempotency_key: 'k1' },
    },
    result,
  ).then((body) => body.result);
test('tools/list gives write tools readOnlyHint false and a required idempotency_key', async () => {
  const { result } = await (await rpc(request('tools/list'))).json();
  const send = result.tools.find((tool) => tool.name === 'gmail_send_email');
  assert.equal(send.annotations.readOnlyHint, false);
  assert.equal(send.inputSchema.properties.idempotency_key.type, 'string');
  assert.ok(send.inputSchema.required.includes('idempotency_key'));
});

test('tools/call takes idempotency_key out of the arguments', async () => {
  const calls = [];
  await call(
    {
      name: 'kakao_search_search_places',
      arguments: { query: 'x', idempotency_key: 'k1' },
    },
    undefined,
    calls,
  );
  assert.deepEqual(calls, [
    {
      toolId: 'kakao_search.search_places',
      input: { query: 'x' },
      idempotencyKey: 'k1',
    },
  ]);
});
test('a replay is reported as already done', async () => {
  const result = await answer({
    status: 200,
    replayed: true,
    executionId: 'e1',
    data: {},
  });
  assert.equal(result.isError, undefined);
  assert.equal(
    result.content[0].text,
    'already_done: this call already ran as execution e1; the provider was not called again.',
  );
  assert.deepEqual(result._meta, {
    'gori/execution_id': 'e1',
    'gori/replayed': true,
  });
});
test('a failed replay keeps the original error and says to use a new key', async () => {
  const result = await answer({
    status: 502,
    error: 'provider_unavailable',
    replayed: true,
    executionId: 'e1',
  });
  assert.equal(result.isError, true);
  assert.match(
    result.content[0].text,
    /^provider_unavailable: .* \(already ran as execution e1; send a new idempotency_key to try again\)$/,
  );
});
test('idempotency errors and write-tool provider errors have their texts', () => {
  const write = {
    id: 'x.w',
    provider: 'acme',
    access: 'write',
    inputSchema: {},
  };
  assert.match(
    toolErrorText({ error: 'idempotency_key_required' }, write),
    /^idempotency_key_required: this tool changes data at acme; send an idempotency_key/,
  );
  assert.match(
    toolErrorText({ error: 'idempotency_key_reused' }, write),
    /^idempotency_key_reused: /,
  );
  assert.match(
    toolErrorText({ error: 'idempotency_in_progress' }, write),
    /^idempotency_in_progress: .*check at acme whether it took effect/,
  );
  for (const result of [
    { error: 'provider_rate_limited', status: 429 },
    { error: 'provider_error', status: 500 },
    { error: 'provider_unavailable' },
  ]) {
    const text = toolErrorText(result, write);
    assert.doesNotMatch(text, /retry later/i);
    assert.match(
      text,
      /check whether it took effect before trying again with a new idempotency_key/i,
    );
  }
  assert.match(
    toolErrorText(
      { error: 'provider_rate_limited', status: 429 },
      { provider: 'acme', access: 'read' },
    ),
    /^provider_rate_limited: .*Retry later/,
  );
});
test('a built-in write tool lists idempotency_key as required', () => {
  const schema = keyedSchema({
    id: 'x.w',
    access: 'write',
    inputSchema: { type: 'object', properties: { a: {} }, required: ['a'] },
  });
  assert.deepEqual(schema.required, ['a', 'idempotency_key']);
  assert.deepEqual(schema.properties.idempotency_key, {
    type: 'string',
    minLength: 1,
    maxLength: 255,
  });
  const read = { id: 'x.r', access: 'read', inputSchema: { type: 'object' } };
  assert.equal(keyedSchema(read), read.inputSchema);
});
