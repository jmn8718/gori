import test from 'node:test';
import assert from 'node:assert/strict';
import {
  McpServerError,
  callRemoteTool,
  catalogOf,
  discoverTools,
  loadCustomMcp,
  parseApiKey,
  parseHeaderName,
  parseHeaderPrefix,
  parseMcpUrl,
  slugBase,
} from '../src/custom-mcp.js';

const URL_ = 'https://mcp.example.com/mcp';
const SECRET = 'sk-remote-do-not-leak';

// A remote MCP server. `sse` answers as an event stream; `tools` is what tools/list returns (in pages of `pageSize`).
export function remote({
  sse = false,
  tools = [
    {
      name: 'echo',
      description: 'Echo',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ],
  pageSize = 100,
  session = 'sess-1',
  status,
  call,
} = {}) {
  const seen = [];
  const closed = [];
  const fetcher = async (url, init) => {
    if (init.method === 'DELETE') {
      closed.push(init.headers);
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), headers: init.headers, body });
    if (status) return new Response('{"secret":"remote body"}', { status });
    if (!('id' in body)) return new Response(null, { status: 202 });
    let result;
    if (body.method === 'initialize')
      result = {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'remote', version: '1' },
      };
    else if (body.method === 'tools/list') {
      const start = Number(body.params?.cursor ?? 0);
      result = {
        tools: tools.slice(start, start + pageSize),
        ...(start + pageSize < tools.length
          ? { nextCursor: String(start + pageSize) }
          : {}),
      };
    } else if (body.method === 'tools/call')
      result = call
        ? call(body.params)
        : {
            content: [
              { type: 'text', text: `you said ${body.params.arguments.text}` },
            ],
          };
    const message = { jsonrpc: '2.0', id: body.id, result };
    const headers = {
      ...(session && body.method === 'initialize'
        ? { 'mcp-session-id': session }
        : {}),
    };
    if (!sse) return Response.json(message, { headers });
    // A progress notification first, then the answer, and the stream stays open.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`,
          ),
        );
        controller.enqueue(
          new TextEncoder().encode(
            `id: 1\ndata: ${JSON.stringify(message)}\n\n`,
          ),
        );
      },
    });
    return new Response(stream, {
      headers: { ...headers, 'content-type': 'text/event-stream' },
    });
  };
  return { fetcher, seen, closed };
}
const server = (over) => ({
  url: URL_,
  auth: 'api_key',
  headerName: 'Authorization',
  headerPrefix: 'Bearer',
  apiKey: SECRET,
  ...over,
});

test('parseMcpUrl accepts public https URLs only', () => {
  assert.equal(
    parseMcpUrl(' https://mcp.example.com/mcp?x=1#frag '),
    'https://mcp.example.com/mcp?x=1',
  );
  for (const bad of [
    'http://mcp.example.com/mcp',
    'ftp://x.example',
    'https://user:pw@mcp.example.com',
    'https://localhost/mcp',
    'https://api.localhost',
    'https://printer.local',
    'https://db.internal',
    'https://db.internal./mcp',
    'https://intranet./',
    'https://127.0.0.1/mcp',
    'https://10.0.0.5',
    'https://2130706433/',
    'https://0x7f.1/',
    'https://[::1]/',
    'https://[fd00::1]/',
    'https://intranet',
    'not a url',
    42,
    '',
    `https://x.example/${'a'.repeat(1000)}`,
  ]) {
    assert.throws(() => parseMcpUrl(bad), RangeError, String(bad));
  }
});

test('header, prefix and key rules', () => {
  assert.equal(parseHeaderName(' X-API-Key '), 'X-API-Key');
  for (const bad of [
    '',
    'Content-Type',
    'mcp-session-id',
    'Host',
    'bad header',
    'a:b',
    'x'.repeat(101),
  ])
    assert.throws(() => parseHeaderName(bad), RangeError, bad);
  assert.equal(parseHeaderPrefix(undefined), '');
  assert.equal(parseHeaderPrefix(' Bearer '), 'Bearer');
  assert.throws(() => parseHeaderPrefix('a\nb'), RangeError);
  assert.throws(() => parseHeaderPrefix('x'.repeat(51)), RangeError);
  assert.equal(parseApiKey(' k '), 'k');
  for (const bad of ['', '  ', 'a\r\nInjected: 1', 'x'.repeat(2001), 5])
    assert.throws(() => parseApiKey(bad), RangeError);
  // The longest valid body fits the 4096-byte cap on admin and dashboard requests.
  const longest = {
    name: '한'.repeat(100),
    url: parseMcpUrl(`https://x.example/${'a'.repeat(982)}`),
    auth: 'api_key',
    api_key: parseApiKey('k'.repeat(2000)),
    header_name: parseHeaderName('H'.repeat(100)),
    header_prefix: parseHeaderPrefix('p'.repeat(50)),
  };
  assert.equal(longest.url.length, 1000);
  assert.ok(new TextEncoder().encode(JSON.stringify(longest)).length <= 4096);
  assert.equal(slugBase('Acme MCP!'), 'acmemcp');
  assert.equal(slugBase('한글'), 'server');
  assert.equal(slugBase('A'.repeat(30)), 'a'.repeat(20));
});

