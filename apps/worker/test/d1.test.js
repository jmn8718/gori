import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKey } from '@gorihq/storage/crypto';
import worker from '../src/index.js';
import { d1Binding } from '../../../packages/storage/test/d1-double.js';

const ADMIN = 'a'.repeat(40);
const OPERATOR = 'operator-key-that-is-long-enough-0000';
// A fresh D1 database; every integration is public through gori.config.js.
const enabledBinding = () => d1Binding();
const settings = (extra = {}) => ({
  DB: enabledBinding(),
  GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  GORI_ADMIN_KEY: ADMIN,
  GORI_API_KEY: OPERATOR,
  ...extra,
});
const send = (env, method, path, { token = ADMIN, body, user } = {}) =>
  worker.fetch(
    new Request(`https://gori.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(user ? { 'gori-user-id': user } : {}),
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );

async function capture(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: await fn(), logged: lines.join('\n') };
  } finally {
    console.error = original;
  }
}

test('admin creates a workspace and a key on D1, and the audit log records both', async () => {
  const env = settings();
  const workspace = await send(env, 'POST', '/v1/admin/workspaces', {
    body: { name: 'Acme' },
  });
  assert.equal(workspace.status, 201);
  const { id } = await workspace.json();
  const key = await send(env, 'POST', `/v1/admin/workspaces/${id}/keys`, {
    body: { name: 'agent' },
  });
  assert.equal(key.status, 201);
  assert.match((await key.json()).token, /^gori_[a-f0-9]{64}$/);
  const audit = await (await send(env, 'GET', '/v1/admin/audit')).json();
  assert.deepEqual(audit.items.map((event) => event.action).sort(), [
    'api_key.create',
    'workspace.create',
  ]);
});

test('workspace key end to end on D1', async () => {
  const realFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    return Response.json({ documents: [] });
  };
  try {
    const env = settings({ GORI_DEFAULT_MONTHLY_CALLS: '1' });
    const { id } = await (
      await send(env, 'POST', '/v1/admin/workspaces', {
        body: { name: 'Acme' },
      })
    ).json();
    const { token } = await (
      await send(env, 'POST', `/v1/admin/workspaces/${id}/keys`, {
        body: { name: 'agent' },
      })
    ).json();
    assert.equal(
      (
        await send(env, 'POST', `/v1/admin/workspaces/${id}/credentials`, {
          body: {
            provider: 'kakao_search',
            label: 'Main',
            secrets: { restApiKey: 'kk' },
          },
        })
      ).status,
      201,
    );
    const call = () =>
      send(env, 'POST', '/v1/tools/kakao_search.search_places/execute', {
        token,
        body: { query: 'x' },
      });
    assert.equal((await call()).status, 200);
    const refused = await call();
    const refusedBody = await refused.json();
    assert.deepEqual(
      [
        refused.status,
        { ...refusedBody, execution_id: typeof refusedBody.execution_id },
      ],
      [429, { error: 'quota_exceeded', execution_id: 'string' }],
    );
    assert.equal(providerCalls, 1);
    const executions = await (
      await send(env, 'GET', `/v1/admin/executions?workspace=${id}`)
    ).json();
    assert.deepEqual(
      executions.items.map((e) => `${e.principal}:${e.error_code}`).sort(),
      ['workspace:null', 'workspace:quota_exceeded'],
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('OAuth on D1: an end user connects through the callback, the token refreshes on first use, then revoke', async () => {
  const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
  const realFetch = globalThis.fetch;
  const seen = [];
  let grants = 0;
  // Answers Google. The first token expires in a second, inside the refresh margin, so the first tool call must refresh it.
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    seen.push({ url: u, init });
    if (u === 'https://oauth2.googleapis.com/token') {
      grants += 1;
      return grants === 1
        ? Response.json({
            access_token: 'acc-1',
            refresh_token: 'ref-1',
            expires_in: 1,
            scope: `openid email ${GMAIL}`,
          })
        : Response.json({ access_token: 'acc-2', expires_in: 3600 });
    }
    if (u.startsWith('https://openid.connect.googleapis.com/'))
      return Response.json({ email: 'me@example.com' });
    if (u.startsWith('https://oauth2.googleapis.com/revoke'))
      return new Response(null, { status: 200 });
    return Response.json({ messages: [{ id: 'm1', threadId: 't1' }] });
  };
  try {
    const env = settings({ GORI_PUBLIC_URL: 'https://gori.example' });
    assert.equal(
      (
        await send(env, 'PUT', '/v1/admin/oauth/providers/google', {
          body: {
            client_id: 'cid',
            client_secret: 'csecret',
            scopes: [GMAIL],
            enabled: true,
          },
        })
      ).status,
      200,
    );
    const { id } = await (
      await send(env, 'POST', '/v1/admin/workspaces', {
        body: { name: 'Acme' },
      })
    ).json();
    const { token } = await (
      await send(env, 'POST', `/v1/admin/workspaces/${id}/keys`, {
        body: { name: 'agent' },
      })
    ).json();

    const user = 'u1';
    const started = await send(env, 'POST', '/v1/connections/start', {
      token,
      user,
      body: { provider: 'gmail', label: 'work' },
    });
    assert.equal(started.status, 200);
    const { authorize_url, connection_id } = await started.json();
    const poll = async (connectionId) =>
      (
        await (
          await send(env, 'GET', `/v1/connections/${connectionId}`, {
            token,
            user,
          })
        ).json()
      ).status;
    assert.equal(await poll(connection_id), 'pending');
    const state = new URL(authorize_url).searchParams.get('state');
    const back = await worker.fetch(
      new Request(
        `https://gori.test/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      ),
      env,
    );
    assert.equal(back.status, 200);
    assert.match(await back.text(), /Account connected/);
    const replay = await worker.fetch(
      new Request(
        `https://gori.test/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
      ),
      env,
    );
    assert.equal(replay.status, 400);
    assert.equal(await poll(connection_id), 'active');

    const call = await send(
      env,
      'POST',
      '/v1/tools/gmail.search_messages/execute',
      { token, user, body: { query: 'is:unread' } },
    );
    assert.equal(call.status, 200);
    assert.equal(grants, 2);
    const gmail = seen.filter((request) =>
      request.url.includes('gmail.googleapis.com'),
    );
    // A search lists messages, then reads each one: every Gmail call carries the refreshed token.
    assert.ok(
      gmail.length >= 1 &&
        gmail.every(
          (request) => request.init.headers.Authorization === 'Bearer acc-2',
        ),
    );
    // The refreshed tokens were written to D1: the stored version moved from the connect's 0 to 1.
    const [row] = env.DB.db
      .prepare(
        'SELECT token_version, status, user_id FROM oauth_connections WHERE workspace_id = ?',
      )
      .all(id);
    assert.deepEqual(
      [row.token_version, row.status, row.user_id],
      [1, 'active', user],
    );
    assert.equal(
      (
        await send(env, 'POST', '/v1/tools/gmail.search_messages/execute', {
          token,
          body: { query: 'is:unread' },
        })
      ).status,
      409,
      "workspace accounts are not the user's",
    );

    // A second start that is never finished reads as expired once its time is up.
    const abandoned = (
      await (
        await send(env, 'POST', '/v1/connections/start', {
          token,
          user,
          body: { provider: 'gmail' },
        })
      ).json()
    ).connection_id;
    env.DB.db
      .prepare('UPDATE oauth_connections SET expires_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', abandoned);
    assert.equal(await poll(abandoned), 'expired');
    assert.equal(
      (
        await send(env, 'DELETE', `/v1/connections/${abandoned}`, {
          token,
          user,
        })
      ).status,
      200,
    );

    const { connections } = await (
      await send(env, 'GET', '/v1/connections', { token, user })
    ).json();
    assert.deepEqual(
      connections.map((c) => [c.label, c.account_ref, c.status]),
      [['work', 'me@example.com', 'active']],
    );
    assert.ok(
      !JSON.stringify(connections).includes('acc-') &&
        !JSON.stringify(connections).includes('ref-1'),
    );
    assert.equal(
      (
        await send(
          env,
          'DELETE',
          `/v1/admin/workspaces/${id}/connections/${connections[0].id}`,
        )
      ).status,
      200,
    );
    assert.ok(
      seen.some((request) =>
        request.url.startsWith('https://oauth2.googleapis.com/revoke'),
      ),
    );
    assert.deepEqual(
      (
        await (
          await send(env, 'GET', '/v1/connections', { token, user })
        ).json()
      ).connections,
      [],
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('misconfigured worker fails closed and never logs a value', async () => {
  const cases = [
    settings({ GORI_ENCRYPTION_KEYS: undefined }),
    settings({ GORI_ENCRYPTION_KEYS: 'k1:not-a-real-key' }),
    settings({ GORI_ADMIN_KEY: 'short-admin-value' }),
    settings({ GORI_PUBLIC_URL: 'ftp://public.example/path' }),
    settings({ GORI_DEFAULT_MONTHLY_CALLS: 'lots-of-calls' }),
    settings({ GORI_RATE_LIMITS: 'lots-of-limits:9' }),
    settings({ GORI_API_KEY: 'short-operator' }),
  ];
  for (const env of cases) {
    const { result, logged } = await capture(() =>
      send(env, 'GET', '/v1/tools', { token: OPERATOR }),
    );
    assert.deepEqual(
      [result.status, await result.json()],
      [503, { error: 'service_not_configured' }],
    );
    assert.match(logged, /worker_setup_failed/);
    for (const value of [
      'not-a-real-key',
      'short-admin-value',
      'public.example',
      'lots-of-calls',
      'lots-of-limits',
      'short-operator',
      OPERATOR,
    ])
      assert.ok(!logged.includes(value), value);
  }
});

test('a failed setup is retried, and /ready reports storage', async () => {
  const env = settings();
  env.DB.broken = true;
  const down = await capture(() => send(env, 'GET', '/ready'));
  assert.deepEqual(
    [down.result.status, await down.result.json()],
    [503, { error: 'storage_unavailable' }],
  );
  env.DB.broken = false;
  const up = await send(env, 'GET', '/ready');
  assert.deepEqual([up.status, await up.json()], [200, { status: 'ready' }]);

  const bad = settings({ GORI_ENCRYPTION_KEYS: 'nope' });
  assert.equal(
    (await capture(() => send(bad, 'GET', '/v1/tools', { token: OPERATOR })))
      .result.status,
    503,
  );
  bad.GORI_ENCRYPTION_KEYS = `k1:${generateKey()}`;
  assert.equal(
    (await send(bad, 'GET', '/v1/tools', { token: OPERATOR })).status,
    200,
  );
});

test('without DB every request answers 503 service_not_configured and the log names DB', async () => {
  const env = { GORI_API_KEY: OPERATOR, GORI_ADMIN_KEY: ADMIN };
  const { result, logged } = await captureErrors(async () => [
    await send(env, 'GET', '/v1/tools', { token: OPERATOR }),
    await send(env, 'GET', '/v1/admin/me'),
    await send(env, 'GET', '/ready'),
  ]);
  for (const response of result)
    assert.deepEqual(
      [response.status, await response.json()],
      [503, { error: 'service_not_configured' }],
    );
  assert.match(logged, /The DB binding is required/);
});

test('the worker warns about provider key variables it ignores, naming them and never their values', async () => {
  const env = settings({
    NAVER_CLIENT_ID: 'legacy-secret-value',
    NAVER_CLIENT_SECRET: 'legacy-secret-value',
  });
  const { logged } = await captureErrors(async () => {
    await send(env, 'GET', '/v1/tools', { token: OPERATOR });
    await send(env, 'GET', '/v1/tools', { token: OPERATOR });
  });
  assert.match(
    logged,
    /env_credentials_ignored NAVER_CLIENT_ID NAVER_CLIENT_SECRET/,
  );
  assert.equal(
    logged.match(/env_credentials_ignored/g).length,
    1,
    'once per isolate',
  );
  assert.ok(!logged.includes('legacy-secret-value'));
});

async function captureErrors(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    return { result: await fn(), logged: lines.join('\n') };
  } finally {
    console.error = original;
  }
}

test('the worker imports no node: modules and no pg', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const packageFile = (name) =>
    resolve(root, 'packages', name.replace('@gorihq/', ''), 'package.json');
  const resolveSpecifier = (specifier, from) => {
    if (specifier.startsWith('.')) return resolve(dirname(from), specifier);
    const [scope, name, ...rest] = specifier.split('/');
    const pkg = `${scope}/${name}`;
    const file = packageFile(pkg);
    assert.ok(
      existsSync(file),
      `${specifier} imported from ${from} is not a workspace package`,
    );
    const target = JSON.parse(readFileSync(file, 'utf8')).exports[
      rest.length ? `./${rest.join('/')}` : '.'
    ];
    return resolve(dirname(file), target);
  };
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    // Not preceded by a quote or word character, so data such as `['from', 'to']` is not read as an import.
    for (const [, specifier] of source.matchAll(
      /(?<!['\w])(?:from|import)\s*\(?\s*'([^']+)'/g,
    )) {
      assert.ok(
        !specifier.startsWith('node:') && specifier !== 'pg',
        `${file} imports ${specifier}`,
      );
      visit(resolveSpecifier(specifier, file));
    }
  };
  visit(resolve(root, 'apps/worker/src/index.js'));
  assert.ok(seen.size > 10, 'walked the graph');
});

test('a D1 failure during a workspace-key request answers 500 internal_error, as on Node', async () => {
  const env = settings();
  assert.equal((await send(env, 'GET', '/ready')).status, 200);
  env.DB.broken = true;
  const { result: response, logged } = await capture(() =>
    send(env, 'GET', '/v1/tools', { token: `gori_${'a'.repeat(64)}` }),
  );
  assert.deepEqual(
    [response.status, await response.json()],
    [500, { error: 'internal_error' }],
  );
  assert.match(logged, /worker_request_failed error=Error/);
  assert.ok(
    !logged.includes('D1_ERROR'),
    'logs the error name only, never its message',
  );
});

test('each request opens its own primary-first D1 session', async () => {
  const env = settings();
  let sessions = 0;
  const withSession = env.DB.withSession;
  env.DB.withSession = function (mode) {
    assert.equal(mode, 'first-primary');
    sessions += 1;
    return withSession.call(this, mode);
  };
  await send(env, 'GET', '/ready');
  await send(env, 'GET', '/v1/tools', { token: OPERATOR });
  await send(env, 'GET', '/v1/admin/me');
  assert.equal(sessions, 3);
});

test('rate limits hold on the Worker with D1', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ documents: [] });
  try {
    const env = settings({ GORI_RATE_LIMITS: 'kakao_search:1' });
    const { id } = await (
      await send(env, 'POST', '/v1/admin/workspaces', {
        body: { name: 'Acme' },
      })
    ).json();
    const { token } = await (
      await send(env, 'POST', `/v1/admin/workspaces/${id}/keys`, {
        body: { name: 'agent' },
      })
    ).json();
    await send(env, 'POST', `/v1/admin/workspaces/${id}/credentials`, {
      body: {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'kk' },
      },
    });
    const call = () =>
      send(env, 'POST', '/v1/tools/kakao_search.search_places/execute', {
        token,
        body: { query: 'x' },
      });
    assert.equal((await call()).status, 200);
    const refused = await call();
    assert.equal(refused.status, 429);
    assert.match(refused.headers.get('retry-after'), /^[1-9]\d*$/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// The every-minute cron job. Retention is off unless GORI_RETENTION_DAYS is set, so a self-hosted Worker deletes nothing by default.
const DAY = 86400000;
async function scheduled(env, scheduledTime) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const { logged } = await capture(() =>
      worker.scheduled({ scheduledTime, cron: '* * * * *' }, env, {
        waitUntil() {},
      }),
    );
    return { logged: [...lines, logged].filter(Boolean).join('\n') };
  } finally {
    console.log = original;
  }
}
async function seeded(extra) {
  const env = settings(extra);
  assert.equal(
    (
      await send(env, 'POST', '/v1/admin/workspaces', {
        body: { name: 'Acme' },
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await worker.fetch(
        new Request(
          'https://gori.test/v1/tools/kakao_search.search_places/execute',
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${OPERATOR}`,
              'content-type': 'application/json',
            },
            body: '{}',
          },
        ),
        env,
      )
    ).status >= 400,
    true,
  ); // invalid input: still recorded as an execution
  const count = async () => ({
    executions: (
      await (
        await send(
          env,
          'GET',
          '/v1/admin/executions?workspace=operator&limit=100',
        )
      ).json()
    ).items.length,
    audit: (await (await send(env, 'GET', '/v1/admin/audit?limit=100')).json())
      .items.length,
  });
  return { env, count };
}

