import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import {
  MAX_ATTEMPTS,
  WEBHOOK_EVENTS,
  attemptDelivery,
  drainWebhooks,
  emitApprovalEvent,
  emitConnectionEvent,
  emitWebhook,
  generateWebhookSecret,
  parseWebhookInput,
  signWebhook,
} from '../src/webhooks.js';
import { dailyDue, runBackgroundTasks } from '../src/background.js';
import { expireIfDue } from '../src/approvals.js';
import { createHandler } from '../src/handler.js';

const URL_ = 'https://hooks.example.com/gori';
const tokens = {
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: '2030-01-01T00:00:00.000Z',
};

async function setup(t, { keyRing = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-core-wh-'));
  const store = openSqliteStore(
    join(dir, 'gori.sqlite'),
    keyRing ? { keyRing: await parseKeyRing(`k1:${generateKey()}`) } : {},
  );
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ws = await store.createWorkspace('Acme');
  return { store, ws };
}
// A fake receiver: records each request and answers with `answer(request)` (a status, a Response, or a thrown error).
function receiver(answer = () => 204) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init });
    const result = await answer(init);
    if (result instanceof Response) return result;
    return new Response(null, { status: result });
  };
  return { calls, fetcher };
}
async function subscribe(
  store,
  ws,
  events = WEBHOOK_EVENTS,
  secret = generateWebhookSecret(),
) {
  await store.putWebhookSubscription(ws.id, {
    url: URL_,
    events: [...events],
    secret,
  });
  return secret;
}

