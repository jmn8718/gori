import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { createHandler } from '../src/handler.js';
import { onlyPublic } from '../../../packages/core/test/integration-helpers.js';
// Integrations start off on a fresh database; these tests switch them all on, as an admin would.

const dir = mkdtempSync(join(tmpdir(), 'gori-admin-int-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const ADMIN = 'a'.repeat(40);
const makeEnv = (file, extra = {}) => ({
  GORI_STORAGE: 'sqlite',
  GORI_SQLITE_PATH: join(dir, file),
  GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  GORI_API_KEY: 'tool-key',
  GORI_ADMIN_KEY: ADMIN,
  ...extra,
});

test('workspace, key and credential flow over HTTP, then usage and audit', async () => {
  const env = makeEnv('flow.sqlite');
  const store = await openStore(env);
  const providerCalls = [];
  const handler = createHandler(env, {
    store,
    fetcher: async (url, options) => {
      providerCalls.push(options.headers.Authorization);
      return Response.json({ documents: [] });
    },
  });
  const bodies = [];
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
    bodies.push(text);
    return { status: response.status, json: JSON.parse(text) };
  };
  try {
    const workspace = await send('POST', '/v1/admin/workspaces', {
      body: { name: 'Acme' },
    });
    assert.equal(workspace.status, 201);
    const id = workspace.json.id;
    const key = await send('POST', `/v1/admin/workspaces/${id}/keys`, {
      body: { name: 'agent' },
    });
    assert.equal(key.status, 201);
    assert.match(key.json.token, /^gori_[a-f0-9]{64}$/);
    const saved = await send('POST', `/v1/admin/workspaces/${id}/credentials`, {
      body: {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'kk-secret-value' },
      },
    });
    assert.equal(saved.status, 201);
    assert.deepEqual(Object.keys(saved.json).sort(), [
      'created_at',
      'id',
      'label',
      'provider',
      'updated_at',
    ]);

    // The new key executes a tool with the workspace's own credentials.
    const execute = await send(
      'POST',
      '/v1/tools/kakao_search.search_places/execute',
      { token: key.json.token, body: { query: '비밀 검색어' } },
    );
    assert.equal(execute.status, 200);
    assert.deepEqual(providerCalls, ['KakaoAK kk-secret-value']);

    const usage = await send('GET', '/v1/admin/usage?by=workspace');
    assert.deepEqual(
      usage.json.map((row) => [row.key, row.count]),
      [[id, 1]],
    );
    const executions = await send('GET', '/v1/admin/executions');
    assert.equal(executions.json.items.length, 1);
    assert.equal(
      executions.json.items[0].tool_id,
      'kakao_search.search_places',
    );
    const audit = await send('GET', '/v1/admin/audit');
    assert.deepEqual(audit.json.items.map((event) => event.action).sort(), [
      'api_key.create',
      'credential.set',
      'workspace.create',
    ]);
    assert.ok(audit.json.items.every((event) => event.actor === 'admin-key'));

    const everything = bodies.join('\n');
    assert.ok(
      !everything.includes('kk-secret-value'),
      'the provider secret is never returned',
    );
    assert.ok(
      !everything.includes('비밀'),
      'search text is never recorded or returned',
    );
    assert.equal(
      everything.split(key.json.token).length - 1,
      1,
      'the token appears only in its creation response',
    );
    assert.ok(!/token_hash|"ciphertext"/.test(everything));

    assert.equal(
      (await send('GET', '/v1/admin/me', { token: key.json.token })).status,
      401,
    );
    assert.equal(
      (await send('GET', '/v1/tools', { token: ADMIN })).status,
      401,
    );
  } finally {
    await store.close();
  }
});