test('the scheduled job deletes nothing when GORI_RETENTION_DAYS is unset', async () => {
  const { env, count } = await seeded();
  const before = await count();
  assert.ok(before.executions >= 1 && before.audit >= 1);
  const { logged } = await scheduled(env, Date.now() + 1000 * DAY);
  assert.deepEqual(await count(), before);
  assert.equal(logged, '');
});

test('the scheduled job deletes executions and audit events older than GORI_RETENTION_DAYS, and logs only counts', async () => {
  const { env, count } = await seeded({ GORI_RETENTION_DAYS: '365' });
  const before = await count();
  const kept = await scheduled(env, Date.now() + 300 * DAY);
  assert.deepEqual(await count(), before);
  assert.match(kept.logged, /retention_pruned executions=0 audit_events=0/);
  const pruned = await scheduled(env, Date.now() + 400 * DAY);
  assert.equal(
    pruned.logged,
    `retention_pruned executions=${before.executions} audit_events=${before.audit}`,
  );
  assert.deepEqual(await count(), { executions: 0, audit: 0 });
});

test('a bad GORI_RETENTION_DAYS makes the job delete nothing and every request answer 503', async () => {
  const { env, count } = await seeded();
  const before = await count();
  const bad = { ...env, GORI_RETENTION_DAYS: '1.5' };
  const { logged } = await scheduled(bad, Date.now() + 1000 * DAY);
  assert.match(logged, /GORI_RETENTION_DAYS/);
  assert.ok(!logged.includes('1.5'));
  assert.deepEqual(await count(), before);
  assert.equal(
    (await capture(() => send(bad, 'GET', '/v1/admin/audit'))).result.status,
    503,
  );
});

