import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '@gorihq/core';
import { AdminError, createAdminService } from '@gorihq/core/admin';
import { handleAdmin } from '../src/admin/http.js';

const KEY = 'k'.repeat(40);
const env = { GORI_ADMIN_KEY: KEY, GORI_API_KEY: 'tool-key' };
const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };

// A fake service that records (method, ...args) and answers with a canned or error result.
function fakeService(overrides = {}) {
  const calls = [];
  const service = new Proxy(
    {},
    {
      get:
        (_, name) =>
        async (...args) => {
          calls.push([name, ...args]);
          const answer = overrides[name];
          if (answer instanceof Error) throw answer;
          return answer ?? { ok: name };
        },
    },
  );
  return { calls, service };
}
async function call(
  method,
  path,
  {
    body,
    headers = {},
    key = KEY,
    environment = env,
    service = fakeService().service,
    resolvePrincipal,
    log,
  } = {},
) {
  const init = {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
  };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers['content-type'] ??= 'application/json';
  }
  const response = await handleAdmin(
    new Request(`https://gori.test${path}`, init),
    environment,
    {
      service,
      ...(resolvePrincipal ? { resolvePrincipal } : {}),
      ...(log ? { log } : {}),
    },
  );
  return (
    response && {
      response,
      status: response.status,
      body: await response.json().catch(() => null),
    }
  );
}