test('signing matches the Standard Webhooks reference vector', async () => {
  assert.equal(
    await signWebhook(
      'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    ),
    'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  );
});

test('a generated secret is whsec_ and 32 random bytes in base64', () => {
  const secret = generateWebhookSecret();
  assert.match(secret, /^whsec_[A-Za-z0-9+/]{43}=$/);
  assert.equal(atob(secret.slice(6)).length, 32);
  assert.notEqual(secret, generateWebhookSecret());
});

test('webhook input: a public https URL and known events', () => {
  assert.deepEqual(
    parseWebhookInput({
      url: ' https://hooks.example.com/x?y=1#frag ',
      events: ['approval.denied', 'approval.denied'],
    }),
    {
      url: 'https://hooks.example.com/x?y=1',
      events: ['approval.denied'],
      enabled: true,
    },
  );
  assert.equal(
    parseWebhookInput({
      url: 'https://8.8.8.8/',
      events: ['connection.expired'],
      enabled: false,
    }).enabled,
    false,
  );
  assert.equal(
    parseWebhookInput(
      { url: URL_, events: ['connection.expired'] },
      { enabled: false },
    ).enabled,
    false,
  );
  assert.equal(
    parseWebhookInput({
      url: 'https://[2001:db8::1]/',
      events: ['connection.expired'],
    }).url,
    'https://[2001:db8::1]/',
  );
  const bad = [
    null,
    [],
    { url: URL_ },
    { url: URL_, events: [] },
    { url: URL_, events: ['webhook.test'] },
    { url: URL_, events: ['nope'] },
    { url: URL_, events: 'approval.denied' },
    { url: URL_, events: ['approval.denied'], enabled: 'yes' },
    { url: URL_, events: ['approval.denied'], extra: 1 },
    { url: 'http://hooks.example.com/', events: ['approval.denied'] },
    { url: 'not a url', events: ['approval.denied'] },
    {
      url: `https://hooks.example.com/${'a'.repeat(2048)}`,
      events: ['approval.denied'],
    },
    { url: 'https://user:pw@hooks.example.com/', events: ['approval.denied'] },
    ...[
      'localhost',
      'app.localhost',
      'intranet',
      'printer.local',
      'db.internal',
      'db.internal.',
      'nas.home.arpa',
      'box.localdomain',
      '127.0.0.1',
      '127.1',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '0x7f000001',
      '[::1]',
      '[::]',
      '[fc00::1]',
      '[fd12::1]',
      '[fe80::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:10.0.0.1]',
    ].map((host) => ({
      url: `https://${host}/hook`,
      events: ['approval.denied'],
    })),
  ];
  for (const input of bad)
    assert.throws(
      () => parseWebhookInput(input),
      RangeError,
      JSON.stringify(input),
    );
  assert.doesNotThrow(() =>
    parseWebhookInput({
      url: 'https://172.32.0.1/',
      events: ['approval.denied'],
    }),
  );
});

test('webhook input: trailing-dot localhost and every non-public IP literal are refused, public ones pass', () => {
  const refused = [
    'localhost.',
    'LOCALHOST.',
    'foo.localhost.',
    'localhost..',
    '127.0.0.1.',
    '100.64.0.1',
    '100.127.255.255',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '[ff02::1]',
    '[ff00::]',
    '[64:ff9b::7f00:1]',
    '[64:ff9b::a00:1]',
    '[::7f00:1]',
    '[::127.0.0.1]',
    '[::ffff:0:7f00:1]',
    '[::ffff:0:192.168.0.1]',
  ];
  for (const host of refused)
    assert.throws(
      () =>
        parseWebhookInput({
          url: `https://${host}/hook`,
          events: ['approval.denied'],
        }),
      RangeError,
      host,
    );
  const allowed = [
    'hooks.example.com.',
    '100.63.255.255',
    '100.128.0.1',
    '223.255.255.255',
    '[64:ff9b::808:808]',
    '[2001:db8::1]',
    '[fe00::1]',
  ];
  for (const host of allowed)
    assert.doesNotThrow(
      () =>
        parseWebhookInput({
          url: `https://${host}/hook`,
          events: ['approval.denied'],
        }),
      host,
    );
});

test('emitting swallows a failed enqueue and logs the error name only', async () => {
  const logs = [];
  const store = {
    enqueueWebhookEvent: async () => {
      throw new Error('secret detail https://x');
    },
    getConnectionSummary: async () => {
      throw new TypeError('boom');
    },
    getApproval: async () => {
      throw new RangeError('x');
    },
  };
  assert.equal(
    await emitWebhook(store, 'w1', 'approval.denied', {}, (line) =>
      logs.push(line),
    ),
    null,
  );
  await emitConnectionEvent(store, 'w1', 'c1', 'connection.expired', (line) =>
    logs.push(line),
  );
  await emitApprovalEvent(store, 'w1', 'a1', (line) => logs.push(line));
  assert.deepEqual(logs, [
    'webhook_enqueue_failed type=approval.denied error=Error',
    'webhook_enqueue_failed type=connection.expired error=TypeError',
    'webhook_enqueue_failed type=approval error=RangeError',
  ]);
});

test('connection and approval events carry ids and statuses only', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws);
  const conn = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'secret-account@example.com',
    scopes: [],
    tokens,
  });
  await store.markConnection(ws.id, conn.id, 'needs_reauth', 'token_rejected');
  await emitConnectionEvent(store, ws.id, conn.id, 'connection.expired');
  await emitConnectionEvent(store, ws.id, 'missing', 'connection.expired');
  const approval = await store.createApproval({
    workspaceId: ws.id,
    userId: 'u1',
    apiKeyId: 'k1',
    toolId: 'gmail.send',
    connectionId: conn.id,
    input: { body: 'secret-body' },
    idempotencyKey: 'i',
    fingerprint: 'f',
    ttlMs: 60000,
  });
  await store.settleApproval(ws.id, approval.id, { to: 'approved' });
  await store.settleApproval(ws.id, approval.id, {
    from: 'approved',
    to: 'approved',
    executionId: 'exe_1',
    httpStatus: 502,
    errorCode: 'provider_error',
  });
  await emitApprovalEvent(store, ws.id, approval.id);
  const rows = await store.claimWebhookDeliveries({
    nowIso: new Date(Date.now() + 1000).toISOString(),
    untilIso: new Date(Date.now() + 60000).toISOString(),
  });
  const payloads = rows
    .map((row) => JSON.parse(row.payload))
    .sort((a, b) => a.type.localeCompare(b.type));
  assert.equal(payloads.length, 2);
  const [approved, expired] = payloads;
  assert.deepEqual(
    { ...approved, timestamp: undefined },
    {
      type: 'approval.approved',
      timestamp: undefined,
      data: {
        workspace_id: ws.id,
        approval_id: approval.id,
        tool_id: 'gmail.send',
        user_id: 'u1',
        status: 'approved',
        execution_id: 'exe_1',
        http_status: 502,
        error: 'provider_error',
      },
    },
  );
  assert.deepEqual(
    { ...expired, timestamp: undefined },
    {
      type: 'connection.expired',
      timestamp: undefined,
      data: {
        workspace_id: ws.id,
        connection_id: conn.id,
        provider: 'google',
        integration: 'gmail',
        user_id: '',
        label: 'work',
        status: 'needs_reauth',
      },
    },
  );
  assert.ok(!Number.isNaN(Date.parse(expired.timestamp)));
  const text = rows.map((row) => row.payload).join('');
  for (const secret of ['secret-account', 'secret-body', 'accessToken'])
    assert.equal(text.includes(secret), false);
});