for (const sse of [false, true]) {
  test(`discoverTools initializes, carries the session, pages through tools/list (${sse ? 'SSE' : 'JSON'})`, async () => {
    const tools = Array.from({ length: 3 }, (_, i) => ({
      name: `t${i}`,
      title: `T${i}`,
      description: 'd',
      inputSchema: { type: 'object' },
    }));
    const { fetcher, seen, closed } = remote({ sse, tools, pageSize: 2 });
    const found = await discoverTools(server(), 'acme', fetcher);
    assert.deepEqual(
      found.tools.map((tool) => tool.name),
      ['t0', 't1', 't2'],
    );
    assert.equal(found.skipped, 0);
    assert.deepEqual(
      seen.map((request) => request.body.method),
      ['initialize', 'notifications/initialized', 'tools/list', 'tools/list'],
    );
    assert.equal(
      seen[0].headers.authorization ?? seen[0].headers.Authorization,
      `Bearer ${SECRET}`,
    );
    assert.equal(seen[0].headers['mcp-session-id'], undefined);
    for (const later of seen.slice(1)) {
      assert.equal(later.headers['mcp-session-id'], 'sess-1');
      assert.equal(later.headers['mcp-protocol-version'], '2025-06-18');
    }
    assert.match(seen[0].headers.accept, /text\/event-stream/);
    assert.deepEqual(
      closed.map((headers) => headers['mcp-session-id']),
      ['sess-1'],
      'the session is closed once done',
    );
  });
}

test('discoverTools skips invalid, too long and colliding names, and replaces a schema that is not an object schema', async () => {
  const { fetcher } = remote({
    tools: [
      { name: 'ok', inputSchema: { type: 'array' } },
      { name: 'bad name' },
      { name: 'a.b' },
      { name: 'a_b' },
      { name: 'x'.repeat(60) },
      null,
    ],
  });
  const found = await discoverTools(
    server({ auth: 'none', apiKey: undefined }),
    'acme',
    fetcher,
  );
  assert.deepEqual(
    found.tools.map((tool) => [tool.name, tool.inputSchema]),
    [
      ['ok', { type: 'object' }],
      ['a.b', { type: 'object' }],
    ],
  );
  assert.equal(found.skipped, 4);
});

test('no authentication sends no auth header; a key without prefix is sent alone under its header', async () => {
  const none = remote();
  await discoverTools(
    server({ auth: 'none', apiKey: undefined }),
    'acme',
    none.fetcher,
  );
  assert.ok(
    !JSON.stringify(none.seen.map((request) => request.headers)).includes(
      'Bearer',
    ),
  );
  const bare = remote();
  await discoverTools(
    server({ headerName: 'X-API-Key', headerPrefix: '' }),
    'acme',
    bare.fetcher,
  );
  assert.equal(bare.seen[0].headers['X-API-Key'], SECRET);
});

test('remote failures become fixed reasons, never the remote body', async () => {
  const cases = [
    [remote({ status: 401 }).fetcher, 'unauthorized'],
    [remote({ status: 403 }).fetcher, 'unauthorized'],
    [remote({ status: 500 }).fetcher, 'rejected'],
    [remote({ status: 404 }).fetcher, 'rejected'],
    [
      async () => {
        throw new TypeError('getaddrinfo ENOTFOUND');
      },
      'unreachable',
    ],
    [
      async () =>
        new Response('<html>not json</html>', {
          headers: { 'content-type': 'text/html' },
        }),
      'invalid_response',
    ],
    [
      async (url, init) =>
        Response.json({
          jsonrpc: '2.0',
          id: JSON.parse(init.body).id,
          error: { code: -32000, message: 'secret detail' },
        }),
      'rejected',
    ],
    [
      async () => Response.json({ jsonrpc: '2.0', id: 999, result: {} }),
      'invalid_response',
    ],
    [async () => new Response('x'.repeat(1024 * 1024 + 1)), 'invalid_response'],
  ];
  for (const [fetcher, reason] of cases) {
    await assert.rejects(discoverTools(server(), 'acme', fetcher), (error) => {
      assert.ok(error instanceof McpServerError);
      assert.equal(error.reason, reason);
      assert.ok(!error.message.includes('secret'));
      return true;
    });
  }
});