const ROUTES = [
  ['GET', '/v1/admin/me', undefined, 200, ['me', owner]],
  ['GET', '/v1/admin/providers', undefined, 200, ['listProviders', owner]],
  ['GET', '/v1/admin/tools', undefined, 200, ['listTools', owner]],
  [
    'GET',
    '/v1/admin/workspaces?limit=2&cursor=c',
    undefined,
    200,
    ['listWorkspaces', owner, { limit: '2', cursor: 'c' }],
  ],
  [
    'POST',
    '/v1/admin/workspaces',
    { name: 'Acme' },
    201,
    ['createWorkspace', owner, { name: 'Acme' }],
  ],
  [
    'GET',
    '/v1/admin/workspaces/w1',
    undefined,
    200,
    ['getWorkspace', owner, 'w1'],
  ],
  [
    'PUT',
    '/v1/admin/workspaces/w1/quota',
    { monthly_call_limit: 100 },
    200,
    ['setQuota', owner, 'w1', { monthly_call_limit: 100 }],
  ],
  [
    'GET',
    '/v1/admin/workspaces/w1/keys',
    undefined,
    200,
    ['listApiKeys', owner, 'w1'],
  ],
  [
    'POST',
    '/v1/admin/workspaces/w1/keys',
    { name: 'agent' },
    201,
    ['createApiKey', owner, 'w1', { name: 'agent' }],
  ],
  [
    'DELETE',
    '/v1/admin/workspaces/w1/keys/k1',
    undefined,
    200,
    ['revokeApiKey', owner, 'w1', 'k1'],
  ],
  [
    'GET',
    '/v1/admin/workspaces/w1/credentials',
    undefined,
    200,
    ['listCredentials', owner, 'w1'],
  ],
  [
    'POST',
    '/v1/admin/workspaces/w1/credentials',
    { provider: 'kakao_search', label: 'Main', secrets: { restApiKey: 'k' } },
    201,
    [
      'addCredentials',
      owner,
      'w1',
      { provider: 'kakao_search', label: 'Main', secrets: { restApiKey: 'k' } },
    ],
  ],
  [
    'PATCH',
    '/v1/admin/workspaces/w1/credentials/c1',
    { label: 'Spare' },
    200,
    ['updateCredentials', owner, 'w1', 'c1', { label: 'Spare' }],
  ],
  [
    'DELETE',
    '/v1/admin/workspaces/w1/credentials/c1',
    undefined,
    200,
    ['deleteCredentials', owner, 'w1', 'c1'],
  ],
  [
    'POST',
    '/v1/admin/credentials/rotate',
    undefined,
    200,
    ['rotateCredentials', owner],
  ],
  [
    'GET',
    '/v1/admin/usage?workspace=operator&since=7d&until=2026-11-09&by=tool',
    undefined,
    200,
    [
      'usageSummary',
      owner,
      {
        workspaceId: 'operator',
        since: '7d',
        until: '2026-11-09',
        groupBy: 'tool',
      },
    ],
  ],
  [
    'GET',
    '/v1/admin/executions?workspace=w1&limit=5',
    undefined,
    200,
    [
      'listExecutions',
      owner,
      {
        workspaceId: 'w1',
        since: undefined,
        until: undefined,
        limit: '5',
        cursor: undefined,
        id: undefined,
      },
    ],
  ],
  [
    'GET',
    '/v1/admin/executions?id=ex-1',
    undefined,
    200,
    [
      'listExecutions',
      owner,
      {
        workspaceId: undefined,
        since: undefined,
        until: undefined,
        limit: undefined,
        cursor: undefined,
        id: 'ex-1',
      },
    ],
  ],
  [
    'GET',
    '/v1/admin/oauth/providers',
    undefined,
    200,
    ['listOAuthProviders', owner],
  ],
  [
    'PUT',
    '/v1/admin/oauth/providers/google',
    { client_id: 'cid', client_secret: 's', scopes: ['openid'], enabled: true },
    200,
    [
      'setOAuthProvider',
      owner,
      'google',
      {
        client_id: 'cid',
        client_secret: 's',
        scopes: ['openid'],
        enabled: true,
      },
    ],
  ],
  [
    'DELETE',
    '/v1/admin/oauth/providers/google',
    undefined,
    200,
    ['deleteOAuthProvider', owner, 'google'],
  ],
  [
    'GET',
    '/v1/admin/workspaces/w1/connections',
    undefined,
    200,
    ['listConnections', owner, 'w1'],
  ],
  [
    'POST',
    '/v1/admin/workspaces/w1/connections/start',
    { provider: 'google', label: 'work' },
    200,
    ['startConnection', owner, 'w1', { provider: 'google', label: 'work' }],
  ],
  [
    'PATCH',
    '/v1/admin/workspaces/w1/connections/c1',
    { label: 'office' },
    200,
    ['updateConnection', owner, 'w1', 'c1', { label: 'office' }],
  ],
  [
    'DELETE',
    '/v1/admin/workspaces/w1/connections/c1',
    undefined,
    200,
    ['deleteConnection', owner, 'w1', 'c1'],
  ],
  [
    'PUT',
    '/v1/admin/workspaces/w1/approval-default',
    { approval: 'none' },
    200,
    ['setApprovalDefault', owner, 'w1', { approval: 'none' }],
  ],
  [
    'PATCH',
    '/v1/admin/workspaces/w1',
    { name: 'Renamed' },
    200,
    ['renameWorkspace', owner, 'w1', { name: 'Renamed' }],
  ],
  [
    'GET',
    '/v1/admin/audit',
    undefined,
    200,
    [
      'listAuditEvents',
      owner,
      {
        workspaceId: undefined,
        since: undefined,
        until: undefined,
        limit: undefined,
        cursor: undefined,
      },
    ],
  ],
];
for (const [method, path, body, status, expected] of ROUTES) {
  test(`${method} ${path.split('?')[0]} calls ${expected[0]} and returns ${status}`, async () => {
    const { calls, service } = fakeService();
    const result = await call(method, path, { body, service });
    assert.equal(result.status, status);
    assert.deepEqual(result.body, { ok: expected[0] });
    assert.deepEqual(calls, [expected]);
  });
}

test('admin paths return 404, never 401, when GORI_ADMIN_KEY is unset or there is no service', async () => {
  assert.equal(
    (await call('GET', '/v1/admin/me', { environment: { GORI_API_KEY: 'x' } }))
      .status,
    404,
  );
  assert.equal(
    (
      await call('GET', '/v1/admin/me', {
        environment: { GORI_ADMIN_KEY: KEY },
        service: null,
      })
    ).status,
    404,
  );
  assert.deepEqual(
    (await call('GET', '/v1/admin/me', { environment: {}, key: null })).body,
    { error: 'not_found' },
  );
});

test('missing, wrong or tool-key tokens return 401', async () => {
  for (const key of [null, 'wrong', 'tool-key']) {
    const result = await call('GET', '/v1/admin/me', { key });
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: 'unauthorized' });
  }
});

