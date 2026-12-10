import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { createHandler } from '../src/handler.js';
// Integrations start off on a fresh database; these tests switch them all on, as an admin would.

const dir = mkdtempSync(join(tmpdir(), 'gori-oauth-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const PUBLIC = 'https://gori.example';
const settings = (file, extra = {}) => ({
  GORI_STORAGE: 'sqlite',
  GORI_SQLITE_PATH: join(dir, file),
  GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  GORI_API_KEY: 'tool-key',
  GORI_ADMIN_KEY: 'a'.repeat(40),
  GORI_PUBLIC_URL: PUBLIC,
  ...extra,
});

// Answers Google: token endpoint, userinfo, and the Gmail API. `seen` records every request.
// `account.email` is the account the person signs in with; change it to connect a second account.
function google() {
  const seen = [];
  const account = { email: 'me@example.com' };
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    seen.push({ url: u, init });
    if (u === 'https://oauth2.googleapis.com/token')
      return Response.json({
        access_token: 'acc-live',
        refresh_token: 'ref-live',
        expires_in: 3600,
        scope: `openid email ${GMAIL}`,
      });
    if (u.startsWith('https://openid.connect.googleapis.com/'))
      return Response.json({ email: account.email });
    if (u.includes('/messages?'))
      return Response.json({ messages: [{ id: 'm1', threadId: 't1' }] });
    return Response.json({
      id: 'm1',
      threadId: 't1',
      snippet: 'hi',
      payload: { headers: [{ name: 'Subject', value: 'S' }] },
    });
  };
  return { fetcher, seen, account };
}
async function world(file, extra) {
  const env = settings(file, extra);
  const store = await openStore(env);
  const { fetcher, seen, account } = google();
  const handler = createHandler(env, { store, fetcher });
  const ws = await store.createWorkspace('Acme');
  const { token } = await store.createApiKey(ws.id, 'agent');
  const call = (path, { method = 'GET', key = token, body, user } = {}) =>
    handler(
      new Request(`https://gori.test${path}`, {
        method,
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(user === undefined ? {} : { 'gori-user-id': user }),
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { env, store, handler, ws, token, call, seen, account };
}
const configureGoogle = (store) =>
  store.setOAuthProvider('google', {
    clientId: 'cid',
    clientSecret: 'csecret',
    scopes: ['openid', 'email', GMAIL],
    enabled: true,
  });

test('real store: connect through the callback, then an agent uses the account over HTTP and MCP', async () => {
  const { store, ws, call, seen } = await world('flow.sqlite');
  try {
    await configureGoogle(store);
    const started = await call('/v1/connections/start', {
      method: 'POST',
      body: { provider: 'gmail', label: 'work' },
    });
    assert.equal(started.status, 200);
    const { authorize_url } = await started.json();
    assert.equal(new URL(authorize_url).host, 'accounts.google.com');
    const state = new URL(authorize_url).searchParams.get('state');

    // The browser returns with no Authorization header: the one-use state is the only authority.
    const back = await call(
      `/v1/oauth/callback?code=the-code&state=${encodeURIComponent(state)}&return_to=https://evil.example&workspace=other`,
      { key: null },
    );
    // Started with a workspace key (an agent handed the URL to a person): the person gets a self-contained page, not the admin dashboard.
    assert.equal(back.status, 200);
    assert.equal(back.headers.get('location'), null);
    assert.match(back.headers.get('content-type'), /^text\/html/);
    assert.equal(back.headers.get('cache-control'), 'no-store');
    assert.equal(back.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(back.headers.get('x-content-type-options'), 'nosniff');
    assert.match(
      back.headers.get('content-security-policy'),
      /default-src 'none'/,
    );
    const page = await back.text();
    assert.match(page, /Account connected/);
    for (const leaked of [
      'the-code',
      state,
      'evil.example',
      ws.id,
      'me@example.com',
    ])
      assert.ok(!page.includes(leaked), `page contains ${leaked}`);

    const replay = await call(
      `/v1/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`,
      { key: null },
    );
    assert.deepEqual(
      [replay.status, replay.headers.get('location'), await replay.json()],
      [400, null, { error: 'invalid_state' }],
    );

    const listed = await (await call('/v1/connections')).json();
    assert.deepEqual(
      listed.connections.map((c) => [
        c.label,
        c.provider,
        c.account_ref,
        c.status,
      ]),
      [['work', 'google', 'me@example.com', 'active']],
    );
    assert.ok(
      !JSON.stringify(listed).includes('acc-live') &&
        !JSON.stringify(listed).includes('ref-live'),
    );

    const http = await call('/v1/tools/gmail.search_messages/execute', {
      method: 'POST',
      body: { query: 'is:unread' },
    });
    assert.equal(http.status, 200);
    assert.equal((await http.json()).data.messages[0].id, 'm1');
    const mcp = await (
      await call('/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'gmail_get_message',
            arguments: { id: 'm1', connection: 'work' },
          },
        },
      })
    ).json();
    assert.equal(mcp.result.structuredContent.subject, 'S');
    const gmailCalls = seen.filter((request) =>
      request.url.includes('gmail.googleapis.com'),
    );
    assert.ok(
      gmailCalls.length >= 2 &&
        gmailCalls.every(
          (request) => request.init.headers.Authorization === 'Bearer acc-live',
        ),
    );

    const executions = await store.listExecutions({ workspaceId: ws.id });
    assert.ok(
      executions.length === 2 &&
        executions.every(
          (row) => row.connection_id && row.tool_id.startsWith('gmail.'),
        ),
    );
  } finally {
    await store.close();
  }
});

test('start and the connection list are for workspace keys; the operator key and a missing public URL are refused', async () => {
  const { store, call } = await world('refuse.sqlite');
  try {
    await configureGoogle(store);
    for (const [path, method] of [
      ['/v1/connections', 'GET'],
      ['/v1/connections/start', 'POST'],
    ]) {
      const refused = await call(path, {
        method,
        key: 'tool-key',
        body: method === 'POST' ? { provider: 'gmail' } : undefined,
      });
      assert.deepEqual(
        [refused.status, (await refused.json()).error],
        [403, 'forbidden'],
      );
    }
    assert.equal((await call('/v1/connections')).status, 200);
    assert.equal((await call('/v1/connections', { key: null })).status, 401);
    for (const [body, status, error] of [
      [{ provider: 'nope' }, 400, 'invalid_input'],
      [{ provider: 'google' }, 400, 'invalid_input'],
      [{}, 400, 'invalid_input'],
      [{ provider: 'gmail', label: 5 }, 400, 'invalid_input'],
    ]) {
      const response = await call('/v1/connections/start', {
        method: 'POST',
        body,
      });
      assert.deepEqual(
        [response.status, (await response.json()).error],
        [status, error],
      );
    }
  } finally {
    await store.close();
  }
  const bare = await world('nopublic.sqlite', { GORI_PUBLIC_URL: '' });
  try {
    await configureGoogle(bare.store);
    const response = await bare.call('/v1/connections/start', {
      method: 'POST',
      body: { provider: 'gmail' },
    });
    assert.deepEqual(
      [response.status, (await response.json()).error],
      [409, 'oauth_not_configured'],
    );
    const callback = await bare.call('/v1/oauth/callback?code=c&state=s', {
      key: null,
    });
    assert.deepEqual(
      [callback.status, (await callback.json()).error],
      [409, 'oauth_not_configured'],
    );
  } finally {
    await bare.store.close();
  }
});

test('an unconfigured or disabled provider cannot start a connection', async () => {
  const { store, call } = await world('disabled.sqlite');
  try {
    const none = await call('/v1/connections/start', {
      method: 'POST',
      body: { provider: 'gmail' },
    });
    assert.deepEqual(
      [none.status, (await none.json()).error],
      [409, 'provider_disabled'],
    );
    await store.setOAuthProvider('google', {
      clientId: 'cid',
      clientSecret: 's',
      scopes: [],
      enabled: false,
    });
    const off = await call('/v1/connections/start', {
      method: 'POST',
      body: { provider: 'gmail' },
    });
    assert.deepEqual(
      [off.status, (await off.json()).error],
      [409, 'provider_disabled'],
    );
  } finally {
    await store.close();
  }
});

test('a failed exchange shows the failed page and leaves only a failed connection, without an account', async () => {
  const { store, ws, call } = await world('failed.sqlite');
  try {
    await configureGoogle(store);
    const { authorize_url } = await (
      await call('/v1/connections/start', {
        method: 'POST',
        body: { provider: 'gmail' },
      })
    ).json();
    const handler = createHandler(settings('failed.sqlite'), {
      store,
      fetcher: async () => new Response('SECRET-BODY', { status: 500 }),
    });
    const state = new URL(authorize_url).searchParams.get('state');
    const back = await handler(
      new Request(
        `https://gori.test/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      ),
    );
    assert.equal(back.status, 200);
    assert.match(await back.text(), /Connecting failed/);
    assert.deepEqual(
      (await store.listConnections(ws.id)).map((c) => [
        c.status,
        c.status_reason,
        c.account_ref,
      ]),
      [['failed', 'exchange_failed', null]],
    );
  } finally {
    await store.close();
  }
});

test('the callback does not exist without storage', async () => {
  const handler = createHandler({
    GORI_API_KEY: 'tool-key',
    GORI_PUBLIC_URL: PUBLIC,
  });
  const response = await handler(
    new Request('https://gori.test/v1/oauth/callback?code=c&state=s'),
  );
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [404, 'not_found'],
  );
});

test('a connection started from the dashboard (admin route) returns the browser to the dashboard', async () => {
  const { env, store, ws, handler } = await world('dash.sqlite');
  try {
    await configureGoogle(store);
    const started = await handler(
      new Request(
        `https://gori.test/v1/admin/workspaces/${ws.id}/connections/start`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.GORI_ADMIN_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ provider: 'gmail' }),
        },
      ),
    );
    const { authorize_url } = await started.json();
    const state = new URL(authorize_url).searchParams.get('state');
    const back = await handler(
      new Request(
        `https://gori.test/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      ),
    );
    assert.equal(back.status, 302);
    assert.equal(
      back.headers.get('location'),
      `${PUBLIC}/admin/#/workspaces/${ws.id}/integrations/gmail?oauth=connected`,
    );
    assert.equal(back.headers.get('referrer-policy'), 'no-referrer');
    const replay = await handler(
      new Request(
        `https://gori.test/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      ),
    );
    assert.deepEqual(
      [replay.status, replay.headers.get('location')],
      [400, null],
    );
  } finally {
    await store.close();
  }
});

test('a YouTube connection started from the dashboard returns to the YouTube page', async () => {
  const { env, store, ws, handler } = await world('dash-youtube.sqlite');
  try {
    await store.setOAuthProvider('google', {
      clientId: 'cid',
      clientSecret: 'csecret',
      scopes: [
        'openid',
        'email',
        GMAIL,
        'https://www.googleapis.com/auth/youtube.readonly',
      ],
      enabled: true,
    });
    const started = await handler(
      new Request(
        `https://gori.test/v1/admin/workspaces/${ws.id}/connections/start`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${env.GORI_ADMIN_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ provider: 'youtube' }),
        },
      ),
    );
    const state = new URL(
      (await started.json()).authorize_url,
    ).searchParams.get('state');
    const back = await handler(
      new Request(
        `https://gori.test/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      ),
    );
    assert.equal(
      back.headers.get('location'),
      `${PUBLIC}/admin/#/workspaces/${ws.id}/integrations/youtube?oauth=connected`,
    );
  } finally {
    await store.close();
  }
});

test('the result page says denied and failed in plain words and carries nothing from the request', async () => {
  const { store, call } = await world('denied.sqlite');
  try {
    await configureGoogle(store);
    const { authorize_url } = await (
      await call('/v1/connections/start', {
        method: 'POST',
        body: { provider: 'gmail' },
      })
    ).json();
    const state = new URL(authorize_url).searchParams.get('state');
    const denied = await call(
      `/v1/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}&error_description=%3Cscript%3E`,
      { key: null },
    );
    const page = await denied.text();
    assert.deepEqual(
      [denied.status, /denied/i.test(page), page.includes('<script>')],
      [200, true, false],
    );
  } finally {
    await store.close();
  }
});

// ---- end users (Gori-User-Id) ----------------------------------------------------------------------------------------------------
// Starts a flow for `user` and, unless `finish` is false, completes it at the callback. Returns the start response body.
async function connectUser(call, user, { label, finish = true } = {}) {
  const started = await call('/v1/connections/start', {
    method: 'POST',
    user,
    body: { provider: 'gmail', ...(label ? { label } : {}) },
  });
  const body = await started.json();
  assert.equal(started.status, 200);
  if (finish) {
    const state = new URL(body.authorize_url).searchParams.get('state');
    assert.equal(
      (
        await call(
          `/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
          { key: null },
        )
      ).status,
      200,
    );
  }
  return body;
}
const search = (call, user, extra = {}) =>
  call('/v1/tools/gmail.search_messages/execute', {
    method: 'POST',
    user,
    body: { query: 'x', ...extra },
  });

test('a user connects through the API: start, poll pending, callback, poll active, call a tool', async () => {
  const { store, call } = await world('user-flow.sqlite');
  try {
    await configureGoogle(store);
    const started = await connectUser(call, 'u1', { finish: false });
    assert.deepEqual(Object.keys(started).sort(), [
      'authorize_url',
      'connection_id',
      'expires_at',
    ]);
    const pending = await (
      await call(`/v1/connections/${started.connection_id}`, { user: 'u1' })
    ).json();
    assert.deepEqual(
      [pending.id, pending.status, pending.label, pending.account_ref],
      [started.connection_id, 'pending', null, null],
    );
    const state = new URL(started.authorize_url).searchParams.get('state');
    await call(`/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
      key: null,
    });
    const active = await (
      await call(`/v1/connections/${started.connection_id}`, { user: 'u1' })
    ).json();
    assert.deepEqual(
      [active.status, active.account_ref],
      ['active', 'me@example.com'],
    );
    assert.ok(!JSON.stringify(active).includes('acc-live'));
    assert.equal((await search(call, 'u1')).status, 200);
    for (const user of ['u2', undefined]) {
      const refused = await search(call, user);
      assert.deepEqual(
        [refused.status, (await refused.json()).error],
        [409, 'connection_required'],
      );
    }
    assert.deepEqual(
      (
        await (await call('/v1/connections', { user: 'u1' })).json()
      ).connections.map((c) => c.id),
      [started.connection_id],
    );
    assert.deepEqual(
      (await (await call('/v1/connections')).json()).connections,
      [],
    );
  } finally {
    await store.close();
  }
});

test('another user or another workspace cannot see or delete a connection', async () => {
  const { store, call } = await world('user-isolation.sqlite');
  try {
    await configureGoogle(store);
    const { connection_id } = await connectUser(call, 'u1');
    const other = await store.createWorkspace('Other');
    const { token } = await store.createApiKey(other.id, 'theirs');
    for (const options of [{ user: 'u2' }, {}, { user: 'u1', key: token }]) {
      for (const method of ['GET', 'PATCH', 'DELETE']) {
        const response = await call(`/v1/connections/${connection_id}`, {
          method,
          body: method === 'PATCH' ? { label: 'stolen' } : undefined,
          ...options,
        });
        assert.deepEqual(
          [response.status, (await response.json()).error],
          [404, 'connection_not_found'],
        );
      }
    }
    assert.equal(
      (await call(`/v1/connections/${connection_id}`, { user: 'u1' })).status,
      200,
    );
  } finally {
    await store.close();
  }
});

test('a bad Gori-User-Id is 400 invalid_input on every route', async () => {
  const { store, ws, call } = await world('user-bad.sqlite');
  try {
    await configureGoogle(store);
    const routes = [
      ['/v1/connections/start', 'POST', { provider: 'gmail' }],
      ['/v1/connections', 'GET'],
      ['/v1/connections/x', 'GET'],
      ['/v1/connections/x', 'DELETE'],
      ['/v1/connections/x', 'PATCH', { label: 'y' }],
      ['/v1/tools/gmail.search_messages/execute', 'POST', { query: 'x' }],
      ['/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
    ];
    for (const user of ['', 'x'.repeat(129), '홍길동', 'a b']) {
      // Headers refuse non-Latin-1 strings; send the UTF-8 bytes as Latin-1 characters, as they arrive off the wire.
      const wire = String.fromCharCode(...new TextEncoder().encode(user));
      for (const [path, method, body] of routes) {
        const response = await call(path, { method, body, user: wire });
        assert.deepEqual(
          [path, method, response.status, (await response.json()).error],
          [path, method, 400, 'invalid_input'],
        );
      }
    }
    assert.deepEqual(await store.listConnections(ws.id), []);
  } finally {
    await store.close();
  }
});

test('DELETE /v1/connections/{id} revokes, deletes and audits with actor api', async () => {
  const { store, ws, call, seen } = await world('user-delete.sqlite');
  try {
    await configureGoogle(store);
    const { connection_id } = await connectUser(call, 'u1');
    const deleted = await call(`/v1/connections/${connection_id}`, {
      method: 'DELETE',
      user: 'u1',
    });
    assert.deepEqual(
      [deleted.status, await deleted.json()],
      [200, { id: connection_id }],
    );
    assert.ok(
      seen.some(
        (request) => request.url === 'https://oauth2.googleapis.com/revoke',
      ),
    );
    assert.deepEqual(await store.listConnections(ws.id), []);
    const event = (await store.listAuditEvents({ workspaceId: ws.id })).find(
      (e) => e.action === 'connection.delete',
    );
    assert.deepEqual([event.actor, event.target_id], ['api', connection_id]);
    const again = await call(`/v1/connections/${connection_id}`, {
      method: 'DELETE',
      user: 'u1',
    });
    assert.deepEqual(
      [again.status, (await again.json()).error],
      [404, 'connection_not_found'],
    );
  } finally {
    await store.close();
  }
});

test('PATCH /v1/connections/{id} renames a connection of the header user and audits with actor api', async () => {
  const { store, ws, call, account } = await world('user-rename.sqlite');
  try {
    await configureGoogle(store);
    const { connection_id } = await connectUser(call, 'u1');
    assert.equal(
      (
        await (
          await call(`/v1/connections/${connection_id}`, { user: 'u1' })
        ).json()
      ).label,
      'me@example.com',
      'a connection started without a label is named after the account',
    );
    const renamed = await call(`/v1/connections/${connection_id}`, {
      method: 'PATCH',
      user: 'u1',
      body: { label: '  personal  ' },
    });
    assert.deepEqual(
      [renamed.status, await renamed.json()],
      [200, { id: connection_id, label: 'personal' }],
    );
    assert.equal(
      (await search(call, 'u1', { connection: 'personal' })).status,
      200,
      'the new name works as a tool connection input',
    );
    const event = (await store.listAuditEvents({ workspaceId: ws.id })).find(
      (e) => e.action === 'connection.rename',
    );
    assert.deepEqual(
      [event.actor, event.target_id, event.details],
      [
        'api',
        connection_id,
        { from: 'me@example.com', to: 'personal', user_id: 'u1' },
      ],
    );

    // Names are unique per user and provider: another user may reuse one.
    await connectUser(call, 'u2', { label: 'personal' });
    account.email = 'two@example.com';
    const second = await call(
      `/v1/connections/${(await connectUser(call, 'u1', { label: 'work' })).connection_id}`,
      { method: 'PATCH', user: 'u1', body: { label: 'personal' } },
    );
    assert.deepEqual(
      [second.status, (await second.json()).error],
      [409, 'label_taken'],
    );

    for (const body of [
      {},
      { label: '' },
      { label: '   ' },
      { label: 'x'.repeat(101) },
      { label: 'a\nb' },
      { label: 7 },
      { label: 'ok', extra: 1 },
    ]) {
      const response = await call(`/v1/connections/${connection_id}`, {
        method: 'PATCH',
        user: 'u1',
        body,
      });
      assert.deepEqual(
        [JSON.stringify(body), response.status, (await response.json()).error],
        [JSON.stringify(body), 400, 'invalid_input'],
      );
    }
    const pending = await connectUser(call, 'u1', { finish: false });
    const refused = await call(`/v1/connections/${pending.connection_id}`, {
      method: 'PATCH',
      user: 'u1',
      body: { label: 'later' },
    });
    assert.deepEqual(
      [refused.status, (await refused.json()).error],
      [409, 'connection_pending'],
    );
    assert.equal(
      (
        await (
          await call(`/v1/connections/${connection_id}`, { user: 'u1' })
        ).json()
      ).label,
      'personal',
    );
  } finally {
    await store.close();
  }
});

test('naming a pending connection answers connection_pending', async () => {
  const { store, call } = await world('user-pending.sqlite');
  try {
    await configureGoogle(store);
    await connectUser(call, 'u1', { label: 'work' });
    const { connection_id } = await connectUser(call, 'u1', { finish: false });
    const named = await search(call, 'u1', { connection: connection_id });
    assert.deepEqual(
      [named.status, (await named.json()).error],
      [409, 'connection_pending'],
    );
    assert.equal(
      (await search(call, 'u1')).status,
      200,
      'a pending row is ignored when choosing implicitly',
    );
  } finally {
    await store.close();
  }
});

test('MCP list_connections shows only usable connections of the header user', async () => {
  const { store, call } = await world('user-mcp.sqlite');
  try {
    await configureGoogle(store);
    const { connection_id } = await connectUser(call, 'u1', { label: 'work' });
    await connectUser(call, 'u1', { finish: false });
    await connectUser(call, 'u2', { label: 'theirs' });
    const list = async (user) =>
      (
        await (
          await call('/mcp', {
            method: 'POST',
            user,
            body: {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'list_connections', arguments: {} },
            },
          })
        ).json()
      ).result.structuredContent.connections;
    assert.deepEqual(
      (await list('u1')).map((c) => c.id),
      [connection_id],
    );
    assert.deepEqual(await list(undefined), []);
    const mcp = await (
      await call('/mcp', {
        method: 'POST',
        user: 'u1',
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'gmail_get_message', arguments: { id: 'm1' } },
        },
      })
    ).json();
    assert.equal(mcp.result.structuredContent.subject, 'S');
  } finally {
    await store.close();
  }
});

test('cancelling a flow before the person approves connects nothing and keeps the workspace account', async () => {
  const { store, ws, call } = await world('user-cancel.sqlite');
  try {
    await configureGoogle(store);
    await connectUser(call, undefined, { label: 'shared' });
    const { connection_id, authorize_url } = await connectUser(call, 'u1', {
      finish: false,
    });
    assert.equal(
      (
        await call(`/v1/connections/${connection_id}`, {
          method: 'DELETE',
          user: 'u1',
        })
      ).status,
      200,
    );
    const back = await call(
      `/v1/oauth/callback?code=c&state=${encodeURIComponent(new URL(authorize_url).searchParams.get('state'))}`,
      { key: null },
    );
    assert.match(await back.text(), /Connecting failed/);
    assert.deepEqual(
      (await store.listConnections(ws.id)).map((c) => [
        c.user_id,
        c.label,
        c.status,
      ]),
      [['', 'shared', 'active']],
    );
  } finally {
    await store.close();
  }
});