test('the client never follows redirects and always sets a timeout', async () => {
  const { fetcher, seen } = remote();
  const inits = [];
  await discoverTools(server(), 'acme', async (url, init) => {
    inits.push(init);
    return fetcher(url, init);
  });
  assert.ok(seen.length > 0);
  for (const init of inits) {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test('a session is closed even when the request in it fails; a server without sessions gets no DELETE', async () => {
  const failing = remote({ call: () => ({ nope: 1 }) });
  await assert.rejects(callRemoteTool(server(), 'echo', {}, failing.fetcher), {
    reason: 'invalid_response',
  });
  assert.equal(failing.closed.length, 1);
  const stateless = remote({ session: null });
  await callRemoteTool(server(), 'echo', { text: 'x' }, stateless.fetcher);
  assert.deepEqual(stateless.closed, []);
  assert.ok(
    stateless.seen.every(
      (request) => request.headers['mcp-session-id'] === undefined,
    ),
  );
});

test('callRemoteTool passes arguments and returns content, structuredContent and isError only', async () => {
  const { fetcher, seen } = remote({
    sse: true,
    call: (params) => ({
      content: [{ type: 'text', text: 'boom' }],
      structuredContent: { n: params.arguments.n },
      isError: true,
      extra: 'dropped',
    }),
  });
  const result = await callRemoteTool(server(), 'echo', { n: 2 }, fetcher);
  assert.deepEqual(result, {
    content: [{ type: 'text', text: 'boom' }],
    structuredContent: { n: 2 },
    isError: true,
  });
  assert.deepEqual(seen.at(-1).body.params, {
    name: 'echo',
    arguments: { n: 2 },
  });
  await assert.rejects(
    callRemoteTool(
      server(),
      'echo',
      {},
      remote({ call: () => ({ nope: 1 }) }).fetcher,
    ),
    { reason: 'invalid_response' },
  );
});

test('catalogOf names tools mcp.<slug>.<name>', () => {
  const [tool] = catalogOf([
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme MCP',
      tools: [
        {
          name: 'list.items',
          title: '',
          description: '',
          inputSchema: { type: 'object' },
        },
      ],
    },
  ]);
  assert.deepEqual(tool, {
    id: 'mcp.acme.list.items',
    provider: 'mcp',
    title: 'list.items',
    summary: 'list.items on Acme MCP.',
    description: 'Acme MCP',
    inputSchema: {
      type: 'object',
      properties: {
        idempotency_key: tool.inputSchema.properties.idempotency_key,
      },
    },
    server: { id: 's1', name: 'Acme MCP' },
    remoteName: 'list.items',
    idempotencyInput: true,
  });
});

test('loadCustomMcp: calls a tool, refuses non-object input, maps failures and unreadable keys', async () => {
  const stored = {
    id: 's1',
    slug: 'acme',
    name: 'Acme',
    tools: [
      {
        name: 'echo',
        title: '',
        description: '',
        inputSchema: { type: 'object' },
      },
    ],
  };
  const logs = [];
  const store = (get = async () => server()) => ({
    listCustomMcpServers: async () => [stored],
    getCustomMcpServer: get,
  });
  const custom = await loadCustomMcp({
    store: store(),
    workspaceId: 'w1',
    fetcher: remote().fetcher,
  });
  const [tool] = custom.tools;
  assert.deepEqual(await custom.call(tool, { text: 'hi' }), {
    status: 200,
    data: { content: [{ type: 'text', text: 'you said hi' }] },
    providerAttempts: 1,
  });
  for (const input of [null, [], 'x'])
    assert.deepEqual(await custom.call(tool, input), {
      status: 400,
      error: 'invalid_input',
      providerAttempts: 0,
    });
  const down = await loadCustomMcp({
    store: store(),
    workspaceId: 'w1',
    fetcher: async () => {
      throw new Error('down');
    },
  });
  assert.deepEqual(await down.call(tool, {}), {
    status: 502,
    error: 'provider_unavailable',
    providerAttempts: 1,
  });
  const refused = await loadCustomMcp({
    store: store(),
    workspaceId: 'w1',
    fetcher: remote({ status: 401 }).fetcher,
  });
  assert.deepEqual(await refused.call(tool, {}), {
    status: 502,
    error: 'provider_error',
    providerAttempts: 1,
  });
  const gone = await loadCustomMcp({
    store: store(async () => null),
    workspaceId: 'w1',
  });
  assert.deepEqual(await gone.call(tool, {}), {
    status: 404,
    error: 'unknown_tool',
    providerAttempts: 0,
  });
  const unreadable = Object.assign(new Error('x'), {
    name: 'CredentialUnavailableError',
    keyId: 'k0',
  });
  const locked = await loadCustomMcp({
    store: store(async () => {
      throw unreadable;
    }),
    workspaceId: 'w1',
    log: (line) => logs.push(line),
  });
  assert.deepEqual(await locked.call(tool, {}), {
    status: 500,
    error: 'credential_unavailable',
    providerAttempts: 0,
  });
  assert.deepEqual(logs, [
    'credential_unavailable workspace=w1 mcp_server=s1 key=k0',
  ]);
});

test('discoverTools keeps an object output schema and drops any other', async () => {
  const tools = [
    {
      name: 'typed',
      inputSchema: { type: 'object' },
      outputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
      },
    },
    {
      name: 'odd',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'string' },
    },
    { name: 'none', inputSchema: { type: 'object' } },
  ];
  const found = await discoverTools(
    server(),
    'acme',
    remote({ tools }).fetcher,
  );
  assert.deepEqual(
    found.tools.map((tool) => tool.outputSchema),
    [
      { type: 'object', properties: { text: { type: 'string' } } },
      undefined,
      undefined,
    ],
  );
  const [entry] = catalogOf([
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme',
      auth: 'api_key',
      tools: found.tools.slice(0, 1),
    },
  ]);
  assert.deepEqual(entry.outputSchema, tools[0].outputSchema);
});

