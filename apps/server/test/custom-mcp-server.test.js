import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { periodOf } from '@gorihq/core/quota';
import { createHandler } from '../src/handler.js';
import { onlyPublic } from '../../../packages/core/test/integration-helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'gori-custom-mcp-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const ADMIN = 'a'.repeat(40);
const REMOTE = 'https://mcp.example.com/mcp';
const SECRET = 'sk-remote-do-not-leak';

// A remote MCP server at REMOTE that wants `Authorization: Bearer SECRET` (unless `open`). `seen` records every request to it.
function remote({
  open = false,
  tools = [
    {
      name: 'echo',
      title: 'Echo',
      description: 'Repeat the text.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ],
} = {}) {
  const state = { seen: [], down: false, tools, closed: 0 };
  const fetcher = async (url, init) => {
    if (!String(url).startsWith(REMOTE))
      throw new Error(`unexpected request to ${url}`);
    if (init.method === 'DELETE') {
      state.closed += 1;
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(init.body);
    state.seen.push({ headers: init.headers, body });
    if (state.down) throw new TypeError('fetch failed');
    if (!open && init.headers.Authorization !== `Bearer ${SECRET}`)
      return new Response('{"error":"bad key, remote detail"}', {
        status: 401,
      });
    if (!('id' in body)) return new Response(null, { status: 202 });
    const result =
      body.method === 'initialize'
        ? {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'r', version: '1' },
          }
        : body.method === 'tools/list'
          ? { tools: state.tools }
          : {
              content: [
                { type: 'text', text: `echo: ${body.params.arguments.text}` },
              ],
              structuredContent: { text: body.params.arguments.text },
            };
    return Response.json(
      { jsonrpc: '2.0', id: body.id, result },
      {
        headers: body.method === 'initialize' ? { 'mcp-session-id': 's1' } : {},
      },
    );
  };
  return { state, fetcher };
}

async function world(file, options) {
  const env = {
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: join(dir, file),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    GORI_ADMIN_KEY: ADMIN,
    GORI_DEFAULT_MONTHLY_CALLS: '100',
  };
  const store = await openStore(env);
  const server = remote(options);
  const handler = createHandler(env, { store, fetcher: server.fetcher });
  const texts = [];
  const send = async (method, path, { body, token = ADMIN } = {}) => {
    const response = await handler(
      new Request(`https://gori.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    texts.push(text);
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
  const ws = await store.createWorkspace('Acme');
  // Custom MCP is an integration like the others: here the only public one (installed after createHandler, which installs gori.config.js).
  onlyPublic(['mcp']);
  const { token } = await store.createApiKey(ws.id, 'agent');
  const base = `/v1/admin/workspaces/${ws.id}/mcp-servers`;
  return { store, server, send, texts, ws, token, base };
}
const ADD = { name: 'Acme MCP', url: REMOTE, auth: 'api_key', api_key: SECRET };

test('an admin adds a custom MCP server with an API key, and an agent uses its tools over HTTP and MCP', async () => {
  const { store, server, send, texts, ws, token, base } =
    await world('flow.sqlite');
  try {
    const added = await send('POST', base, { body: ADD });
    assert.equal(added.status, 201);
    assert.deepEqual(
      {
        ...added.json,
        id: undefined,
        created_at: undefined,
        updated_at: undefined,
      },
      {
        id: undefined,
        slug: 'acmemcp',
        name: 'Acme MCP',
        url: REMOTE,
        auth: 'api_key',
        header_name: 'Authorization',
        header_prefix: 'Bearer',
        has_key: true,
        created_at: undefined,
        updated_at: undefined,
        skipped: 0,
        tools: [
          {
            id: 'mcp.acmemcp.echo',
            name: 'echo',
            title: 'Echo',
            description: 'Repeat the text.',
          },
        ],
      },
    );
    assert.equal(
      server.state.seen[0].headers.Authorization,
      `Bearer ${SECRET}`,
    );
    assert.deepEqual(
      (await send('GET', base)).json.map((entry) => entry.name),
      ['Acme MCP'],
    );

    const listed = await send('GET', '/v1/tools', { token });
    assert.deepEqual(
      listed.json.tools.map((tool) => tool.id),
      ['mcp.acmemcp.echo'],
      'no integration is enabled, so only the custom tool shows',
    );
    assert.deepEqual(listed.json.tools[0].server, {
      id: added.json.id,
      name: 'Acme MCP',
    });
    assert.deepEqual(
      Object.keys(listed.json.tools[0].inputSchema.properties),
      ['text'],
      'HTTP does not show the field Gori added',
    );
    assert.equal(listed.json.tools[0].remoteName, undefined);

    const http = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token,
      body: { text: '안녕' },
    });
    assert.deepEqual(
      [http.status, http.json.data],
      [
        200,
        {
          content: [{ type: 'text', text: 'echo: 안녕' }],
          structuredContent: { text: '안녕' },
        },
      ],
    );
    assert.equal(
      await store.getCallUsage(ws.id, periodOf()),
      1,
      'a custom tool call counts toward the monthly allowance',
    );

    const mcpList = await send('POST', '/mcp', {
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.deepEqual(
      mcpList.json.result.tools.map((tool) => tool.name),
      ['mcp_acmemcp_echo'],
    );
    const init = await send('POST', '/mcp', {
      token,
      body: {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 't', version: '1' },
        },
      },
    });
    assert.match(init.json.result.instructions, /mcp_\*/);
    const mcpCall = await send('POST', '/mcp', {
      token,
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mcp_acmemcp_echo', arguments: { text: 'hi' } },
      },
    });
    assert.deepEqual(mcpCall.json.result, {
      content: [{ type: 'text', text: 'echo: hi' }],
      structuredContent: { text: 'hi' },
      _meta: {
        'gori/execution_id': mcpCall.json.result._meta['gori/execution_id'],
      },
    });
    assert.ok(mcpCall.json.result._meta['gori/execution_id']);
    assert.equal(
      server.state.closed,
      3,
      'saving and each call close their session',
    );

    const executions = await store.listExecutions({ workspaceId: ws.id });
    assert.deepEqual(
      executions.map((row) => [row.tool_id, row.outcome]).sort(),
      [
        ['mcp.acmemcp.echo', 'success'],
        ['mcp.acmemcp.echo', 'success'],
      ],
    );

    // The remote server goes down: a fixed error, recorded, and the unit given back.
    server.state.down = true;
    const failed = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token,
      body: { text: 'x' },
    });
    assert.deepEqual(
      [
        failed.status,
        failed.json.error,
        await store.getCallUsage(ws.id, periodOf()),
      ],
      [502, 'provider_unavailable', 2],
    );
    const mcpFailed = await send('POST', '/mcp', {
      token,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mcp_acmemcp_echo', arguments: {} },
      },
    });
    assert.equal(mcpFailed.json.result.isError, true);
    assert.match(
      mcpFailed.json.result.content[0].text,
      /^provider_unavailable: Acme MCP did not respond in time\. Check whether it took effect before trying again with a new idempotency_key\. \(execution [0-9a-f-]{36}\)$/,
    );
    server.state.down = false;

    const removed = await send('DELETE', `${base}/${added.json.id}`);
    assert.deepEqual(
      [removed.status, removed.json],
      [200, { id: added.json.id }],
    );
    assert.deepEqual(
      (await send('GET', '/v1/tools', { token })).json.tools,
      [],
    );
    const gone = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token,
      body: { text: 'x' },
    });
    assert.deepEqual([gone.status, gone.json.error], [404, 'unknown_tool']);

    for (const text of texts)
      assert.ok(
        !text.includes(SECRET) && !text.includes('remote detail'),
        'no response carries the key or a remote body',
      );
    const audit = (await store.listAuditEvents({ workspaceId: ws.id })).map(
      (event) => event.action,
    );
    assert.ok(
      audit.includes('workspace.mcp_server.create') &&
        audit.includes('workspace.mcp_server.delete'),
    );
  } finally {
    await store.close();
  }
});

test('saving refuses bad input, a server that does not answer as MCP, and a taken name, storing nothing', async () => {
  const { store, server, send, ws, base } = await world('refuse.sqlite');
  try {
    const invalid = [
      {},
      { ...ADD, url: 'http://mcp.example.com/mcp' },
      { ...ADD, url: 'https://127.0.0.1/mcp' },
      { ...ADD, url: 'https://localhost/mcp' },
      { ...ADD, auth: 'oauth' },
      { ...ADD, api_key: undefined },
      { ...ADD, header_name: 'Content-Type' },
      { ...ADD, api_key: 'a\nb' },
      { name: 'Open', url: REMOTE, api_key: SECRET },
      { ...ADD, extra: 1 },
      { ...ADD, name: '' },
    ];
    for (const body of invalid) {
      const response = await send('POST', base, { body });
      assert.deepEqual(
        [JSON.stringify(body), response.status, response.json.error],
        [JSON.stringify(body), 400, 'invalid_input'],
      );
    }
    const wrongKey = await send('POST', base, {
      body: { ...ADD, api_key: 'wrong' },
    });
    assert.deepEqual(
      [wrongKey.status, wrongKey.json.error, wrongKey.json.message],
      [
        502,
        'mcp_server_unavailable',
        'The MCP server refused the credentials (401 or 403)',
      ],
    );
    server.state.down = true;
    assert.equal(
      (await send('POST', base, { body: ADD })).json.message,
      'The MCP server could not be reached or did not answer in time',
    );
    server.state.down = false;
    assert.deepEqual(await store.listCustomMcpServers(ws.id), []);

    assert.equal((await send('POST', base, { body: ADD })).status, 201);
    const taken = await send('POST', base, { body: ADD });
    assert.deepEqual([taken.status, taken.json.error], [409, 'name_taken']);
    assert.deepEqual(
      [
        (await send('PATCH', `${base}/nope`, { body: {} })).status,
        (await send('DELETE', `${base}/nope`)).status,
      ],
      [404, 404],
    );
    const other = await store.createWorkspace('Other');
    const [mine] = await store.listCustomMcpServers(ws.id);
    assert.equal(
      (
        await send(
          'DELETE',
          `/v1/admin/workspaces/${other.id}/mcp-servers/${mine.id}`,
        )
      ).status,
      404,
      'another workspace cannot touch it',
    );
  } finally {
    await store.close();
  }
});

test('editing renames, keeps the key unless replaced, refreshes tools, and switches to no authentication', async () => {
  const { store, server, send, ws, token, base } = await world('edit.sqlite');
  try {
    const { json: added } = await send('POST', base, { body: ADD });
    server.state.tools = [
      ...server.state.tools,
      { name: 'list-items', inputSchema: { type: 'object' } },
    ];
    const refreshed = await send('PATCH', `${base}/${added.id}`, {
      body: { name: 'Renamed' },
    });
    assert.equal(refreshed.status, 200);
    assert.deepEqual(
      [refreshed.json.name, refreshed.json.slug, refreshed.json.has_key],
      ['Renamed', 'acmemcp', true],
      'the slug, and so the tool IDs, stay',
    );
    assert.deepEqual(
      refreshed.json.tools.map((tool) => tool.id),
      ['mcp.acmemcp.echo', 'mcp.acmemcp.list-items'],
    );
    assert.equal(
      server.state.seen.at(-1).headers.Authorization,
      `Bearer ${SECRET}`,
      'the stored key is used when none is sent',
    );
    const call = await send(
      'POST',
      '/v1/tools/mcp.acmemcp.list-items/execute',
      { token, body: {} },
    );
    assert.equal(call.status, 200);

    const prefixless = await send('PATCH', `${base}/${added.id}`, {
      body: { header_prefix: '', api_key: `Bearer ${SECRET}` },
    });
    assert.deepEqual(
      [prefixless.status, prefixless.json.header_prefix],
      [200, ''],
    );
    assert.equal(
      server.state.seen.at(-1).headers.Authorization,
      `Bearer ${SECRET}`,
    );

    const switched = await send('PATCH', `${base}/${added.id}`, {
      body: { auth: 'none' },
    });
    assert.equal(switched.status, 502, 'this remote still wants the key');
    assert.equal(
      (await store.listCustomMcpServers(ws.id))[0].auth,
      'api_key',
      'a refused edit stores nothing',
    );
  } finally {
    await store.close();
  }
});

test('a scoped key sees no custom tools; another workspace never does', async () => {
  const { store, send, ws, base } = await world('scope.sqlite');
  try {
    onlyPublic(['mcp', 'kakao_search']);
    await send('POST', base, { body: ADD });
    const scoped = await store.createApiKey(ws.id, 'scoped', {
      scope: ['kakao_search.search_places'],
    });
    assert.deepEqual(
      (await send('GET', '/v1/tools', { token: scoped.token })).json.tools.map(
        (tool) => tool.id,
      ),
      ['kakao_search.search_places'],
    );
    const refused = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token: scoped.token,
      body: { text: 'x' },
    });
    assert.deepEqual(
      [refused.status, refused.json.error],
      [403, 'tool_not_allowed'],
    );
    const other = await store.createWorkspace('Other');
    const theirs = await store.createApiKey(other.id, 'theirs');
    assert.deepEqual(
      (await send('GET', '/v1/tools', { token: theirs.token })).json.tools.map(
        (tool) => tool.id,
      ),
      ['kakao_search.search_places', 'kakao_search.search_address'],
    );
    const unknown = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token: theirs.token,
      body: { text: 'x' },
    });
    assert.deepEqual(
      [unknown.status, unknown.json.error],
      [404, 'unknown_tool'],
    );
  } finally {
    await store.close();
  }
});

test('with the mcp integration private, the servers stay listed and removable, but their tools are hidden and refused and none can be added', async () => {
  const { store, send, token, base } = await world('access.sqlite');
  try {
    const { json: added } = await send('POST', base, { body: ADD });
    onlyPublic([]);
    assert.deepEqual(
      (await send('GET', '/v1/tools', { token })).json.tools,
      [],
    );
    const refused = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token,
      body: { text: 'x' },
    });
    assert.deepEqual(
      [refused.status, refused.json.error],
      [403, 'integration_not_enabled'],
    );
    const mcp = await send('POST', '/mcp', {
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.ok(!JSON.stringify(mcp.json).includes('mcp_acmemcp_echo'));
    for (const attempt of [
      await send('POST', base, { body: { ...ADD, name: 'Second' } }),
      await send('PATCH', `${base}/${added.id}`, { body: {} }),
    ]) {
      assert.deepEqual(
        [attempt.status, attempt.json.error],
        [403, 'integration_not_enabled'],
      );
    }
    assert.equal((await send('GET', base)).json.length, 1);
    assert.equal((await send('DELETE', `${base}/${added.id}`)).status, 200);
  } finally {
    await store.close();
  }
});

test('an idempotency_key in a custom tool input is not forwarded to the remote server', async () => {
  const { store, server, send, token, base } = await world('keyed.sqlite');
  try {
    assert.equal((await send('POST', base, { body: ADD })).status, 201);
    const keyed = await send('POST', '/v1/tools/mcp.acmemcp.echo/execute', {
      token,
      body: { text: 'k', idempotency_key: 'abc' },
    });
    assert.equal(keyed.status, 200);
    const call = server.state.seen.findLast(
      (entry) => entry.body.method === 'tools/call',
    );
    assert.deepEqual(call.body.params.arguments, { text: 'k' });
  } finally {
    await store.close();
  }
});