test('a 2xx delivers with Standard Webhooks headers, and the body is never read', async (t) => {
  const { store, ws } = await setup(t);
  const secret = await subscribe(store, ws);
  const id = await emitWebhook(store, ws.id, 'approval.denied', {
    approval_id: 'apr_1',
  });
  let cancelled = false;
  const { calls, fetcher } = receiver(
    () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      ),
  );
  // The event is enqueued at the real time, so the drain clock follows it (a fixed date stopped working once it passed).
  const now = Date.now();
  const result = await drainWebhooks({ store, fetcher, now: now + 1000 });
  assert.deepEqual(result, { sent: 1, delivered: 1 });
  const [{ url, init }] = calls;
  assert.equal(url, URL_);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers['user-agent'], 'Gori-Webhooks');
  assert.equal(init.headers['webhook-id'], id);
  assert.equal(
    init.headers['webhook-timestamp'],
    String(Math.floor((now + 1000) / 1000)),
  );
  assert.equal(
    init.headers['webhook-signature'],
    await signWebhook(secret, id, init.headers['webhook-timestamp'], init.body),
  );
  assert.equal(JSON.parse(init.body).data.approval_id, 'apr_1');
  assert.equal(cancelled, true);
  const delivery = await store.getWebhookDelivery(ws.id, id);
  assert.deepEqual(
    [
      delivery.status,
      delivery.attempts,
      delivery.last_status,
      delivery.last_error,
    ],
    ['delivered', 1, 200, null],
  );
  assert.deepEqual(await drainWebhooks({ store, fetcher, now: now + 2000 }), {
    sent: 0,
    delivered: 0,
  });
});

test('failed attempts retry on the documented schedule and fail after the 8th', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws);
  const id = await emitWebhook(store, ws.id, 'approval.denied', {});
  const { fetcher } = receiver(() => 500);
  let now = Date.now() + 1000;
  const waits = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const [row] = await store.claimWebhookDeliveries({
      nowIso: new Date(now).toISOString(),
      untilIso: new Date(now + 60000).toISOString(),
    });
    assert.equal(row.id, id);
    const outcome = await attemptDelivery({ store, row, fetcher, now });
    assert.equal(outcome.lastError, 'http_500');
    if (outcome.nextAttemptAt) {
      waits.push((Date.parse(outcome.nextAttemptAt) - now) / 60000);
      // Not due a moment before the wait ends.
      assert.deepEqual(
        await store.claimWebhookDeliveries({
          nowIso: new Date(Date.parse(outcome.nextAttemptAt) - 1).toISOString(),
          untilIso: new Date(now + 60000).toISOString(),
        }),
        [],
      );
      now = Date.parse(outcome.nextAttemptAt);
    } else assert.equal(outcome.status, 'failed');
  }
  assert.deepEqual(waits, [1, 5, 30, 120, 360, 720, 1440]);
  const delivery = await store.getWebhookDelivery(ws.id, id);
  assert.deepEqual(
    [delivery.status, delivery.attempts, delivery.last_status],
    ['failed', 8, 500],
  );
});