test('a workspace key cannot reach the approval default', async () => {
  const result = await call('PUT', '/v1/admin/workspaces/w1/approval-default', {
    body: { approval: 'none' },
    key: `gori_${'a'.repeat(64)}`,
  });
  assert.equal(result.status, 401);
});

test('the admin key does not authenticate to /v1/tools', async () => {
  const response = await handleRequest(
    new Request('https://gori.test/v1/tools', {
      headers: { authorization: `Bearer ${KEY}` },
    }),
    env,
  );
  assert.equal(response.status, 401);
});

test('paths outside /v1/admin return null so the server can fall through', async () => {
  for (const path of [
    '/v1/tools',
    '/health',
    '/v1/administrator',
    '/v1/adminx/me',
  ]) {
    assert.equal(
      await handleAdmin(new Request(`https://gori.test${path}`), env, {
        service: fakeService().service,
      }),
      null,
      path,
    );
  }
});

test('AdminError codes map to statuses with a code and message body', async () => {
  const table = {
    invalid_input: 400,
    not_found: 404,
    forbidden: 403,
    credentials_not_configured: 409,
    credential_unavailable: 500,
  };
  for (const [errorCode, status] of Object.entries(table)) {
    const { service } = fakeService({
      me: new AdminError(errorCode, `msg ${errorCode}`),
    });
    const result = await call('GET', '/v1/admin/me', { service });
    assert.equal(result.status, status, errorCode);
    assert.deepEqual(result.body, {
      error: errorCode,
      message: `msg ${errorCode}`,
    });
  }
});

test('an unexpected throw returns a generic 500 without detail', async () => {
  const { service } = fakeService({
    me: new Error('connection to db at 10.0.0.5 refused'),
  });
  const result = await call('GET', '/v1/admin/me', { service });
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, { error: 'internal_error' });
});

test('unexpected failures are logged with the route and error name only', async () => {
  const logs = [];
  const { service } = fakeService({
    getWorkspace: Object.assign(
      new Error('connection to db at 10.0.0.5 refused, token gori_x'),
      { name: 'ConnectionError' },
    ),
  });
  const result = await call('GET', '/v1/admin/workspaces/secret-id-123', {
    service,
    log: (line) => logs.push(line),
  });
  assert.equal(result.status, 500);
  assert.deepEqual(logs, [
    'admin_request_failed method=GET route=workspaces/:id error=ConnectionError',
  ]);
});

test('a key saved but not audited is logged by id, never by token', async () => {
  const logs = [];
  const orphan = Object.assign(new Error('audit down'), { name: 'Error' });
  Object.defineProperty(orphan, 'result', {
    value: { id: 'k9', token: `gori_${'a'.repeat(64)}` },
    enumerable: false,
  });
  const { service } = fakeService({ createApiKey: orphan });
  const result = await call('POST', '/v1/admin/workspaces/w1/keys', {
    body: { name: 'agent' },
    service,
    log: (line) => logs.push(line),
  });
  assert.equal(result.status, 500);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /^api_key_created_unaudited workspace=w1 key=k9$/);
  assert.ok(!logs.join('\n').includes('gori_'));
});