test('listing keeps only boolean hints', async () => {
  const tools = [
    {
      name: 'x',
      inputSchema: { type: 'object' },
      annotations: {
        readOnlyHint: true,
        destructiveHint: 'yes',
        title: 'T',
        idempotentHint: false,
      },
    },
    { name: 'y', inputSchema: { type: 'object' } },
  ];
  const found = await discoverTools(
    server(),
    'acme',
    remote({ tools }).fetcher,
  );
  assert.deepEqual(found.tools[0].annotations, {
    readOnlyHint: true,
    idempotentHint: false,
  });
  assert.equal('annotations' in found.tools[1], false);
  const [entry, plain] = catalogOf([
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme',
      auth: 'api_key',
      tools: found.tools,
    },
  ]);
  assert.deepEqual(entry.annotations, {
    readOnlyHint: true,
    idempotentHint: false,
  });
  assert.equal('annotations' in plain, false);
});

test('a custom tool without idempotency_key lists it as optional', () => {
  const [tool] = catalogOf([
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme',
      tools: [
        {
          name: 'echo',
          title: '',
          description: '',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
          },
        },
      ],
    },
  ]);
  assert.equal(tool.idempotencyInput, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), [
    'text',
    'idempotency_key',
  ]);
  assert.equal(tool.inputSchema.required, undefined);
});

test('a custom tool that declares idempotency_key gets it passed through', async () => {
  const remoteSchema = {
    type: 'object',
    properties: { idempotency_key: { type: 'string' } },
  };
  const [tool] = catalogOf([
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme',
      tools: [
        { name: 'echo', title: '', description: '', inputSchema: remoteSchema },
      ],
    },
  ]);
  assert.equal(tool.idempotencyInput, false);
  assert.deepEqual(tool.inputSchema, remoteSchema);
  const calls = [];
  const { handleMcp } = await import('../src/mcp.js');
  const response = await handleMcp(
    new Request('https://gori.test/mcp', {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'mcp_acme_echo', arguments: { idempotency_key: 'k1' } },
      }),
    }),
    {
      principal: { integrations: new Set(['mcp']) },
      customTools: [tool],
      runTool: async (args) => {
        calls.push(args);
        return { status: 200, data: { content: [] } };
      },
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [
    { toolId: 'mcp.acme.echo', input: { idempotency_key: 'k1' } },
  ]);
});