test('timeouts, network errors, redirects and a disabled subscription are failed attempts with a code only', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws);
  const cases = [
    [
      () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
      'timeout',
      null,
    ],
    [
      () => {
        throw new TypeError(
          'fetch failed: getaddrinfo https://hooks.example.com',
        );
      },
      'network_error',
      null,
    ],
    [
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://elsewhere.example/' },
        }),
      'http_302',
      302,
    ],
  ];
  for (const [answer, code, status] of cases) {
    const id = await emitWebhook(store, ws.id, 'approval.denied', {});
    const [row] = await store.claimWebhookDeliveries({
      nowIso: new Date(Date.now() + 1000).toISOString(),
      untilIso: new Date(Date.now() + 60000).toISOString(),
      deliveryId: id,
    });
    const outcome = await attemptDelivery({
      store,
      row,
      fetcher: receiver(answer).fetcher,
    });
    assert.deepEqual(
      [outcome.status, outcome.lastError, outcome.lastStatus],
      ['pending', code, status],
    );
  }
  const id = await emitWebhook(store, ws.id, 'approval.denied', {});
  await store.putWebhookSubscription(ws.id, {
    url: URL_,
    events: ['approval.denied'],
    enabled: false,
  });
  const { calls, fetcher } = receiver();
  assert.deepEqual(
    await drainWebhooks({ store, fetcher, now: Date.now() + 1000 }),
    { sent: 1, delivered: 0 },
  );
  assert.equal(calls.length, 0);
  const delivery = await store.getWebhookDelivery(ws.id, id);
  assert.deepEqual(
    [delivery.status, delivery.last_error],
    ['failed', 'subscription_disabled'],
  );
  // A local name saved before such names were refused: failed without a request.
  await store.putWebhookSubscription(ws.id, {
    url: 'https://db.internal/hook',
    events: ['approval.denied'],
    enabled: true,
  });
  const local = await emitWebhook(store, ws.id, 'approval.denied', {});
  await drainWebhooks({ store, fetcher, now: Date.now() + 1000 });
  assert.equal(calls.length, 0);
  const refused = await store.getWebhookDelivery(ws.id, local);
  assert.deepEqual(
    [refused.status, refused.last_error],
    ['failed', 'url_not_allowed'],
  );
});

test('a store failure on one delivery is logged by name and the others are still sent', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws);
  await emitWebhook(store, ws.id, 'approval.denied', {});
  await emitWebhook(store, ws.id, 'approval.denied', {});
  let first = true;
  const flaky = {
    ...store,
    claimWebhookDeliveries: store.claimWebhookDeliveries,
    recordWebhookAttempt: async (...args) => {
      if (first) {
        first = false;
        throw new Error('db down');
      }
      return store.recordWebhookAttempt(...args);
    },
  };
  const logs = [];
  const result = await drainWebhooks({
    store: flaky,
    fetcher: receiver().fetcher,
    now: Date.now() + 1000,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { sent: 2, delivered: 1 });
  assert.deepEqual(logs, ['webhook_delivery_failed error=Error']);
});

test('a delivery that throws before its outcome (decrypt failure, malformed secret) is a failed attempt that follows the schedule to failed', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws);
  const id = await emitWebhook(store, ws.id, 'approval.denied', {});
  const broken = Object.assign(Object.create(store), {
    getWebhookSecret: async () => {
      throw new Error(
        'Unsupported state or unable to authenticate data whsec_x',
      );
    },
  });
  const malformed = Object.assign(Object.create(store), {
    getWebhookSecret: async (workspaceId) => ({
      ...(await store.getWebhookSecret(workspaceId)),
      secret: 'whsec_not base64!',
    }),
  });
  const { calls, fetcher } = receiver();
  const logs = [];
  let now = Date.now() + 1000;
  const waits = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    assert.deepEqual(
      await drainWebhooks({
        store: attempt % 2 ? broken : malformed,
        fetcher,
        now,
        log: (line) => logs.push(line),
      }),
      { sent: 1, delivered: 0 },
    );
    const delivery = await store.getWebhookDelivery(ws.id, id);
    assert.deepEqual(
      [delivery.attempts, delivery.last_error, delivery.last_status],
      [attempt, 'internal_error', null],
    );
    if (delivery.status === 'pending') {
      waits.push((Date.parse(delivery.next_attempt_at) - now) / 60000);
      now = Date.parse(delivery.next_attempt_at);
    } else assert.equal(delivery.status, 'failed');
  }
  assert.deepEqual(waits, [1, 5, 30, 120, 360, 720, 1440]);
  assert.equal(calls.length, 0);
  assert.equal(logs.length, MAX_ATTEMPTS);
  assert.ok(
    logs.every((line) =>
      /^webhook_delivery_failed error=(Error|InvalidCharacterError)$/.test(
        line,
      ),
    ),
    logs.join('\n'),
  );
});

