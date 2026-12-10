import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { tools } from '@gorihq/core/tools';
import { createHandler } from '../src/handler.js';

const dir = mkdtempSync(join(tmpdir(), 'gori-approvals-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const PUBLIC = 'https://gori.example';
const TOOL = 'kakao.list_calendars';
// A write-marked copy of a real Kakao tool: the real catalog has no write tool that needs approval yet.
// A write-marked copy of a key-based tool: workspace members approve it on the dashboard (#77).
const KEYED = 'dart.get_company';
const catalog = tools.map((tool) =>
  tool.id === TOOL || tool.id === KEYED
    ? { ...tool, access: 'write', approval: 'required' }
    : tool,
);

async function world(file) {
  const env = {
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: join(dir, file),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    GORI_API_KEY: 'tool-key',
    GORI_PUBLIC_URL: PUBLIC,
  };
  const store = await openStore(env);
  await store.setOAuthProvider('kakao', {
    clientId: 'cid',
    clientSecret: 'cs',
    scopes: ['talk_calendar'],
    enabled: true,
  });
  const calls = [];
  const handler = createHandler(env, {
    store,
    catalog,
    fetcher: async (url) => {
      calls.push(String(url));
      return Response.json({});
    },
  });
  const ws = await store.createWorkspace('Acme');
  await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'kakao',
    integration: 'kakao',
    label: 'me',
    accountRef: 'k-1',
    scopes: ['talk_calendar'],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  });
  const { token } = await store.createApiKey(ws.id, 'agent');
  const call = (path, { method = 'GET', key = token, body, headers } = {}) =>
    handler(
      new Request(`https://gori.test${path}`, {
        method,
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          'content-type': 'application/json',
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  const request = (extra = {}) =>
    call(`/v1/tools/${TOOL}/execute`, {
      method: 'POST',
      body: {},
      ...extra,
      headers: { 'idempotency-key': 'k-1', ...extra.headers },
    });
  const mcp = (name, args) =>
    call('/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      },
    })
      .then((r) => r.json())
      .then((b) => b.result);
  return { env, store, ws, token, call, request, mcp, calls, handler };
}

test('a held write answers 202 with a review link, runs nothing, and a replay shows the approval only', async () => {
  const { store, ws, request, calls } = await world('http.sqlite');
  try {
    const res = await request();
    const body = await res.json();
    assert.equal(res.status, 202);
    assert.deepEqual(Object.keys(body).sort(), [
      'approval_id',
      'approval_url',
      'approver',
      'expires_at',
      'status',
    ]);
    assert.equal(body.approver, 'owner');
    assert.equal(body.status, 'pending_approval');
    assert.ok(
      body.approval_url.startsWith(
        `${PUBLIC}/v1/approvals/${body.approval_id}/review?t=`,
      ),
    );
    assert.deepEqual(calls, []);
    assert.deepEqual(await store.listExecutions({ workspaceId: ws.id }), []);
    const audit = (await store.listAuditEvents({ workspaceId: ws.id })).find(
      (e) => e.action === 'approval.requested',
    );
    assert.equal(audit.actor, 'api');

    const again = await request();
    const replay = await again.json();
    assert.deepEqual(
      [again.status, again.headers.get('idempotent-replayed'), replay],
      [
        202,
        'true',
        {
          approval_id: body.approval_id,
          status: 'pending',
          tool_id: TOOL,
          approver: 'owner',
          expires_at: body.expires_at,
        },
      ],
    );
  } finally {
    await store.close();
  }
});

test('polling is scoped to the workspace and user, free, rate limited, and settles an expired approval', async () => {
  const { store, ws, request, call } = await world('poll.sqlite');
  try {
    const { approval_id: id } = await (await request()).json();
    const before = await store.getCallUsage(
      ws.id,
      new Date().toISOString().slice(0, 7),
    );
    const poll = (opts) => call(`/v1/approvals/${id}`, opts);
    assert.deepEqual(await (await poll()).json(), {
      approval_id: id,
      status: 'pending',
      tool_id: TOOL,
      approver: 'owner',
      expires_at: (await store.getApproval(ws.id, id)).expiresAt,
    });
    const other = await poll({ headers: { 'gori-user-id': 'someone' } });
    assert.deepEqual(
      [other.status, (await other.json()).error],
      [404, 'approval_not_found'],
    );
    const ws2 = await store.createWorkspace('Other');
    const key2 = (await store.createApiKey(ws2.id, 'x')).token;
    assert.equal((await poll({ key: key2 })).status, 404);
    assert.equal((await call('/v1/approvals/apr_nope')).status, 404);
    assert.equal(
      await store.getCallUsage(ws.id, new Date().toISOString().slice(0, 7)),
      before,
    );

    // One already past its expiry: the poll settles it.
    const [{ id: connectionId }] = await store.listConnections(ws.id);
    const old = await store.createApproval({
      workspaceId: ws.id,
      userId: '',
      apiKeyId: 'k',
      toolId: TOOL,
      connectionId,
      input: {},
      idempotencyKey: 'old',
      fingerprint: 'f',
      ttlMs: -1000,
    });
    const expired = await (await call(`/v1/approvals/${old.id}`)).json();
    assert.equal(expired.status, 'expired');
    assert.equal((await store.getApproval(ws.id, old.id)).status, 'expired');
    const events = await store.listAuditEvents({ workspaceId: ws.id });
    const event = events.find((e) => e.action === 'approval.expired');
    assert.equal(event.actor, 'system');
  } finally {
    await store.close();
  }
});

test('the 61st poll in a minute is rate limited, and a key that reaches no connected-account tool cannot poll', async () => {
  const { store, ws, request, call } = await world('rate.sqlite');
  try {
    const { approval_id: id } = await (await request()).json();
    // 60 polls fill the counter, spent on the store directly. A far-future minute never resets (the store resets only on a newer
    // one), so the real poll is refused even when the clock passes a minute boundary during the test.
    for (let i = 0; i < 60; i += 1)
      await store.reserveRate(
        ws.id,
        'gori.get_approval',
        '9999-12-31T23:59',
        60,
      );
    const last = await call(`/v1/approvals/${id}`);
    assert.deepEqual(
      [last.status, (await last.json()).error],
      [429, 'rate_limited'],
    );
    const scoped = (
      await store.createApiKey(ws.id, 'narrow', { scope: ['kakao_search.*'] })
    ).token;
    const refused = await call(`/v1/approvals/${id}`, { key: scoped });
    assert.deepEqual(
      [refused.status, (await refused.json()).error],
      [403, 'tool_not_allowed'],
    );
  } finally {
    await store.close();
  }
});

test('MCP: a held write returns the pending text without isError, and get_approval reports the status', async () => {
  const { store, mcp } = await world('mcp.sqlite');
  try {
    const result = await mcp('kakao_list_calendars', {
      idempotency_key: 'm-1',
    });
    assert.equal(result.isError, undefined);
    const id = result._meta['gori/approval_id'];
    assert.match(
      result.content[0].text,
      new RegExp(
        `^pending_approval: the account owner must approve this at ${PUBLIC}/v1/approvals/${id}/review\\?t=\\S+ before \\S+\\. Give them the link; Gori runs it once approved\\. Check with get_approval \\{"approval_id":"${id}"\\}\\.$`,
      ),
    );
    const status = await mcp('get_approval', { approval_id: id });
    assert.equal(JSON.parse(status.content[0].text).status, 'pending');
    const missing = await mcp('get_approval', { approval_id: 'apr_nope' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /^approval_not_found: /);
    const replay = await mcp('kakao_list_calendars', {
      idempotency_key: 'm-1',
    });
    assert.equal(JSON.parse(replay.content[0].text).approval_id, id);
  } finally {
    await store.close();
  }
});

test('the operator key never gets an approval: write tools stay forbidden', async () => {
  const { store, call } = await world('operator.sqlite');
  try {
    const res = await call(`/v1/tools/${TOOL}/execute`, {
      method: 'POST',
      key: 'tool-key',
      body: {},
      headers: { 'idempotency-key': 'o-1' },
    });
    assert.deepEqual(
      [res.status, (await res.json()).error],
      [403, 'tool_not_allowed'],
    );
    assert.equal(
      (await call('/v1/approvals/apr_x', { key: 'tool-key' })).status,
      403,
    );
  } finally {
    await store.close();
  }
});

test('GET /v1/connections shows approval_signin, and the workspace key cannot change it', async () => {
  const { store, ws, call } = await world('signin.sqlite');
  try {
    const {
      connections: [{ id, approval_signin: before }],
    } = await (await call('/v1/connections')).json();
    assert.equal(before, 'restricted');
    const patch = await call(`/v1/connections/${id}`, {
      method: 'PATCH',
      body: { approval_signin: 'quick' },
    });
    assert.deepEqual(
      [patch.status, (await patch.json()).error],
      [400, 'invalid_input'],
    );
    const withLabel = await call(`/v1/connections/${id}`, {
      method: 'PATCH',
      body: { label: 'x', approval_signin: 'quick' },
    });
    assert.equal(withLabel.status, 400);
    assert.equal(
      (await store.listConnections(ws.id))[0].approval_signin,
      'restricted',
    );
    assert.equal(
      (await (await call(`/v1/connections/${id}`)).json()).approval_signin,
      'restricted',
    );
  } finally {
    await store.close();
  }
});

test('without GORI_PUBLIC_URL a workspace policy of required still holds the write: 409 and no provider call', async () => {
  const { env, store, ws, token, calls } = await world('nopublic.sqlite');
  try {
    const plain = tools.map((tool) =>
      tool.id === TOOL ? { ...tool, access: 'write', approval: 'none' } : tool,
    );
    delete env.GORI_PUBLIC_URL;
    await store.setToolPolicy(ws.id, TOOL, 'required');
    const handler = createHandler(env, {
      store,
      catalog: plain,
      fetcher: async (url) => {
        calls.push(String(url));
        return Response.json({});
      },
    });
    const res = await handler(
      new Request(`https://gori.test/v1/tools/${TOOL}/execute`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': 'k-1',
        },
        body: '{}',
      }),
    );
    assert.deepEqual(
      [res.status, (await res.json()).error],
      [409, 'connection_not_approvable'],
    );
    assert.deepEqual(calls, []);
  } finally {
    await store.close();
  }
});

// A workspace with a saved DART key, for writes members approve (#77).
async function keyedWorld(file) {
  const w = await world(file);
  await w.store.addProviderCredentials(w.ws.id, 'dart', 'Main', {
    apiKey: 'dart-key',
  });
  const hold = (key = 'k-m') =>
    w.call(`/v1/tools/${KEYED}/execute`, {
      method: 'POST',
      body: { input: { corp_code: '00126380' } },
      headers: { 'idempotency-key': key },
    });
  return { ...w, hold };
}

test('a held key-based write answers 202 with a dashboard link and says members approve it', async () => {
  const { store, ws, hold, call, mcp, calls } =
    await keyedWorld('keyed.sqlite');
  try {
    const res = await hold();
    const body = await res.json();
    assert.equal(res.status, 202);
    assert.equal(
      body.approval_url,
      `${PUBLIC}/dashboard/#/workspaces/${ws.id}?tab=approvals&approval=${body.approval_id}`,
    );
    assert.equal(body.approver, 'members');
    assert.deepEqual(calls, []);
    const row = await store.getApproval(ws.id, body.approval_id);
    assert.deepEqual([row.approver, row.accountRef], ['members', null]);
    assert.equal(
      (await (await call(`/v1/approvals/${body.approval_id}`)).json()).approver,
      'members',
    );
    const result = await mcp('dart_get_company', {
      corp_code: '00126380',
      idempotency_key: 'k-mcp',
    });
    assert.match(
      result.content[0].text,
      /^pending_approval: a workspace member must approve this on the Gori dashboard at \S+\/dashboard\/#\/workspaces\/\S+ before \S+\. Give them the link; Gori runs it once approved\./,
    );
  } finally {
    await store.close();
  }
});

test('the signed link never opens or decides an approval members decide', async () => {
  const { store, ws, call, handler } = await keyedWorld('keyed-link.sqlite');
  try {
    const made = await store.createApproval({
      workspaceId: ws.id,
      userId: '',
      apiKeyId: 'k1',
      toolId: KEYED,
      connectionId: 'pc_x',
      input: { corp_code: '00126380' },
      idempotencyKey: 'i',
      fingerprint: 'f',
      ttlMs: 900000,
      approver: 'members',
    });
    const review = await call(
      `/v1/approvals/${made.id}/review?t=${made.token}`,
      { key: null },
    );
    assert.match(await review.text(), /data-state="invalid"/);
    const deny = await handler(
      new Request(`https://gori.test/v1/approvals/${made.id}/deny`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `t=${made.token}`,
      }),
    );
    assert.match(await deny.text(), /data-state="invalid"/);
    assert.equal((await store.getApproval(ws.id, made.id)).status, 'pending');
  } finally {
    await store.close();
  }
});