test('a workspace key calls a tool over MCP and the execution is listed with channel mcp', async () => {
  const env = makeEnv('mcp.sqlite');
  const store = await openStore(env);
  const handler = createHandler(env, {
    store,
    fetcher: async () => Response.json({ documents: [] }),
  });
  // Only three integrations public, so the listing stays short (after createHandler, which installs gori.config.js).
  onlyPublic(['kakao_search', 'dart', 'gmail']);
  const send = (path, { token, body } = {}) =>
    handler(
      new Request(`https://gori.test${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${token ?? ADMIN}`,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body), duplex: 'half' } : {}),
      }),
    );
  try {
    const workspace = await (
      await send('/v1/admin/workspaces', { body: { name: 'Acme' } })
    ).json();
    const key = await (
      await send(`/v1/admin/workspaces/${workspace.id}/keys`, {
        body: { name: 'agent' },
      })
    ).json();
    const saved = await send(
      `/v1/admin/workspaces/${workspace.id}/credentials`,
      {
        body: {
          provider: 'kakao_search',
          label: 'Main',
          secrets: { restApiKey: 'kk' },
        },
      },
    );
    assert.equal(saved.status, 201);
    const listed = await (
      await send('/mcp', {
        token: key.token,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
    ).json();
    assert.deepEqual(
      listed.result.tools.map((tool) => tool.name),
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
        'list_connections',
        'get_approval',
      ],
    );
    const called = await (
      await send('/mcp', {
        token: key.token,
        body: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'kakao_search_search_places',
            arguments: { query: '서울' },
          },
        },
      })
    ).json();
    assert.deepEqual(called.result.structuredContent, { documents: [] });
    const missing = await (
      await send('/mcp', {
        token: key.token,
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'dart_get_company',
            arguments: { corp_code: '00126380' },
          },
        },
      })
    ).json();
    assert.match(missing.result.content[0].text, /^provider_not_connected:/);
    const executions = await (await send('/v1/admin/executions')).json();
    assert.deepEqual(
      executions.items
        .map((item) => [item.tool_id, item.channel, item.error_code])
        .sort(),
      [
        ['dart.get_company', 'mcp', 'provider_not_connected'],
        ['kakao_search.search_places', 'mcp', null],
      ],
    );
    assert.equal(
      (
        await send('/mcp', {
          body: { jsonrpc: '2.0', id: 4, method: 'ping' },
          token: ADMIN,
        })
      ).status,
      401,
      'the admin key is not a tool key',
    );
  } finally {
    await store.close();
  }
});

test('without GORI_ADMIN_KEY the admin surface is invisible', async () => {
  const env = makeEnv('off.sqlite', { GORI_ADMIN_KEY: undefined });
  const store = await openStore(env);
  try {
    const response = await createHandler(env, { store })(
      new Request('https://gori.test/v1/admin/me', {
        headers: { authorization: `Bearer ${ADMIN}` },
      }),
    );
    assert.equal(response.status, 404);
  } finally {
    await store.close();
  }
});

test('the server refuses to start when GORI_ADMIN_KEY is invalid', async () => {
  const entry = new URL('../src/index.js', import.meta.url).pathname;
  for (const [bad, expectation] of [
    ['short-key-123', /at least 32/],
    ['t'.repeat(40), /must differ from GORI_API_KEY/],
  ]) {
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [entry], {
        env: {
          PATH: process.env.PATH,
          PORT: '0',
          GORI_API_KEY: 't'.repeat(40),
          GORI_ADMIN_KEY: bad,
        },
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('close', (code) => resolve({ code, stderr }));
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /GORI_ADMIN_KEY/);
    assert.match(result.stderr, expectation);
    assert.ok(!result.stderr.includes(bad), 'the key value is never printed');
  }
});