test('the daily tasks are due at the latest 03:17 UTC', () => {
  assert.equal(
    dailyDue(Date.parse('2026-12-09T03:16:59Z')),
    '2026-12-08T03:17:00.000Z',
  );
  assert.equal(
    dailyDue(Date.parse('2026-12-09T03:17:00Z')),
    '2026-12-09T03:17:00.000Z',
  );
  assert.equal(
    dailyDue(Date.parse('2026-12-09T23:59:00Z')),
    '2026-12-09T03:17:00.000Z',
  );
});

test('the background job drains webhooks, expires approvals with their event, and runs the daily tasks once a day', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws);
  const conn = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'a@example.com',
    scopes: [],
    tokens,
  });
  const approval = await store.createApproval({
    workspaceId: ws.id,
    userId: 'u1',
    apiKeyId: 'k1',
    toolId: 'gmail.send',
    connectionId: conn.id,
    input: {},
    idempotencyKey: 'i',
    fingerprint: 'f',
    ttlMs: 60000,
  });
  await store.createPendingConnection({
    workspaceId: ws.id,
    userId: '',
    provider: 'google',
    integration: 'gmail',
    expiresAt: new Date().toISOString(),
  });
  await store.recordExecution({
    principal: 'workspace',
    workspaceId: ws.id,
    toolId: 't.t',
    outcome: 'success',
    httpStatus: 200,
    providerAttempts: 1,
    durationMs: 1,
    startedAt: new Date().toISOString(),
  });
  const { calls, fetcher } = receiver();
  const logs = [];
  const now = Date.now() + 2 * 86400000;
  const report = await runBackgroundTasks({
    store,
    fetch: fetcher,
    now,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(report.approvals, { expired: 1 });
  assert.equal((await store.getApproval(ws.id, approval.id)).status, 'expired');
  assert.equal(
    (await store.listAuditEvents({ workspaceId: ws.id })).filter(
      (event) =>
        event.action === 'approval.expired' && event.actor === 'system',
    ).length,
    1,
  );
  // The expiry event was enqueued after the drain: the next run sends it.
  assert.equal(calls.length, 0);
  assert.deepEqual(report.daily, { connections: 1, deliveries: 0 });
  assert.equal(logs.length, 0);
  const next = await runBackgroundTasks({
    store,
    fetch: fetcher,
    now: now + 60000,
    log: (line) => logs.push(line),
  });
  assert.equal(next.daily, null);
  assert.deepEqual(next.webhooks, { sent: 1, delivered: 1 });
  assert.equal(JSON.parse(calls[0].init.body).type, 'approval.expired');
  // Executions are kept without GORI_RETENTION_DAYS.
  assert.equal((await store.listExecutions({ workspaceId: ws.id })).length, 1);
  const later = await runBackgroundTasks({
    store,
    env: { GORI_RETENTION_DAYS: '1' },
    fetch: fetcher,
    now: now + 86400000,
    log: (line) => logs.push(line),
  });
  assert.equal(later.daily.executions, 1);
  assert.deepEqual(logs, [
    `retention_pruned executions=1 audit_events=${later.daily.auditEvents}`,
  ]);
});

