import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { createHandler } from '../src/handler.js';
import { onlyPublic } from '../../../packages/core/test/integration-helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'gori-mcp-oauth-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const ADMIN = 'a'.repeat(40);
const PUBLIC = 'https://gori.example';
const REMOTE = 'https://mcp.example.com/mcp';
const AUTH = 'https://auth.example.com';

// An MCP server behind its own authorization server, as the MCP authorization spec describes. `state.tokenTtl` is the access tokens' lifetime.
function remote({ registration = true } = {}) {
  const state = {
    registered: [],
    tokenRequests: [],
    revoked: [],
    calls: [],
    issued: 0,
    tokenTtl: 3600,
    clientSeq: 0,
    valid: new Set(),
  };
  const form = (init) => Object.fromEntries(new URLSearchParams(init.body));
  const fetcher = async (input, init = {}) => {
    const url = String(input);
    const endpoint = url.split('?')[0];
    if (endpoint === REMOTE && init.method === 'DELETE')
      return new Response(null, { status: 204 });
    if (endpoint === REMOTE) {
      const token = init.headers?.Authorization?.replace(/^Bearer /, '');
      if (!state.valid.has(token))
        return new Response('{"error":"secret remote detail"}', {
          status: 401,
          headers: {
            'www-authenticate': `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
          },
        });
      const body = JSON.parse(init.body);
      if (!('id' in body)) return new Response(null, { status: 202 });
      if (body.method === 'tools/call')
        state.calls.push({ token, arguments: body.params.arguments });
      const result =
        body.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'r', version: '1' },
            }
          : body.method === 'tools/list'
            ? {
                tools: [
                  {
                    name: 'echo',
                    description: 'Echo',
                    inputSchema: {
                      type: 'object',
                      properties: { text: { type: 'string' } },
                      additionalProperties: false,
                    },
                  },
                ],
              }
            : {
                content: [
                  { type: 'text', text: `echo: ${body.params.arguments.text}` },
                ],
              };
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    }
    if (
      url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp'
    )
      return Response.json({
        resource: REMOTE,
        authorization_servers: [AUTH],
        scopes_supported: ['mcp:tools'],
      });
    if (url === `${AUTH}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: AUTH,
        authorization_endpoint: `${AUTH}/authorize`,
        token_endpoint: `${AUTH}/token`,
        revocation_endpoint: `${AUTH}/revoke`,
        ...(registration ? { registration_endpoint: `${AUTH}/register` } : {}),
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      });
    }
    if (url === `${AUTH}/register`) {
      const body = JSON.parse(init.body);
      state.registered.push(body);
      state.clientSeq += 1;
      return Response.json(
        {
          client_id: `dcr-${state.clientSeq}`,
          client_secret: `dcr-secret-${state.clientSeq}`,
          token_endpoint_auth_method: 'client_secret_post',
        },
        { status: 201 },
      );
    }
    if (url === `${AUTH}/token`) {
      const body = form(init);
      state.tokenRequests.push(body);
      if (body.client_secret !== `dcr-secret-${state.clientSeq}`)
        return Response.json({ error: 'invalid_client' }, { status: 401 });
      state.issued += 1;
      const access = `at-${state.issued}`;
      state.valid.add(access);
      return Response.json({
        access_token: access,
        token_type: 'Bearer',
        expires_in: state.tokenTtl,
        refresh_token: `rt-${state.issued}`,
      });
    }
    if (url === `${AUTH}/revoke`) {
      state.revoked.push(form(init));
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected request to ${url}`);
  };
  return { state, fetcher };
}

async function world(file, { env: extra = {}, plugins, ...options } = {}) {
  const env = {
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: join(dir, file),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    GORI_ADMIN_KEY: ADMIN,
    GORI_PUBLIC_URL: PUBLIC,
    ...extra,
  };
  const store = await openStore(env);
  const server = remote(options);
  const handler = createHandler(env, {
    store,
    fetcher: server.fetcher,
    plugins,
  });
  const texts = [];
  const ws = await store.createWorkspace('Acme');
  // Custom MCP is an integration like the others: here the only public one (installed after createHandler, which installs gori.config.js).
  onlyPublic(['mcp']);
  const { token } = await store.createApiKey(ws.id, 'agent');
  const send = async (method, path, { body, key = token, user } = {}) => {
    const response = await handler(
      new Request(`https://gori.test${path}`, {
        method,
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          'content-type': 'application/json',
          ...(user ? { 'gori-user-id': user } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await response.text();
    texts.push(text);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* an HTML result page */
    }
    return { status: response.status, json, text, headers: response.headers };
  };
  const admin = (method, path, body) =>
    send(method, `/v1/admin/workspaces/${ws.id}/mcp-servers${path}`, {
      body,
      key: ADMIN,
    });
  // Starts a connection and follows it through the callback as the person approving would.
  const connect = async (provider, { user, label }) => {
    const started = await send('POST', '/v1/connections/start', {
      user,
      body: { provider, ...(label ? { label } : {}) },
    });
    if (started.status !== 200) return started;
    const state = new URL(started.json.authorize_url).searchParams.get('state');
    const back = await send(
      'GET',
      `/v1/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`,
      { key: null },
    );
    return { ...started, back };
  };
  return { store, server, send, admin, connect, texts, ws, token };
}
const ADD = { name: 'Acme', url: REMOTE, auth: 'dcr_oauth' };

test('DCR OAuth: register, connect an end user with a name, list tools, call as that user, refresh, disconnect', async () => {
  const { store, server, send, admin, connect, texts, ws } =
    await world('flow.sqlite');
  try {
    const added = await admin('POST', '', ADD);
    assert.equal(added.status, 201);
    const provider = `mcp:${added.json.id}`;
    assert.deepEqual(
      [
        added.json.auth,
        added.json.provider,
        added.json.oauth_client_id,
        added.json.has_key,
        added.json.tools,
      ],
      ['dcr_oauth', provider, 'dcr-1', false, []],
    );
    assert.deepEqual(server.state.registered[0], {
      client_name: 'Gori',
      redirect_uris: [`${PUBLIC}/v1/oauth/callback`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: 'mcp:tools',
    });
    assert.deepEqual(
      (await send('GET', '/v1/tools')).json.tools,
      [],
      'no tools until an account connects',
    );

    const unnamed = await send('POST', '/v1/connections/start', {
      user: 'u1',
      body: { provider },
    });
    assert.deepEqual(
      [unnamed.status, unnamed.json.error],
      [400, 'invalid_input'],
      'a name is required',
    );

    const flow = await connect(provider, { user: 'u1', label: 'work' });
    const authorize = new URL(flow.json.authorize_url);
    assert.equal(
      `${authorize.origin}${authorize.pathname}`,
      `${AUTH}/authorize`,
    );
    assert.deepEqual(
      [
        'client_id',
        'resource',
        'scope',
        'code_challenge_method',
        'redirect_uri',
      ].map((name) => authorize.searchParams.get(name)),
      ['dcr-1', REMOTE, 'mcp:tools', 'S256', `${PUBLIC}/v1/oauth/callback`],
    );
    assert.match(flow.back.text, /Account connected/);
    const exchange = server.state.tokenRequests[0];
    assert.deepEqual(
      [
        exchange.grant_type,
        exchange.client_id,
        exchange.client_secret,
        exchange.resource,
        exchange.code,
      ],
      ['authorization_code', 'dcr-1', 'dcr-secret-1', REMOTE, 'the-code'],
    );
    assert.ok(exchange.code_verifier);
    const [connection] = (await send('GET', '/v1/connections', { user: 'u1' }))
      .json.connections;
    assert.deepEqual(
      [
        connection.provider,
        connection.label,
        connection.account_ref,
        connection.status,
      ],
      [provider, 'work', null, 'active'],
    );

    const tools = (await send('GET', '/v1/tools', { user: 'u1' })).json.tools;
    assert.deepEqual(
      tools.map((tool) => tool.id),
      ['mcp.acme.echo'],
      'the first connection listed the tools',
    );
    assert.deepEqual(Object.keys(tools[0].inputSchema.properties), [
      'text',
      'connection',
    ]);
    assert.deepEqual(tools[0].connection, { provider });

    const call = await send('POST', '/v1/tools/mcp.acme.echo/execute', {
      user: 'u1',
      body: { text: 'hi', connection: 'work' },
    });
    assert.deepEqual(
      [call.status, call.json.data.content[0].text],
      [200, 'echo: hi'],
    );
    assert.deepEqual(
      server.state.calls.at(-1),
      { token: 'at-1', arguments: { text: 'hi' } },
      'the connection argument is not sent to the server',
    );
    const nobody = await send('POST', '/v1/tools/mcp.acme.echo/execute', {
      body: { text: 'hi' },
    });
    assert.deepEqual(
      [nobody.status, nobody.json.error],
      [409, 'connection_required'],
      'the workspace itself has no account',
    );

    const mcpList = await send('POST', '/mcp', {
      user: 'u1',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.deepEqual(
      mcpList.json.result.tools.map((tool) => tool.name),
      ['mcp_acme_echo', 'list_connections', 'get_approval'],
      'list_connections shows with Google off',
    );

    const taken = await send('POST', '/v1/connections/start', {
      user: 'u1',
      body: { provider, label: 'work' },
    });
    assert.deepEqual([taken.status, taken.json.error], [409, 'label_taken']);
    assert.equal(
      (await connect(provider, { user: 'u2', label: 'work' })).back.status,
      200,
      'another user may use the same name',
    );

    // An expiring token is refreshed with the registered client before the call.
    server.state.tokenTtl = 30;
    const short = await connect(provider, { user: 'u3', label: 'short' });
    assert.match(short.back.text, /Account connected/);
    server.state.tokenTtl = 3600;
    assert.equal(
      (
        await send('POST', '/v1/tools/mcp.acme.echo/execute', {
          user: 'u3',
          body: { text: 'x' },
        })
      ).status,
      200,
    );
    const refresh = server.state.tokenRequests.at(-1);
    assert.deepEqual(
      [
        refresh.grant_type,
        refresh.refresh_token,
        refresh.client_secret,
        refresh.resource,
      ],
      ['refresh_token', 'rt-3', 'dcr-secret-1', REMOTE],
    );
    assert.equal(server.state.calls.at(-1).token, 'at-4');

    const removed = await send('DELETE', `/v1/connections/${connection.id}`, {
      user: 'u1',
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(server.state.revoked, [
      { token: 'rt-1', client_id: 'dcr-1', client_secret: 'dcr-secret-1' },
    ]);

    // Private, no new connection starts, from the API or the dashboard.
    onlyPublic([]);
    for (const off of [
      await send('POST', '/v1/connections/start', {
        user: 'u4',
        body: { provider, label: 'late' },
      }),
      await send('POST', `/v1/admin/workspaces/${ws.id}/connections/start`, {
        key: ADMIN,
        body: { provider, label: 'late' },
      }),
    ]) {
      assert.deepEqual(
        [off.status, off.json.error],
        [403, 'integration_not_enabled'],
      );
    }

    for (const text of texts)
      assert.ok(
        !/dcr-secret|secret remote detail|at-\d|rt-\d/.test(text),
        'no response carries a secret, a token or a remote body',
      );
    const deleted = await admin('DELETE', `/${added.json.id}`);
    assert.equal(deleted.status, 200);
    assert.deepEqual(
      await store.listConnections(ws.id),
      [],
      'deleting the server deletes its connections',
    );
  } finally {
    await store.close();
  }
});

test('DCR OAuth: the dashboard connects a workspace account; renaming keeps the client, a new URL registers again', async () => {
  const { store, server, send, admin, ws } = await world('edit.sqlite');
  try {
    const { json: added } = await admin('POST', '', ADD);
    const provider = `mcp:${added.id}`;
    const started = await send(
      'POST',
      `/v1/admin/workspaces/${ws.id}/connections/start`,
      { key: ADMIN, body: { provider, label: 'shared' } },
    );
    assert.equal(started.status, 200);
    const state = new URL(started.json.authorize_url).searchParams.get('state');
    const back = await send(
      'GET',
      `/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      { key: null },
    );
    assert.equal(back.status, 302, 'a dashboard flow returns to the dashboard');
    assert.equal(
      back.headers.get('location'),
      `${PUBLIC}/admin/#/workspaces/${ws.id}/integrations/${encodeURIComponent(provider)}?oauth=connected`,
      "to the server's own page",
    );
    assert.equal(
      (
        await send('POST', '/v1/tools/mcp.acme.echo/execute', {
          body: { text: 'x' },
        })
      ).status,
      200,
      'without Gori-User-Id the workspace account is used',
    );

    const renamed = await admin('PATCH', `/${added.id}`, {
      name: 'Acme renamed',
    });
    assert.deepEqual(
      [
        renamed.status,
        renamed.json.name,
        renamed.json.oauth_client_id,
        server.state.registered.length,
      ],
      [200, 'Acme renamed', 'dcr-1', 1],
    );
    assert.deepEqual(
      renamed.json.tools.map((tool) => tool.id),
      ['mcp.acme.echo'],
      'a rename keeps the tools',
    );
    assert.equal(
      (
        await send('POST', '/v1/tools/mcp.acme.echo/execute', {
          body: { text: 'x' },
        })
      ).status,
      200,
    );

    const moved = await admin('PATCH', `/${added.id}`, {
      url: `${REMOTE}?v=2`,
    });
    assert.deepEqual(
      [
        moved.status,
        moved.json.oauth_client_id,
        server.state.registered.length,
      ],
      [200, 'dcr-2', 2],
    );
    const stale = await send('POST', '/v1/tools/mcp.acme.echo/execute', {
      body: { text: 'x' },
    });
    assert.deepEqual(
      [stale.status, stale.json.error],
      [409, 'connection_expired'],
      'connections made with the old client need reconnecting',
    );
    const [connection] = await store.listConnections(ws.id);
    assert.deepEqual(
      [connection.status, connection.status_reason],
      ['needs_reauth', 'oauth_app_changed'],
    );

    const switched = await admin('PATCH', `/${added.id}`, {
      auth: 'none',
      url: REMOTE,
    });
    assert.equal(
      switched.status,
      502,
      'this server needs OAuth, so tools cannot be listed without it',
    );
    assert.equal(
      (await store.getCustomMcpServer(ws.id, added.id)).apiKey,
      'dcr-secret-2',
      'a refused edit stores nothing',
    );
  } finally {
    await store.close();
  }
});

test('DCR OAuth: saving needs GORI_PUBLIC_URL and a server that offers registration; nothing is stored otherwise', async () => {
  const noRegistration = await world('noreg.sqlite', { registration: false });
  try {
    const refused = await noRegistration.admin('POST', '', ADD);
    assert.deepEqual(
      [refused.status, refused.json.error],
      [502, 'mcp_server_unavailable'],
    );
    assert.match(refused.json.message, /dynamic client registration/);
    assert.deepEqual(
      await noRegistration.store.listCustomMcpServers(noRegistration.ws.id),
      [],
    );
  } finally {
    await noRegistration.store.close();
  }
  const noUrl = await world('nourl.sqlite', { env: { GORI_PUBLIC_URL: '' } });
  try {
    const refused = await noUrl.admin('POST', '', ADD);
    assert.deepEqual(
      [refused.status, refused.json.error],
      [409, 'oauth_not_configured'],
    );
    assert.deepEqual(noUrl.server.state.registered, []);
  } finally {
    await noUrl.store.close();
  }
});

// A plugin's connection limit of two usable connections (core plugins.js `admit`; the cloud plugin sets one per plan).
const twoConnections = {
  name: 'limit',
  admit: async ({ kind, workspaceId, store }) =>
    kind !== 'connection' ||
    (await store.listConnections(workspaceId)).filter((c) =>
      ['active', 'needs_reauth'].includes(c.status),
    ).length < 2,
};

test('DCR OAuth: a callback at the connection limit is refused before any token is requested', async () => {
  const { store, server, send, admin, connect } = await world('limit.sqlite', {
    plugins: [twoConnections],
  });
  try {
    const provider = `mcp:${(await admin('POST', '', ADD)).json.id}`;
    assert.match(
      (await connect(provider, { user: 'u1', label: 'one' })).back.text,
      /Account connected/,
    );
    const pending = await send('POST', '/v1/connections/start', {
      user: 'u1',
      body: { provider, label: 'two' },
    });
    assert.match(
      (await connect(provider, { user: 'u1', label: 'three' })).back.text,
      /Account connected/,
    );
    const requested = server.state.tokenRequests.length;
    const state = new URL(pending.json.authorize_url).searchParams.get('state');
    const back = await send(
      'GET',
      `/v1/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`,
      { key: null },
    );
    assert.match(back.text, /connection limit/);
    assert.equal(server.state.tokenRequests.length, requested);
    const refused = (
      await send('GET', `/v1/connections/${pending.json.connection_id}`, {
        user: 'u1',
      })
    ).json;
    assert.deepEqual(
      [refused.status, refused.status_reason],
      ['failed', 'connection_limit_reached'],
    );
    const full = await send('POST', '/v1/connections/start', {
      user: 'u1',
      body: { provider, label: 'four' },
    });
    assert.deepEqual(
      [full.status, full.json.error],
      [403, 'connection_limit_reached'],
    );
  } finally {
    await store.close();
  }
});