test('the quota is set over the admin API, shown on the workspace, enforced, and audited', async () => {
  const env = makeEnv('quota-admin.sqlite', {
    GORI_DEFAULT_MONTHLY_CALLS: '50',
  });
  const store = await openStore(env);
  const handler = createHandler(env, {
    store,
    fetcher: async () => Response.json({ documents: [] }),
  });
  const send = async (method, path, { token = ADMIN, body } = {}) => {
    const response = await handler(
      new Request(`https://gori.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body), duplex: 'half' } : {}),
      }),
    );
    return {
      status: response.status,
      json: await response.json().catch(() => null),
      headers: response.headers,
    };
  };
  try {
    const { json: workspace } = await send('POST', '/v1/admin/workspaces', {
      body: { name: 'Acme' },
    });
    const { json: key } = await send(
      'POST',
      `/v1/admin/workspaces/${workspace.id}/keys`,
      { body: { name: 'agent' } },
    );
    await send('POST', `/v1/admin/workspaces/${workspace.id}/credentials`, {
      body: {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'kk' },
      },
    });
    const inherited = await send('GET', `/v1/admin/workspaces/${workspace.id}`);
    assert.deepEqual(
      [
        inherited.json.quota.limit,
        inherited.json.quota.source,
        inherited.json.quota.used,
      ],
      [50, 'env', 0],
    );

    assert.equal(
      (
        await send('PUT', `/v1/admin/workspaces/${workspace.id}/quota`, {
          body: { monthly_call_limit: 1 },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await send('POST', '/v1/tools/kakao_search.search_places/execute', {
          token: key.token,
          body: { query: 'x' },
        })
      ).status,
      200,
    );
    const refused = await send(
      'POST',
      '/v1/tools/kakao_search.search_places/execute',
      { token: key.token, body: { query: 'x' } },
    );
    assert.deepEqual(
      [
        refused.status,
        { ...refused.json, execution_id: typeof refused.json.execution_id },
      ],
      [429, { error: 'quota_exceeded', execution_id: 'string' }],
    );
    const shown = await send('GET', `/v1/admin/workspaces/${workspace.id}`);
    assert.deepEqual(
      [
        shown.json.quota.limit,
        shown.json.quota.source,
        shown.json.quota.used,
        shown.json.quota.remaining,
      ],
      [1, 'workspace', 1, 0],
    );

    assert.equal(
      (
        await send('PUT', `/v1/admin/workspaces/${workspace.id}/quota`, {
          body: { monthly_call_limit: 'many' },
        })
      ).json.error,
      'invalid_input',
    );
    assert.equal(
      (
        await send('PUT', `/v1/admin/workspaces/${workspace.id}/quota`, {
          body: { monthly_call_limit: null },
        })
      ).json.source,
      'env',
    );
    assert.equal(
      (
        await send('POST', '/v1/tools/kakao_search.search_places/execute', {
          token: key.token,
          body: { query: 'x' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await send('PUT', `/v1/admin/workspaces/${workspace.id}/quota`, {
          token: 'wrong',
          body: { monthly_call_limit: 5 },
        })
      ).status,
      401,
    );

    const audit = (
      await send('GET', `/v1/admin/audit?workspace=${workspace.id}`)
    ).json.items.filter((event) => event.action === 'quota.set');
    assert.deepEqual(
      audit
        .map((event) => event.details)
        .sort((a, b) => String(a.to).localeCompare(String(b.to))),
      [
        { from: null, to: 1 },
        { from: 1, to: null },
      ],
    );
  } finally {
    await store.close();
  }
});

const startServer = (env) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [new URL('../src/index.js', import.meta.url).pathname],
      { env: { PATH: process.env.PATH, PORT: '0', ...env } },
    );
    let stderr = '';
    const done = (code) => resolve({ code, stderr });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.includes('env_credentials_ignored')) {
        child.kill();
      }
    });
    child.on('close', done);
    // A safety stop only: a passing start is killed as soon as the warning appears. Generous, since a fresh database runs every migration.
    setTimeout(() => child.kill(), 15000).unref();
  });

test('the server refuses to start without GORI_STORAGE', async () => {
  const result = await startServer({ GORI_API_KEY: 't'.repeat(40) });
  assert.notEqual(result.code, 0);
  assert.match(
    result.stderr,
    /GORI_STORAGE is required \(sqlite or postgres\)/,
  );
});

test('the server warns once about provider key variables it ignores, naming them and never their values', async () => {
  const result = await startServer({
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: join(dir, 'legacy.sqlite'),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    KAKAO_REST_API_KEY: 'legacy-secret-value',
    OPENDART_API_KEY: 'legacy-secret-value',
  });
  assert.match(
    result.stderr,
    /env_credentials_ignored KAKAO_REST_API_KEY OPENDART_API_KEY/,
  );
  assert.ok(!result.stderr.includes('legacy-secret-value'));
  assert.equal(result.stderr.match(/env_credentials_ignored/g).length, 1);
});

test('a workspace with two Kakao keys names one per call; without a name the call lists the labels', async () => {
  const env = makeEnv('many-keys.sqlite');
  const store = await openStore(env);
  const providerCalls = [];
  const handler = createHandler(env, {
    store,
    fetcher: async (url, options) => {
      providerCalls.push(options.headers.Authorization);
      return Response.json({ documents: [] });
    },
  });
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
    return { status: response.status, json: await response.json() };
  };
  try {
    const { json: workspace } = await send('POST', '/v1/admin/workspaces', {
      body: { name: 'Acme' },
    });
    const { json: key } = await send(
      'POST',
      `/v1/admin/workspaces/${workspace.id}/keys`,
      { body: { name: 'agent' } },
    );
    const add = (label) =>
      send('POST', `/v1/admin/workspaces/${workspace.id}/credentials`, {
        body: {
          provider: 'kakao_search',
          label,
          secrets: { restApiKey: `key-${label}` },
        },
      });
    const first = await add('Team A');
    await add('Team B');
    assert.deepEqual(
      [(await add('Team A')).status, (await add('Team A')).json.error],
      [409, 'label_taken'],
    );
    const run = (input) =>
      send('POST', '/v1/tools/kakao_search.search_places/execute', {
        token: key.token,
        body: input,
      });
    const unnamed = await run({ query: '서울' });
    assert.ok(unnamed.json.execution_id);
    delete unnamed.json.execution_id;
    assert.deepEqual(unnamed, {
      status: 409,
      json: { error: 'connection_required', connections: ['Team A', 'Team B'] },
    });
    assert.equal(
      (await run({ query: '서울', connection: 'Team B' })).status,
      200,
    );
    assert.equal(
      (await run({ query: '서울', connection: 'Team C' })).json.error,
      'connection_not_found',
    );
    // Renamed and replaced, then removed: the last key left is used without a name.
    const patched = await send(
      'PATCH',
      `/v1/admin/workspaces/${workspace.id}/credentials/${first.json.id}`,
      { body: { label: 'Primary', secrets: { restApiKey: 'key-new' } } },
    );
    assert.deepEqual([patched.status, patched.json.label], [200, 'Primary']);
    assert.equal(
      (await run({ query: '서울', connection: 'Primary' })).status,
      200,
    );
    const listed = (
      await send('GET', `/v1/admin/workspaces/${workspace.id}/credentials`)
    ).json;
    const teamB = listed.find((row) => row.label === 'Team B');
    assert.equal(
      (
        await send(
          'DELETE',
          `/v1/admin/workspaces/${workspace.id}/credentials/${teamB.id}`,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await send(
          'DELETE',
          `/v1/admin/workspaces/${workspace.id}/credentials/${teamB.id}`,
        )
      ).status,
      404,
    );
    assert.equal((await run({ query: '서울' })).status, 200);
    assert.deepEqual(providerCalls, [
      'KakaoAK key-Team B',
      'KakaoAK key-new',
      'KakaoAK key-new',
    ]);
    assert.ok(
      !JSON.stringify(listed).includes('key-'),
      'secrets are never listed',
    );
  } finally {
    await store.close();
  }
});