test('AdminErrors are not logged as failures', async () => {
  const logs = [];
  const { service } = fakeService({ me: new AdminError('not_found', 'x') });
  await call('GET', '/v1/admin/me', {
    service,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(logs, []);
});

test('every response carries Cache-Control: no-store', async () => {
  for (const result of [
    await call('GET', '/v1/admin/me'),
    await call('GET', '/v1/admin/me', { key: null }),
    await call('GET', '/v1/admin/nope'),
    await call('DELETE', '/v1/admin/me'),
  ]) {
    assert.equal(result.response.headers.get('cache-control'), 'no-store');
  }
});

test('a wrong method on a known path returns 405 with Allow', async () => {
  const result = await call('DELETE', '/v1/admin/workspaces');
  assert.equal(result.status, 405);
  assert.equal(result.response.headers.get('allow'), 'GET, POST');
  assert.equal(
    (await call('GET', '/v1/admin/workspaces/w1/keys/k1')).response.headers.get(
      'allow',
    ),
    'DELETE',
  );
});

test('unknown admin paths return 404', async () => {
  for (const path of [
    '/v1/admin',
    '/v1/admin/',
    '/v1/admin/nope',
    '/v1/admin/workspaces/w1/extra',
  ])
    assert.equal((await call('GET', path)).status, 404, path);
});

test('writes require a JSON content type and valid JSON', async () => {
  assert.equal(
    (
      await call('POST', '/v1/admin/workspaces', {
        body: '{"name":"x"}',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    415,
  );
  const bad = await call('POST', '/v1/admin/workspaces', { body: '{' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { error: 'invalid_json' });
  assert.equal(
    (await call('POST', '/v1/admin/workspaces', { body: '[]' })).status,
    201,
  ); // the service validates the shape
});

test('writes over 4096 bytes are refused before the service runs', async () => {
  const { calls, service } = fakeService();
  const big = await call('POST', '/v1/admin/workspaces', {
    body: { name: 'x'.repeat(4096) },
    service,
  });
  assert.deepEqual(
    [big.status, big.body, calls.length],
    [413, { error: 'payload_too_large' }, 0],
  );
});

test('encoded slashes and broken escapes in path ids return 404', async () => {
  const { calls, service } = fakeService();
  for (const path of [
    '/v1/admin/workspaces/a%2Fb',
    '/v1/admin/workspaces/%E0%A4%A',
    '/v1/admin/workspaces/a%2fb/keys',
  ]) {
    assert.equal((await call('GET', path, { service })).status, 404, path);
  }
  assert.deepEqual(calls, []);
  assert.equal(
    (await call('GET', '/v1/admin/workspaces/a%20b', { service })).status,
    200,
  );
  assert.deepEqual(calls[0], ['getWorkspace', owner, 'a b']);
});

test('a malformed cursor is rejected as invalid_input by the real service', async () => {
  const service = createAdminService({
    store: { listWorkspaces: async () => [] },
    createAudit: () => ({}),
  });
  for (const cursor of ['!!!', 'bm90IGpzb24']) {
    const result = await call('GET', `/v1/admin/workspaces?cursor=${cursor}`, {
      service,
    });
    assert.equal(result.status, 400, cursor);
    assert.equal(result.body.error, 'invalid_input');
  }
});

test('another principal resolver changes the recorded actor with no other change (the seam)', async () => {
  const recorded = [];
  const service = createAdminService({
    store: {},
    createAudit: (actor) => ({
      createWorkspace: async (name) => {
        recorded.push(actor);
        return { id: 'w', name, created_at: 'now' };
      },
    }),
  });
  await call('POST', '/v1/admin/workspaces', { body: { name: 'A' }, service });
  await call('POST', '/v1/admin/workspaces', {
    body: { name: 'B' },
    service,
    resolvePrincipal: () => ({
      kind: 'admin',
      actor: 'user:alice',
      role: 'owner',
    }),
  });
  assert.deepEqual(recorded, ['admin-key', 'user:alice']);
});

test('the OAuth admin error codes map to statuses and the secret is not echoed back', async () => {
  for (const [errorCode, status] of [
    ['provider_disabled', 409],
    ['oauth_not_configured', 409],
    ['label_taken', 409],
    ['not_found', 404],
    ['invalid_input', 400],
  ]) {
    const result = await call('PUT', '/v1/admin/oauth/providers/google', {
      body: { client_id: 'c', client_secret: 'TOP-SECRET' },
      service: fakeService({
        setOAuthProvider: new AdminError(errorCode, 'nope'),
      }).service,
    });
    assert.equal(result.status, status, errorCode);
    assert.ok(!JSON.stringify(result.body).includes('TOP-SECRET'));
  }
});
test('OAuth admin routes with a body need JSON and answer a wrong method with 405', async () => {
  assert.equal(
    (
      await call('PUT', '/v1/admin/oauth/providers/google', {
        body: 'x=1',
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    415,
  );
  assert.equal(
    (await call('POST', '/v1/admin/oauth/providers/google', { body: {} }))
      .status,
    405,
  );
  assert.equal(
    (await call('GET', '/v1/admin/oauth/providers', { key: 'wrong' })).status,
    401,
  );
});

test('handleAdmin awaits an async principal resolver', async () => {
  const { status } = await call('GET', '/v1/admin/me', {
    resolvePrincipal: async () => owner,
  });
  assert.equal(status, 200);
  const denied = await call('GET', '/v1/admin/me', {
    resolvePrincipal: async () => null,
  });
  assert.equal(denied.status, 401);
});