test('one failing background task never stops the others', async (t) => {
  const { store } = await setup(t);
  const logs = [];
  const broken = {
    ...store,
    claimWebhookDeliveries: async () => {
      throw new Error('db');
    },
    listExpiredApprovals: store.listExpiredApprovals,
    claimDailyRun: store.claimDailyRun,
    pruneAllStaleConnections: store.pruneAllStaleConnections,
    pruneWebhookDeliveries: store.pruneWebhookDeliveries,
  };
  const report = await runBackgroundTasks({
    store: broken,
    fetch: receiver().fetcher,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(logs, ['background_task_failed task=webhooks error=Error']);
  assert.deepEqual(report.approvals, { expired: 0 });
  assert.ok(report.daily);
});

test('a failing daily task never stops the other daily tasks, and the day stays claimed once', async (t) => {
  const { store } = await setup(t);
  const logs = [];
  const fail = async () => {
    throw new Error('db detail');
  };
  const broken = Object.assign(Object.create(store), {
    pruneAllStaleConnections: fail,
    pruneExecutions: fail,
  });
  const now = Date.now() + 3 * 86400000;
  const report = await runBackgroundTasks({
    store: broken,
    env: { GORI_RETENTION_DAYS: '1' },
    fetch: receiver().fetcher,
    now,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(Object.keys(report.daily).sort(), [
    'auditEvents',
    'deliveries',
  ]);
  assert.deepEqual(logs, [
    'background_task_failed task=daily.connections error=Error',
    'background_task_failed task=daily.executions error=Error',
    `retention_pruned executions=failed audit_events=${report.daily.auditEvents}`,
  ]);
  assert.equal(
    (
      await runBackgroundTasks({
        store,
        fetch: receiver().fetcher,
        now: now + 60000,
        log: () => {},
      })
    ).daily,
    null,
  );
});

test('lazy expiry emits approval.expired once', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws, ['approval.expired']);
  const conn = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'a@example.com',
    scopes: [],
    tokens,
  });
  const made = await store.createApproval({
    workspaceId: ws.id,
    userId: 'u1',
    apiKeyId: 'k1',
    toolId: 'gmail.send',
    connectionId: conn.id,
    input: {},
    idempotencyKey: 'i',
    fingerprint: 'f',
    ttlMs: 1,
  });
  const row = await store.getApproval(ws.id, made.id);
  const later = Date.now() + 1000;
  assert.deepEqual(
    await Promise.all([
      expireIfDue(store, row, { now: later }),
      expireIfDue(store, row, { now: later }),
    ]),
    ['expired', 'expired'],
  );
  const deliveries = await store.listWebhookDeliveries(ws.id);
  assert.deepEqual(
    deliveries.map((delivery) => delivery.event_type),
    ['approval.expired'],
  );
});

