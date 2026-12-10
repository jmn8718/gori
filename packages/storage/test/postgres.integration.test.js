import test from 'node:test';
import assert from 'node:assert/strict';
import { openPostgresStore } from '../src/postgres.js';

test(
  'live PostgreSQL: migrations, persistence, ownership, and token hashing',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    let inspector;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      const config = { connectionString, options: `-c search_path=${schema}` };
      store = await openPostgresStore(config);
      const a = await store.createWorkspace('A');
      const b = await store.createWorkspace('B');
      const key = await store.createApiKey(a.id, 'agent');
      await store.close();
      store = await openPostgresStore(config);
      assert.equal((await store.authenticate(key.token)).workspace_id, a.id);
      assert.equal((await store.getWorkspace(a.id)).name, 'A');
      inspector = new pg.Pool(config);
      const { rows } = await inspector.query('SELECT * FROM api_keys');
      assert.equal(rows[0].token_hash.length, 64);
      assert.ok(!JSON.stringify(rows).includes(key.token));
      await store.revokeApiKey(b.id, key.id);
      assert.ok(await store.authenticate(key.token));
      await store.revokeApiKey(a.id, key.id);
      assert.equal(await store.authenticate(key.token), null);
      await assert.rejects(() => store.createApiKey('missing', 'agent'));
    } finally {
      await store?.close();
      await inspector?.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'live PostgreSQL: the monthly call counter is atomic under parallel reservations',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      store = await openPostgresStore({
        connectionString,
        options: `-c search_path=${schema}`,
        max: 10,
      });
      const ws = await store.createWorkspace('A');
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          store.reserveCall(ws.id, '2026-12', 12),
        ),
      );
      assert.equal(results.filter((r) => r.allowed).length, 12);
      assert.equal(await store.getCallUsage(ws.id, '2026-12'), 12);
      assert.deepEqual(await store.reserveCall(ws.id, '2026-12', 12), {
        allowed: false,
        used: 12,
      });
      await store.releaseCall(ws.id, '2026-12');
      assert.deepEqual(await store.reserveCall(ws.id, '2026-12', 12), {
        allowed: true,
        used: 12,
      });
      assert.deepEqual(await store.setMonthlyCallLimit(ws.id, 2147483647), {
        previous: null,
        limit: 2147483647,
      });
      assert.deepEqual(await store.reserveCall(ws.id, '2027-01', 2147483647), {
        allowed: true,
        used: 1,
      });
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'live PostgreSQL: members, invites, sign-in codes and sessions',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const { generateKey, parseKeyRing } = await import('../src/crypto.js');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      store = await openPostgresStore(
        { connectionString, options: `-c search_path=${schema}` },
        { keyRing: await parseKeyRing(`k1:${generateKey()}`) },
      );
      const w = await store.createWorkspace('A');
      const added = await store.addMember(w.id, ' M@X.com ', {
        addedBy: 'admin-key',
      });
      assert.deepEqual(
        [
          added.created,
          (await store.addMember(w.id, 'm@x.com', { addedBy: 'admin-key' }))
            .created,
        ],
        [true, false],
      );
      const invite = await store.createInvite(w.id, 'm@x.com', {
        invitedBy: 'admin-key',
        name: 'Mia',
      });
      assert.deepEqual(
        (await store.listInvites(w.id)).map((i) => [i.token, i.name]),
        [[invite.token, 'Mia']],
      );
      assert.deepEqual(await store.acceptInvite(invite.token, added.user.id), {
        workspace_id: w.id,
      });
      assert.equal(await store.acceptInvite(invite.token, added.user.id), null);
      assert.equal(
        (await store.findUser('m@x.com')).name,
        'Mia',
        'the invite names a user who has none',
      );
      assert.deepEqual(await store.setUserName(added.user.id, ' Mia Park '), {
        id: added.user.id,
        email: 'm@x.com',
        name: 'Mia Park',
      });
      assert.deepEqual(
        (await store.listMembers(w.id)).map((m) => m.name),
        ['Mia Park'],
      );
      assert.equal(
        (
          await store.addMember(w.id, 'm@x.com', {
            addedBy: 'admin-key',
            name: 'Other',
          })
        ).user.name,
        'Mia Park',
      );
      const past = '2000-01-01T00:00:00.000Z';
      await admin.query(
        `INSERT INTO ${schema}.sign_in_requests (email, window_start, count) VALUES ('old@x.com', $1, 1)`,
        [past],
      );
      await admin.query(
        `INSERT INTO ${schema}.sign_in_codes (email, code_hash, key_id, code_ciphertext, created_at, expires_at, attempts) VALUES ('old@x.com', 'h', 'k1', 'c', $1, $1, 0)`,
        [past],
      );
      await admin.query(
        `INSERT INTO ${schema}.user_sessions (id, token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('old', 'h', $1, $2, $2, $2)`,
        [added.user.id, past],
      );
      const w1 = new Date().toISOString();
      assert.deepEqual(
        [
          await store.noteSignInRequest('m@x.com', w1),
          await store.noteSignInRequest('m@x.com', w1),
        ],
        [1, 2],
      );
      const locked = await store.createSignInCodeIfNone('m@x.com');
      for (let n = 0; n < 5; n += 1)
        await store.verifySignInCode(
          'm@x.com',
          locked.code === '00000000' ? '11111111' : '00000000',
        );
      assert.equal(
        await store.currentSignInCode('m@x.com'),
        null,
        'a locked code is not shown',
      );
      const { code } = await store.createSignInCodeIfNone('m@x.com');
      assert.equal((await store.currentSignInCode('m@x.com')).code, code);
      assert.equal(await store.verifySignInCode('m@x.com', code), true);
      assert.equal(await store.verifySignInCode('m@x.com', code), false);
      const session = await store.signIn('m@x.com');
      assert.deepEqual((await store.getSession(session.token)).user, {
        id: added.user.id,
        email: 'm@x.com',
        name: 'Mia Park',
      });
      for (const table of [
        'sign_in_requests',
        'sign_in_codes',
        'user_sessions',
      ]) {
        assert.equal(
          (
            await admin.query(
              `SELECT 1 FROM ${schema}.${table} WHERE ${table === 'user_sessions' ? "id = 'old'" : "email = 'old@x.com'"}`,
            )
          ).rowCount,
          0,
          `${table} pruned`,
        );
      }
      await store.deleteSession(session.token);
      assert.equal(await store.getSession(session.token), null);
      assert.deepEqual(await store.rotateCredentials(), {
        rotated: 0,
        failed: [],
      });
      // Several labelled keys per provider: the unique label, the choice by name and the delete all hold on PostgreSQL.
      const keysOf = await store.createWorkspace('Keys');
      const first = await store.addProviderCredentials(
        keysOf.id,
        'kakao_search',
        'Team A',
        { restApiKey: 'a' },
      );
      await store.addProviderCredentials(keysOf.id, 'kakao_search', 'Team B', {
        restApiKey: 'b',
      });
      await assert.rejects(
        () =>
          store.addProviderCredentials(keysOf.id, 'kakao_search', 'Team A', {
            restApiKey: 'c',
          }),
        /Label already used/,
      );
      assert.deepEqual(
        await store.resolveCredentials(keysOf.id, 'kakao_search'),
        { error: 'connection_required', connections: ['Team A', 'Team B'] },
      );
      assert.deepEqual(
        await store.resolveCredentials(keysOf.id, 'kakao_search', 'Team B'),
        { secrets: { restApiKey: 'b' } },
      );
      assert.equal(
        (
          await store.updateProviderCredentials(keysOf.id, first.id, {
            label: 'Primary',
            secrets: { restApiKey: 'new' },
          })
        ).label,
        'Primary',
      );
      assert.deepEqual(
        await store.getProviderCredentials(keysOf.id, first.id),
        { restApiKey: 'new' },
      );
      assert.deepEqual(
        await store.deleteProviderCredentials(keysOf.id, first.id),
        { provider: 'kakao_search', label: 'Primary' },
      );
      assert.deepEqual(
        await store.resolveCredentials(keysOf.id, 'kakao_search'),
        { secrets: { restApiKey: 'b' } },
      );
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'live PostgreSQL: idempotency keys claim once, finish, release, expire and cascade',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      store = await openPostgresStore({
        connectionString,
        options: `-c search_path=${schema}`,
      });
      const w = await store.createWorkspace('A');
      const claim = (key, fingerprint = 'f1') =>
        store.claimIdempotencyKey({
          workspaceId: w.id,
          key,
          fingerprint,
          toolId: 'gmail.send',
        });
      assert.deepEqual(await claim('k1'), { claimed: true });
      const second = await claim('k1', 'f2');
      assert.equal(second.claimed, false);
      assert.equal(second.existing.fingerprint, 'f1');
      assert.equal(second.existing.finishedAt, null);
      await store.finishIdempotencyKey(w.id, 'k1', {
        executionId: 'e1',
        httpStatus: 502,
        errorCode: 'provider_error',
      });
      await store.releaseIdempotencyKey(w.id, 'k1');
      const done = await store.getIdempotencyKey(w.id, 'k1');
      assert.equal(done.executionId, 'e1');
      assert.equal(done.httpStatus, 502);
      assert.ok(done.finishedAt);
      assert.deepEqual(await claim('k2'), { claimed: true });
      await store.releaseIdempotencyKey(w.id, 'k2');
      assert.deepEqual(await claim('k2'), { claimed: true });
      const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
      await admin.query(
        `INSERT INTO ${schema}.idempotency_keys (workspace_id, key, fingerprint, tool_id, created_at) VALUES ($1, 'k3', 'old', 't', $2)`,
        [w.id, old],
      );
      assert.equal(await store.getIdempotencyKey(w.id, 'k3'), null);
      assert.deepEqual(await claim('k3', 'new'), { claimed: true });
      await admin.query(`DELETE FROM ${schema}.workspaces WHERE id = $1`, [
        w.id,
      ]);
      assert.equal(await store.getIdempotencyKey(w.id, 'k1'), null);
      assert.equal(
        (await admin.query(`SELECT 1 FROM ${schema}.idempotency_keys`))
          .rowCount,
        0,
      );
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'live PostgreSQL: approvals seal, settle once, keep approval sign-in and cascade',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const { generateKey, parseKeyRing } = await import('../src/crypto.js');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      store = await openPostgresStore(
        { connectionString, options: `-c search_path=${schema}` },
        { keyRing: await parseKeyRing(`k1:${generateKey()}`) },
      );
      const w = await store.createWorkspace('A');
      const tokens = {
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: '2030-01-01T00:00:00.000Z',
      };
      const conn = await store.upsertConnection({
        workspaceId: w.id,
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        accountRef: 'a@example.com',
        scopes: ['openid'],
        tokens,
      });
      const made = await store.createApproval({
        workspaceId: w.id,
        userId: 'u1',
        apiKeyId: 'k1',
        toolId: 'gmail.send',
        connectionId: conn.id,
        input: { body: 'secret-body-text' },
        idempotencyKey: 'i',
        fingerprint: 'f',
        ttlMs: 900000,
      });
      const raw = await admin.query(
        `SELECT input_ciphertext FROM ${schema}.approvals WHERE id = $1`,
        [made.id],
      );
      assert.equal(
        raw.rows[0].input_ciphertext.includes('secret-body-text'),
        false,
      );
      assert.deepEqual(await store.getApprovalInput(w.id, made.id), {
        body: 'secret-body-text',
      });
      assert.equal(
        (await store.findApprovalByToken(made.id, made.token)).workspaceId,
        w.id,
      );
      const settled = await Promise.all(
        [1, 2].map(() =>
          store.settleApproval(w.id, made.id, { to: 'approved' }),
        ),
      );
      assert.deepEqual(settled.toSorted(), [false, true]);
      assert.equal(await store.getApprovalInput(w.id, made.id), null);
      assert.equal(
        await store.settleApproval(w.id, made.id, {
          from: 'approved',
          to: 'failed',
          httpStatus: 502,
          errorCode: 'provider_error',
        }),
        true,
      );
      const member = await store.createApproval({
        workspaceId: w.id,
        userId: '',
        apiKeyId: 'k1',
        toolId: 'dart.send',
        connectionId: 'pc_1',
        input: {},
        idempotencyKey: 'm',
        fingerprint: 'f',
        ttlMs: 900000,
        approver: 'members',
      });
      assert.equal(
        await store.settleApproval(w.id, member.id, {
          to: 'denied',
          decidedBy: 'usr_1',
        }),
        true,
      );
      assert.deepEqual(
        (await store.listApprovals(w.id)).map((row) => [
          row.id,
          row.accountRef,
          row.decidedBy,
        ]),
        [[member.id, null, 'usr_1']],
      );
      assert.equal(
        await store.setToolPolicy(w.id, 'gmail.send', 'required'),
        null,
      );
      assert.equal(
        await store.setConnectionApprovalSignin(w.id, conn.id, 'quick'),
        'restricted',
      );
      await store.upsertConnection({
        workspaceId: w.id,
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        accountRef: 'a@example.com',
        scopes: ['openid'],
        tokens,
      });
      assert.equal(
        (await store.getConnectionSummary(w.id, conn.id)).approval_signin,
        'quick',
      );
      await admin.query(`DELETE FROM ${schema}.workspaces WHERE id = $1`, [
        w.id,
      ]);
      assert.equal(
        (await admin.query(`SELECT 1 FROM ${schema}.approvals`)).rowCount,
        0,
      );
      assert.equal(
        (await admin.query(`SELECT 1 FROM ${schema}.workspace_tool_policies`))
          .rowCount,
        0,
      );
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'live PostgreSQL: webhook subscriptions, the outbox claim and daily runs',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const { generateKey, parseKeyRing } = await import('../src/crypto.js');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      store = await openPostgresStore(
        { connectionString, options: `-c search_path=${schema}` },
        { keyRing: await parseKeyRing(`k1:${generateKey()}`) },
      );
      const w = await store.createWorkspace('A');
      assert.equal(
        (
          await store.putWebhookSubscription(w.id, {
            url: 'https://hooks.example.com/',
            events: ['approval.denied'],
            secret: 'whsec_c2VjcmV0',
          })
        ).created,
        true,
      );
      assert.equal(
        (await store.getWebhookSecret(w.id)).secret,
        'whsec_c2VjcmV0',
      );
      assert.equal(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'approval.approved',
          payload: {},
        }),
        null,
      );
      const id = await store.enqueueWebhookEvent({
        workspaceId: w.id,
        type: 'approval.denied',
        payload: { a: 1 },
      });
      assert.ok(
        await store.enqueueWebhookEvent({
          workspaceId: w.id,
          type: 'webhook.test',
          payload: {},
        }),
      );
      const nowIso = new Date(Date.now() + 1000).toISOString();
      const untilIso = new Date(Date.now() + 60000).toISOString();
      const claims = await Promise.all(
        [1, 2].map(() =>
          store.claimWebhookDeliveries({ nowIso, untilIso, limit: 20 }),
        ),
      );
      assert.equal(claims.flat().length, 2);
      await store.recordWebhookAttempt(id, {
        status: 'delivered',
        lastStatus: 200,
      });
      assert.equal((await store.getWebhookDelivery(w.id, id)).last_status, 200);
      assert.equal(
        await store.claimDailyRun(
          'daily',
          '2026-12-09T03:17:00.000Z',
          '2026-12-09T03:18:00.000Z',
        ),
        true,
      );
      assert.equal(
        await store.claimDailyRun(
          'daily',
          '2026-12-09T03:17:00.000Z',
          '2026-12-09T03:19:00.000Z',
        ),
        false,
      );
      assert.equal(
        await store.pruneWebhookDeliveries(
          new Date(Date.now() + 1000).toISOString(),
        ),
        1,
      );
      await admin.query(`DELETE FROM ${schema}.workspaces WHERE id = $1`, [
        w.id,
      ]);
      assert.equal(
        (await admin.query(`SELECT 1 FROM ${schema}.webhook_deliveries`))
          .rowCount,
        0,
      );
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'live PostgreSQL: trigger instances are created, claimed once, polled, disabled once, and deleted with their workspace',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async () => {
    const { default: pg } = await import('pg');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString });
    let store;
    let inspector;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      const config = { connectionString, options: `-c search_path=${schema}` };
      store = await openPostgresStore(config);
      const w = await store.createWorkspace('Triggers');
      const made = await store.createTriggerInstance({
        workspaceId: w.id,
        userId: 'u1',
        triggerId: 'dart.new_disclosures',
        credentialId: 'cred-1',
        config: { corp_codes: ['00126380'] },
        intervalMinutes: 15,
      });
      assert.deepEqual(made.config, { corp_codes: ['00126380'] });
      const at = Date.now() + 1000;
      const claim = () =>
        store.claimDueTriggerInstances({
          nowIso: new Date(at).toISOString(),
          untilIso: new Date(at + 300000).toISOString(),
        });
      const claims = await Promise.all([claim(), claim()]);
      assert.equal(claims.flat().length, 1);
      const next = new Date(at + 900000).toISOString();
      await store.recordTriggerPoll(made.id, {
        cursor: '20261210000100',
        nextPollAt: next,
      });
      const polled = await store.getTriggerInstance(w.id, made.id);
      assert.equal(polled.cursor, '20261210000100');
      assert.equal(polled.next_poll_at, next);
      assert.equal(polled.interval_minutes, 15);
      assert.equal(
        await store.setTriggerInstanceStatus(w.id, made.id, 'disabled', 'x'),
        true,
      );
      assert.equal(
        await store.setTriggerInstanceStatus(w.id, made.id, 'disabled', 'x'),
        false,
      );
      await assert.rejects(
        store.createTriggerInstance({
          workspaceId: 'missing',
          triggerId: 'dart.new_disclosures',
          credentialId: 'cred-1',
          config: {},
          intervalMinutes: 15,
        }),
      );
      inspector = new pg.Pool(config);
      await inspector.query('DELETE FROM workspaces WHERE id = $1', [w.id]);
      assert.deepEqual(await store.listTriggerInstances(w.id), []);
    } finally {
      await store?.close();
      await inspector?.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
