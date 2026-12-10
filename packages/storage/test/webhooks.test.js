import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { createPostgresStore } from '../src/postgres.js';
import { generateKey, parseKeyRing } from '../src/crypto.js';
import { d1Binding } from './d1-double.js';

function d1Fixture(keyRing) {
  const binding = d1Binding();
  return {
    store: createD1Store(binding, { keyRing }),
    raw: (sql, ...values) => binding.db.prepare(sql).all(...values),
    cleanup: () => binding.db.close(),
  };
}
function sqliteFixture(keyRing) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-wh-'));
  const path = join(dir, 'gori.sqlite');
  const store = openSqliteStore(path, { keyRing });
  return {
    store,
    raw: (sql, ...values) => {
      const db = new DatabaseSync(path);
      try {
        db.exec('PRAGMA foreign_keys = ON');
        return db.prepare(sql).all(...values);
      } finally {
        db.close();
      }
    },
    cleanup: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const URL_ = 'https://hooks.example.com/gori';
const tokens = {
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: '2030-01-01T00:00:00.000Z',
};
const iso = (ms) => new Date(ms).toISOString();

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  const fresh = async ({ keyRing = true } = {}) => {
    const fx = open(
      keyRing ? await parseKeyRing(`k1:${generateKey()}`) : undefined,
    );
    const w = await fx.store.createWorkspace('Acme');
    return { ...fx, w };
  };

  test(`${name}: a subscription is created with a sealed secret, updated without touching it, and deleted`, async () => {
    const { store, w, raw, cleanup } = await fresh();
    try {
      assert.equal(await store.getWebhookSubscription(w.id), null);
      const made = await store.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['connection.activated', 'approval.denied'],
        secret: SECRET,
      });
      assert.equal(made.created, true);
      assert.equal(made.previous, null);
      assert.deepEqual(
        { ...made.subscription, created_at: undefined, updated_at: undefined },
        {
          url: URL_,
          events: ['connection.activated', 'approval.denied'],
          enabled: true,
          created_at: undefined,
          updated_at: undefined,
        },
      );
      const [row] = raw(
        'SELECT secret_ciphertext FROM webhook_subscriptions WHERE workspace_id = ?',
        w.id,
      );
      assert.equal(row.secret_ciphertext.includes('MfKQ9'), false);
      assert.equal((await store.getWebhookSecret(w.id)).secret, SECRET);
      const updated = await store.putWebhookSubscription(w.id, {
        url: `${URL_}/2`,
        events: ['approval.expired'],
        enabled: false,
        secret: 'whsec_ignored',
      });
      assert.equal(updated.created, false);
      assert.equal(updated.previous.url, URL_);
      assert.equal(updated.subscription.enabled, false);
      assert.deepEqual(updated.subscription.events, ['approval.expired']);
      assert.equal((await store.getWebhookSecret(w.id)).secret, SECRET);
      assert.equal(await store.rotateWebhookSecret(w.id, 'whsec_bmV3'), true);
      assert.equal((await store.getWebhookSecret(w.id)).secret, 'whsec_bmV3');
      assert.equal(
        await store.rotateWebhookSecret('nope', 'whsec_bmV3'),
        false,
      );
      assert.equal(await store.deleteWebhookSubscription(w.id), true);
      assert.equal(await store.deleteWebhookSubscription(w.id), false);
      assert.equal(await store.getWebhookSecret(w.id), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: invalid subscription input and a missing key ring are refused`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      await assert.rejects(
        store.putWebhookSubscription(w.id, {
          url: URL_,
          events: [],
          secret: SECRET,
        }),
        TypeError,
      );
      await assert.rejects(
        store.putWebhookSubscription(w.id, {
          url: URL_,
          events: ['a b'],
          secret: SECRET,
        }),
        TypeError,
      );
      await assert.rejects(
        store.putWebhookSubscription(w.id, {
          url: URL_,
          events: ['approval.denied'],
        }),
        TypeError,
      );
    } finally {
      await cleanup();
    }
    const bare = await fresh({ keyRing: false });
    try {
      await assert.rejects(
        bare.store.putWebhookSubscription(bare.w.id, {
          url: URL_,
          events: ['approval.denied'],
          secret: SECRET,
        }),
        /Encryption keys are not configured/,
      );
    } finally {
      await bare.cleanup();
    }
  });

  test(`${name}: events enqueue only for an enabled subscription that lists them; webhook.test needs only a subscription`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      const payload = {
        type: 'approval.denied',
        timestamp: 'T',
        data: { workspace_id: w.id },
      };
      assert.equal(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'approval.denied',
          payload,
        }),
        null,
      );
      await store.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['approval.denied'],
        secret: SECRET,
      });
      assert.match(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'approval.denied',
          payload,
        }),
        /^msg_[0-9a-f]{32}$/,
      );
      assert.equal(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'approval.approved',
          payload,
        }),
        null,
      );
      // A name that merely contains a listed one never matches.
      assert.equal(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'denied',
          payload,
        }),
        null,
      );
      await store.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['approval.denied'],
        enabled: false,
      });
      assert.equal(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'approval.denied',
          payload,
        }),
        null,
      );
      assert.ok(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'webhook.test',
          payload,
        }),
      );
      const list = await store.listWebhookDeliveries(w.id);
      assert.deepEqual(list.map((row) => row.event_type).sort(), [
        'approval.denied',
        'webhook.test',
      ]);
      assert.ok(
        list.every(
          (row) =>
            row.status === 'pending' &&
            row.attempts === 0 &&
            !('payload' in row),
        ),
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: claiming is a compare-and-set, attempts are recorded, and finished rows are pruned`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      await store.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['approval.denied'],
        secret: SECRET,
      });
      const first = await store.enqueueWebhookEvent({
        workspaceId: w.id,
        type: 'approval.denied',
        payload: { n: 1 },
      });
      const second = await store.enqueueWebhookEvent({
        workspaceId: w.id,
        type: 'approval.denied',
        payload: { n: 2 },
      });
      const nowIso = iso(Date.now() + 1000);
      const untilIso = iso(Date.now() + 60000);
      const [a, b] = await Promise.all(
        [1, 2].map(() =>
          store.claimWebhookDeliveries({ nowIso, untilIso, limit: 20 }),
        ),
      );
      assert.equal(a.length + b.length, 2);
      const claimed = [...a, ...b];
      assert.deepEqual(
        claimed.map((row) => row.id).sort(),
        [first, second].sort(),
      );
      assert.deepEqual(
        JSON.parse(claimed.find((row) => row.id === first).payload),
        { n: 1 },
      );
      assert.equal(claimed[0].workspace_id, w.id);
      assert.equal(claimed[0].attempts, 0);
      // Claimed rows are not handed out again until the claim lapses.
      assert.deepEqual(
        await store.claimWebhookDeliveries({ nowIso, untilIso, limit: 20 }),
        [],
      );
      await store.recordWebhookAttempt(first, {
        status: 'delivered',
        lastStatus: 204,
      });
      await store.recordWebhookAttempt(second, {
        status: 'pending',
        lastStatus: 500,
        lastError: 'http_500',
        nextAttemptAt: iso(Date.now() + 60000),
      });
      assert.deepEqual(
        await store.claimWebhookDeliveries({ nowIso, untilIso, limit: 20 }),
        [],
      );
      const retried = await store.claimWebhookDeliveries({
        nowIso: iso(Date.now() + 61000),
        untilIso: iso(Date.now() + 120000),
        limit: 20,
      });
      assert.deepEqual(
        retried.map((row) => [row.id, row.attempts]),
        [[second, 1]],
      );
      const delivered = await store.getWebhookDelivery(w.id, first);
      assert.equal(delivered.status, 'delivered');
      assert.equal(delivered.last_status, 204);
      assert.ok(delivered.delivered_at);
      assert.equal(await store.getWebhookDelivery('other', first), null);
      await store.recordWebhookAttempt(second, {
        status: 'failed',
        lastError: 'timeout',
      });
      assert.deepEqual(
        await store.claimWebhookDeliveries({
          nowIso: iso(Date.now() + 999999999),
          untilIso: iso(Date.now() + 9999999999),
          deliveryId: second,
        }),
        [],
      );
      const failed = await store.getWebhookDelivery(w.id, second);
      assert.deepEqual(
        [failed.status, failed.attempts, failed.last_status, failed.last_error],
        ['failed', 2, null, 'timeout'],
      );
      const pending = await store.enqueueWebhookEvent({
        workspaceId: w.id,
        type: 'approval.denied',
        payload: {},
      });
      assert.equal(
        await store.pruneWebhookDeliveries(iso(Date.now() + 1000)),
        2,
      );
      assert.deepEqual(
        (await store.listWebhookDeliveries(w.id)).map((row) => row.id),
        [pending],
      );
      await assert.rejects(
        store.recordWebhookAttempt(pending, { status: 'lost' }),
        TypeError,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: deleting the subscription drops pending deliveries, and deleting the workspace drops everything`, async () => {
    const { store, w, raw, cleanup } = await fresh();
    try {
      await store.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['approval.denied'],
        secret: SECRET,
      });
      const done = await store.enqueueWebhookEvent({
        workspaceId: w.id,
        type: 'approval.denied',
        payload: {},
      });
      await store.recordWebhookAttempt(done, {
        status: 'delivered',
        lastStatus: 200,
      });
      await store.enqueueWebhookEvent({
        workspaceId: w.id,
        type: 'approval.denied',
        payload: {},
      });
      await store.deleteWebhookSubscription(w.id);
      assert.deepEqual(
        (await store.listWebhookDeliveries(w.id)).map((row) => row.id),
        [done],
      );
      await store.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['approval.denied'],
        secret: SECRET,
      });
      raw('DELETE FROM workspaces WHERE id = ?', w.id);
      assert.equal(raw('SELECT COUNT(*) AS n FROM webhook_deliveries')[0].n, 0);
      assert.equal(
        raw('SELECT COUNT(*) AS n FROM webhook_subscriptions')[0].n,
        0,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: the webhook secret is re-sealed by credential rotation`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gori-whr-'));
    const path = join(dir, 'gori.sqlite');
    try {
      const old = generateKey();
      const before = openSqliteStore(path, {
        keyRing: await parseKeyRing(`k1:${old}`),
      });
      const w = await before.createWorkspace('Acme');
      await before.putWebhookSubscription(w.id, {
        url: URL_,
        events: ['approval.denied'],
        secret: SECRET,
      });
      await before.close();
      const after = openSqliteStore(path, {
        keyRing: await parseKeyRing(`k2:${generateKey()},k1:${old}`),
      });
      const result = await after.rotateCredentials();
      assert.equal(result.rotated, 1);
      assert.equal((await after.getWebhookSecret(w.id)).secret, SECRET);
      await after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${name}: expired approvals are listed for the sweep, stale connections are pruned everywhere, daily runs are claimed once`, async () => {
    const { store, w, raw, cleanup } = await fresh();
    try {
      const conn = await store.upsertConnection({
        workspaceId: w.id,
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        accountRef: 'a@example.com',
        scopes: ['openid'],
        tokens,
      });
      const make = () =>
        store.createApproval({
          workspaceId: w.id,
          userId: 'u1',
          apiKeyId: 'k1',
          toolId: 'gmail.send',
          connectionId: conn.id,
          input: {},
          idempotencyKey: 'i',
          fingerprint: 'f',
          ttlMs: 60000,
        });
      const due = await make();
      await make();
      raw(
        'UPDATE approvals SET expires_at = ? WHERE id = ?',
        iso(Date.now() - 1000),
        due.id,
      );
      const expired = await store.listExpiredApprovals(iso(Date.now()), 50);
      assert.deepEqual(
        expired.map((row) => [row.id, row.workspaceId, row.status]),
        [[due.id, w.id, 'pending']],
      );

      const other = await store.createWorkspace('Other');
      for (const workspace of [w, other])
        await store.createPendingConnection({
          workspaceId: workspace.id,
          userId: '',
          provider: 'google',
          integration: 'gmail',
          expiresAt: iso(Date.now()),
        });
      assert.equal(
        await store.pruneAllStaleConnections(iso(Date.now() + 1000)),
        2,
      );
      assert.equal((await store.listConnections(w.id)).length, 1);

      assert.equal(
        await store.claimDailyRun(
          'daily',
          '2026-12-09T03:17:00.000Z',
          '2026-12-09T03:17:05.000Z',
        ),
        true,
      );
      assert.equal(
        await store.claimDailyRun(
          'daily',
          '2026-12-09T03:17:00.000Z',
          '2026-12-09T03:18:05.000Z',
        ),
        false,
      );
      assert.equal(
        await store.claimDailyRun(
          'daily',
          '2026-12-10T03:17:00.000Z',
          '2026-12-10T05:00:00.000Z',
        ),
        true,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: changing or removing a workspace app returns the connections it expired`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'one',
        clientSecret: 's',
        scopes: [],
      });
      const conn = await store.upsertConnection({
        workspaceId: w.id,
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        accountRef: 'a@example.com',
        scopes: [],
        tokens,
        oauthApp: 'workspace',
        oauthClientId: 'one',
      });
      const changedApp = await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'two',
        scopes: [],
      });
      assert.deepEqual(
        [changedApp.reconnect, changedApp.expired],
        [1, [conn.id]],
      );
      assert.deepEqual(await store.deleteWorkspaceOAuthApp(w.id, 'google'), {
        reconnect: 0,
        expired: [],
      });
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a connection reconnected with the new app while the app changes is neither expired nor reported`, async () => {
    const { store, w, raw, cleanup } = await fresh();
    const prepare = DatabaseSync.prototype.prepare;
    try {
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'one',
        clientSecret: 's',
        scopes: [],
      });
      const conn = await store.upsertConnection({
        workspaceId: w.id,
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        accountRef: 'a@example.com',
        scopes: [],
        tokens,
        oauthApp: 'workspace',
        oauthClientId: 'one',
      });
      // The reconnect lands between the store reading the connections to expire and moving each one.
      let reconnected = false;
      DatabaseSync.prototype.prepare = function (sql) {
        if (
          !reconnected &&
          sql.includes("status_reason = 'oauth_app_changed'")
        ) {
          reconnected = true;
          raw(
            'UPDATE oauth_connections SET oauth_client_id = ? WHERE id = ?',
            'two',
            conn.id,
          );
        }
        return prepare.call(this, sql);
      };
      const changedApp = await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'two',
        scopes: [],
      });
      assert.equal(reconnected, true);
      assert.deepEqual([changedApp.reconnect, changedApp.expired], [0, []]);
      assert.equal(
        (await store.getConnectionSummary(w.id, conn.id)).status,
        'active',
      );
    } finally {
      DatabaseSync.prototype.prepare = prepare;
      await cleanup();
    }
  });
}

test('PostgreSQL enqueues a webhook event with one INSERT ... SELECT and numbered placeholders', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return { rows: [], rowCount: 1 };
    },
  });
  assert.match(
    await store.enqueueWebhookEvent({
      workspaceId: 'w1',
      type: 'approval.denied',
      payload: { a: 1 },
    }),
    /^msg_/,
  );
  assert.equal(calls.length, 1);
  assert.match(
    calls[0][0],
    /^INSERT INTO webhook_deliveries .+\s+SELECT \$1, \$2, \$3, \$4, 'pending', 0, \$5, \$6 WHERE EXISTS \(SELECT 1 FROM webhook_subscriptions WHERE workspace_id = \$7 AND \(\$8 = 'webhook.test' OR \(enabled = 1 AND \(' ' \|\| events \|\| ' '\) LIKE \$9\)\)\)$/,
  );
  assert.deepEqual(
    [
      calls[0][1][1],
      calls[0][1][2],
      calls[0][1][3],
      calls[0][1][6],
      calls[0][1][7],
      calls[0][1][8],
    ],
    [
      'w1',
      'approval.denied',
      '{"a":1}',
      'w1',
      'approval.denied',
      '% approval.denied %',
    ],
  );
});

test('PostgreSQL moves each connection of a changed workspace app only while it still uses the old client id', async () => {
  const calls = [];
  const answers = [
    {
      rows: [{ client_id: 'one', key_id: 'k', client_secret_ciphertext: 'c' }],
    },
    { rowCount: 1, rows: [] },
    { rows: [{ id: 'c1' }] },
    { rowCount: 0, rows: [] },
  ];
  const store = createPostgresStore(
    {
      query: async (...args) => {
        calls.push(args);
        return answers.shift() ?? { rows: [] };
      },
    },
    { keyRing: await parseKeyRing(`k1:${generateKey()}`) },
  );
  assert.deepEqual(
    await store.setWorkspaceOAuthApp('w1', 'google', {
      clientId: 'two',
      scopes: [],
    }),
    { previous: { client_id: 'one' }, reconnect: 0, expired: [] },
  );
  assert.match(
    calls[3][0],
    /^UPDATE oauth_connections SET status = 'needs_reauth', .+ WHERE workspace_id = \$2 AND id = \$3 AND provider = \$4 AND oauth_app = 'workspace' AND status = 'active' AND oauth_client_id <> \$5$/,
  );
  assert.deepEqual(calls[3][1].slice(1), ['w1', 'c1', 'google', 'two']);
});

test('PostgreSQL claims deliveries with one numbered UPDATE ... RETURNING', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return {
        rows: [
          {
            id: 'msg_1',
            workspace_id: 'w1',
            event_type: 'e',
            payload: '{}',
            attempts: '2',
          },
        ],
      };
    },
  });
  assert.deepEqual(
    await store.claimWebhookDeliveries({
      nowIso: 'N',
      untilIso: 'U',
      limit: 20,
    }),
    [
      {
        id: 'msg_1',
        workspace_id: 'w1',
        event_type: 'e',
        payload: '{}',
        attempts: 2,
      },
    ],
  );
  assert.equal(calls.length, 1);
  assert.match(
    calls[0][0],
    /^UPDATE webhook_deliveries SET claimed_until = \$1 WHERE id IN \(SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= \$2 AND \(claimed_until IS NULL OR claimed_until < \$3\) ORDER BY next_attempt_at, id LIMIT \$4 FOR UPDATE SKIP LOCKED\) AND status = 'pending' AND next_attempt_at <= \$5 AND \(claimed_until IS NULL OR claimed_until < \$6\) RETURNING /,
  );
  assert.deepEqual(calls[0][1], ['U', 'N', 'N', 20, 'N', 'N']);
});