// The admin and member routes.
const ORIGIN = 'https://gori.test';
async function http(
  t,
  {
    keyRing = true,
    fetcher = receiver().fetcher,
    wrap = (store) => store,
  } = {},
) {
  const setUp = await setup(t, { keyRing });
  const { ws } = setUp;
  const store = wrap(setUp.store);
  const env = {
    GORI_ADMIN_KEY: 'a'.repeat(32),
    GORI_PUBLIC_URL: ORIGIN,
    GORI_EMAIL_PROVIDER: 'mailpit',
    GORI_EMAIL_FROM: 'g@gori.test',
  };
  const handle = createHandler(env, {
    store,
    fetcher,
    log: () => {},
    createAudit: (actor) => createAdmin(store, { actor }),
  });
  const admin = async (method, path, body) => {
    const response = await handle(
      new Request(`${ORIGIN}/v1/admin/workspaces/${ws.id}/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${env.GORI_ADMIN_KEY}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  };
  return { store, ws, admin, handle };
}

test('admin webhook routes: create shows the secret once, update and get never do, rotate, test, deliveries and delete', async (t) => {
  const answers = [204, 500];
  const { calls, fetcher } = receiver(() => answers.shift());
  const { store, ws, admin } = await http(t, { fetcher });
  assert.deepEqual(await admin('GET', 'webhook'), {
    status: 404,
    body: {
      error: 'webhook_not_found',
      message: 'This workspace has no webhook',
    },
  });
  const created = await admin('PUT', 'webhook', {
    url: URL_,
    events: ['approval.denied'],
  });
  assert.equal(created.status, 200);
  assert.match(created.body.secret, /^whsec_/);
  assert.deepEqual(
    [created.body.url, created.body.events, created.body.enabled],
    [URL_, ['approval.denied'], true],
  );
  const updated = await admin('PUT', 'webhook', {
    url: URL_,
    events: ['approval.denied', 'connection.expired'],
    enabled: false,
  });
  assert.equal('secret' in updated.body, false);
  assert.equal(updated.body.enabled, false);
  const read = await admin('GET', 'webhook');
  assert.deepEqual(Object.keys(read.body).sort(), [
    'created_at',
    'enabled',
    'events',
    'updated_at',
    'url',
  ]);
  const rotated = await admin('POST', 'webhook/rotate-secret');
  assert.match(rotated.body.secret, /^whsec_/);
  assert.notEqual(rotated.body.secret, created.body.secret);
  assert.equal(
    (await store.getWebhookSecret(ws.id)).secret,
    rotated.body.secret,
  );
  // Disabled: the test delivery fails without a request.
  const disabled = await admin('POST', 'webhook/test');
  assert.deepEqual(
    { ...disabled.body, delivery_id: undefined },
    {
      delivery_id: undefined,
      status: 'failed',
      last_status: null,
      last_error: 'subscription_disabled',
    },
  );
  await admin('PUT', 'webhook', {
    url: URL_,
    events: ['approval.denied'],
    enabled: true,
  });
  const sent = await admin('POST', 'webhook/test');
  assert.deepEqual(
    { ...sent.body, delivery_id: undefined },
    {
      delivery_id: undefined,
      status: 'delivered',
      last_status: 204,
      last_error: null,
    },
  );
  assert.equal(JSON.parse(calls[0].init.body).type, 'webhook.test');
  assert.deepEqual(JSON.parse(calls[0].init.body).data, {
    workspace_id: ws.id,
  });
  const retrying = await admin('POST', 'webhook/test');
  assert.deepEqual(
    [retrying.body.status, retrying.body.last_status, retrying.body.last_error],
    ['pending', 500, 'http_500'],
  );
  const list = await admin('GET', 'webhook/deliveries?limit=2');
  assert.equal(list.body.length, 2);
  assert.ok(
    list.body.every(
      (row) => row.event_type === 'webhook.test' && !('payload' in row),
    ),
  );
  assert.equal((await admin('GET', 'webhook/deliveries?limit=0')).status, 400);
  assert.deepEqual(await admin('DELETE', 'webhook'), {
    status: 204,
    body: null,
  });
  assert.equal((await admin('DELETE', 'webhook')).status, 404);
  assert.equal((await admin('POST', 'webhook/rotate-secret')).status, 404);
  assert.equal((await admin('POST', 'webhook/test')).status, 404);
  const actions = (await store.listAuditEvents({ workspaceId: ws.id }))
    .map((event) => event.action)
    .filter((action) => action.startsWith('webhook.'));
  assert.deepEqual(actions.toSorted(), [
    'webhook.delete',
    'webhook.rotate',
    'webhook.set',
    'webhook.set',
    'webhook.set',
  ]);
  const audits = JSON.stringify(
    await store.listAuditEvents({ workspaceId: ws.id }),
  );
  assert.equal(audits.includes('whsec_'), false);
  assert.equal(audits.includes('/gori'), false);
});

test('the test action sends at once even when the enqueue stamps a later time than the route started at', async (t) => {
  const { calls, fetcher } = receiver();
  // The store's clock moves on before it stamps the row, as a millisecond tick between the two clock reads would.
  const wrap = (store) =>
    Object.assign(Object.create(store), {
      enqueueWebhookEvent: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return store.enqueueWebhookEvent(input);
      },
    });
  const { admin } = await http(t, { fetcher, wrap });
  await admin('PUT', 'webhook', { url: URL_, events: ['approval.denied'] });
  const sent = await admin('POST', 'webhook/test');
  assert.deepEqual(
    [sent.body.status, sent.body.last_status, calls.length],
    ['delivered', 204, 1],
  );
});

test('admin webhook routes refuse invalid input, a missing workspace, and storage without a key ring', async (t) => {
  const { admin, handle } = await http(t);
  for (const body of [
    { url: 'http://x.example/', events: ['approval.denied'] },
    { url: 'https://10.0.0.1/', events: ['approval.denied'] },
    { url: URL_, events: ['webhook.test'] },
    { url: URL_, events: [] },
  ]) {
    const response = await admin('PUT', 'webhook', body);
    assert.equal(response.status, 400);
    assert.equal(response.body.error, 'invalid_input');
    assert.equal(JSON.stringify(response.body).includes('10.0.0.1'), false);
  }
  const missing = await handle(
    new Request(`${ORIGIN}/v1/admin/workspaces/nope/webhook`, {
      headers: { authorization: `Bearer ${'a'.repeat(32)}` },
    }),
  );
  assert.equal(missing.status, 404);
  const bare = await http(t, { keyRing: false });
  const refused = await bare.admin('PUT', 'webhook', {
    url: URL_,
    events: ['approval.denied'],
  });
  assert.deepEqual(
    [refused.status, refused.body.error],
    [409, 'credentials_not_configured'],
  );
});

test('member webhook routes work for the member’s workspace only', async (t) => {
  const { store, ws, handle } = await http(t);
  const other = await store.createWorkspace('Other');
  const { user } = await store.addMember(ws.id, 'm@x.test', {
    addedBy: 'test',
  });
  const { token } = await store.signIn('m@x.test');
  const cookie = `__Host-gori_session=${token}`;
  const call = async (method, workspaceId, path, body) => {
    const headers = {
      cookie,
      ...(method === 'GET'
        ? {}
        : { origin: ORIGIN, 'content-type': 'application/json' }),
    };
    const response = await handle(
      new Request(`${ORIGIN}/v1/dashboard/workspaces/${workspaceId}/${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  };
  assert.ok(user.id);
  const created = await call('PUT', ws.id, 'webhook', {
    url: URL_,
    events: ['connection.activated'],
  });
  assert.equal(created.status, 200);
  assert.match(created.body.secret, /^whsec_/);
  assert.equal((await call('GET', ws.id, 'webhook')).body.url, URL_);
  assert.equal(
    (await call('POST', ws.id, 'webhook/rotate-secret')).status,
    200,
  );
  assert.equal((await call('GET', ws.id, 'webhook/deliveries')).status, 200);
  const foreign = await call('PUT', other.id, 'webhook', {
    url: URL_,
    events: ['connection.activated'],
  });
  assert.deepEqual(
    [foreign.status, foreign.body.error],
    [404, 'workspace_not_found'],
  );
  assert.equal((await call('DELETE', ws.id, 'webhook')).status, 204);
  const [event] = (await store.listAuditEvents({ workspaceId: ws.id })).filter(
    (row) => row.action === 'webhook.delete',
  );
  assert.equal(event.actor, `user:${user.id}`);
});

test('changing or removing a workspace OAuth app enqueues connection.expired for each connection it ended', async (t) => {
  const { store, ws, admin } = await http(t);
  await subscribe(store, ws, ['connection.expired']);
  assert.equal(
    (
      await admin('PUT', 'oauth-apps/google', {
        client_id: 'one',
        client_secret: 's',
      })
    ).status,
    200,
  );
  const conn = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'a@example.com',
    scopes: [],
    tokens,
    oauthApp: 'workspace',
    oauthClientId: 'one',
  });
  assert.equal(
    (await admin('PUT', 'oauth-apps/google', { client_id: 'two' })).body
      .reconnect,
    1,
  );
  const rows = await store.claimWebhookDeliveries({
    nowIso: new Date(Date.now() + 1000).toISOString(),
    untilIso: new Date(Date.now() + 60000).toISOString(),
  });
  assert.deepEqual(
    rows.map((row) => JSON.parse(row.payload).data),
    [
      {
        workspace_id: ws.id,
        connection_id: conn.id,
        provider: 'google',
        integration: 'gmail',
        user_id: '',
        label: 'work',
        status: 'needs_reauth',
        status_reason: 'oauth_app_changed',
      },
    ],
  );
  assert.equal((await admin('DELETE', 'oauth-apps/google')).body.reconnect, 0);
});