test('the scheduled job does nothing without a DB binding', async () => {
  const { logged } = await scheduled(
    { GORI_RETENTION_DAYS: '365' },
    Date.now(),
  );
  assert.equal(logged, '');
});

test('the scheduled job delivers due webhooks on D1 with signed requests', async () => {
  const env = settings();
  const { id } = await (
    await send(env, 'POST', '/v1/admin/workspaces', { body: { name: 'Acme' } })
  ).json();
  const realFetch = globalThis.fetch;
  const requests = [];
  let status = 500;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response(null, { status });
  };
  try {
    const created = await (
      await send(env, 'PUT', `/v1/admin/workspaces/${id}/webhook`, {
        body: {
          url: 'https://hooks.example.com/in',
          events: ['approval.denied'],
        },
      })
    ).json();
    assert.match(created.secret, /^whsec_/);
    const tested = await (
      await send(env, 'POST', `/v1/admin/workspaces/${id}/webhook/test`)
    ).json();
    assert.deepEqual(
      [tested.status, tested.last_error],
      ['pending', 'http_500'],
    );
    status = 204;
    const { logged } = await scheduled(env, Date.now() + 2 * 60000);
    assert.equal(logged, '');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].init.headers['webhook-id'], tested.delivery_id);
    assert.match(
      requests[1].init.headers['webhook-signature'],
      /^v1,[A-Za-z0-9+/]+=*$/,
    );
    const [delivery] = await (
      await send(env, 'GET', `/v1/admin/workspaces/${id}/webhook/deliveries`)
    ).json();
    assert.deepEqual(
      [delivery.status, delivery.attempts, delivery.last_status],
      ['delivered', 2, 204],
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});