test('the background job drains webhook batches until a short one, and only one batch without a budget', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws, ['approval.denied']);
  for (let i = 0; i < 45; i += 1)
    await emitWebhook(store, ws.id, 'approval.denied', {});
  const now = Date.now() + 1000;
  const once = receiver();
  const first = await runBackgroundTasks({
    store,
    fetch: once.fetcher,
    now,
    log: () => {},
  });
  assert.deepEqual(first.webhooks, { sent: 20, delivered: 20 });
  const all = receiver();
  const report = await runBackgroundTasks({
    store,
    fetch: all.fetcher,
    now,
    log: () => {},
    webhookBudgetMs: 60000,
  });
  // 25 left: a full batch of 20, then a short one of 5, then it stops.
  assert.deepEqual(report.webhooks, { sent: 25, delivered: 25 });
  assert.equal(all.calls.length, 25);
});

test('the webhook drain stops when its time budget is spent, even after a full batch', async (t) => {
  const { store, ws } = await setup(t);
  await subscribe(store, ws, ['approval.denied']);
  for (let i = 0; i < 45; i += 1)
    await emitWebhook(store, ws.id, 'approval.denied', {});
  const slow = receiver(async () => {
    await new Promise((done) => setTimeout(done, 20));
    return 204;
  });
  const report = await runBackgroundTasks({
    store,
    fetch: slow.fetcher,
    now: Date.now() + 1000,
    log: () => {},
    webhookBudgetMs: 5,
  });
  assert.deepEqual(report.webhooks, { sent: 20, delivered: 20 });
  assert.equal(slow.calls.length, 20);
});
