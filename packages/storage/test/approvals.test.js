import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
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
  const dir = mkdtempSync(join(tmpdir(), 'gori-apr-'));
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
const tokens = {
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: '2030-01-01T00:00:00.000Z',
};
const INPUT = { to: 'x@example.com', body: 'secret-body-text' };

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  const fresh = async () => {
    const fx = open(await parseKeyRing(`k1:${generateKey()}`));
    const w = await fx.store.createWorkspace('Acme');
    const conn = await fx.store.upsertConnection({
      workspaceId: w.id,
      provider: 'google',
      integration: 'gmail',
      label: 'work',
      accountRef: 'a@example.com',
      scopes: ['openid'],
      tokens,
    });
    const make = (extra = {}) =>
      fx.store.createApproval({
        workspaceId: w.id,
        userId: 'u1',
        apiKeyId: 'k1',
        toolId: 'gmail.send',
        connectionId: conn.id,
        input: INPUT,
        idempotencyKey: 'idem',
        fingerprint: 'fp',
        ttlMs: 15 * 60 * 1000,
        ...extra,
      });
    return { ...fx, w, conn, make };
  };

  test(`${name}: create and get an approval`, async () => {
    const { store, w, conn, make, cleanup } = await fresh();
    try {
      const made = await make();
      assert.match(made.id, /^apr_/);
      assert.match(made.token, /^[A-Za-z0-9_-]{43}$/);
      const row = await store.getApproval(w.id, made.id);
      assert.equal(row.status, 'pending');
      assert.equal(row.accountRef, 'a@example.com');
      assert.equal(row.connectionId, conn.id);
      assert.equal(
        Date.parse(row.expiresAt) - Date.parse(row.createdAt),
        15 * 60 * 1000,
      );
      assert.equal(JSON.stringify(row).includes('secret-body-text'), false);
      assert.ok(
        !('input' in row) && !('token_hash' in row) && !('tokenHash' in row),
      );
      assert.equal(await store.getApproval(w.id, 'apr_none'), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: the input is sealed and read back`, async () => {
    const { store, w, raw, make, cleanup } = await fresh();
    try {
      const made = await make();
      const [stored] = raw(
        'SELECT input_ciphertext, token_hash FROM approvals WHERE id = ?',
        made.id,
      );
      assert.ok(stored.input_ciphertext);
      assert.equal(stored.input_ciphertext.includes('secret-body-text'), false);
      assert.notEqual(stored.token_hash, made.token);
      assert.deepEqual(await store.getApprovalInput(w.id, made.id), INPUT);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: no approval without an account_ref or for another workspace's connection`, async () => {
    const { store, w, conn, raw, make, cleanup } = await fresh();
    try {
      const other = await store.createWorkspace('Other');
      assert.equal(await make({ workspaceId: other.id }), null);
      raw(
        'UPDATE oauth_connections SET account_ref = NULL WHERE id = ?',
        conn.id,
      );
      assert.equal(await make(), null);
      assert.equal(
        (await store.getToolPolicies(w.id)) &&
          raw('SELECT COUNT(*) AS n FROM approvals')[0].n,
        0,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a token finds only its own approval`, async () => {
    const { store, w, make, cleanup } = await fresh();
    try {
      const a = await make();
      const b = await make();
      const found = await store.findApprovalByToken(a.id, a.token);
      assert.equal(found.id, a.id);
      assert.equal(found.workspaceId, w.id);
      assert.equal(await store.findApprovalByToken(a.id, 'wrong'), null);
      assert.equal(await store.findApprovalByToken(a.id, b.token), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: settling is compare-and-set and erases the input`, async () => {
    const { store, w, make, cleanup } = await fresh();
    try {
      const made = await make();
      const results = await Promise.all(
        [1, 2].map(() =>
          store.settleApproval(w.id, made.id, {
            from: 'pending',
            to: 'approved',
          }),
        ),
      );
      assert.deepEqual(results.toSorted(), [false, true]);
      assert.equal(await store.getApprovalInput(w.id, made.id), null);
      assert.equal((await store.getApproval(w.id, made.id)).status, 'approved');
    } finally {
      await cleanup();
    }
  });

  test(`${name}: an approved approval settles to failed with its outcome`, async () => {
    const { store, w, make, cleanup } = await fresh();
    try {
      const made = await make();
      await store.settleApproval(w.id, made.id, {
        from: 'pending',
        to: 'approved',
      });
      assert.equal(
        await store.settleApproval(w.id, made.id, {
          from: 'pending',
          to: 'denied',
        }),
        false,
      );
      assert.equal(
        await store.settleApproval(w.id, made.id, {
          from: 'approved',
          to: 'failed',
          executionId: 'e1',
          httpStatus: 502,
          errorCode: 'provider_error',
        }),
        true,
      );
      const row = await store.getApproval(w.id, made.id);
      assert.deepEqual(
        [row.status, row.executionId, row.httpStatus, row.errorCode],
        ['failed', 'e1', 502, 'provider_error'],
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: creating purges this workspace's old settled approvals`, async () => {
    const { store, w, raw, make, cleanup } = await fresh();
    try {
      const old = await make();
      await store.settleApproval(w.id, old.id, { to: 'denied' });
      raw(
        'UPDATE approvals SET created_at = ? WHERE id = ?',
        new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
        old.id,
      );
      await make();
      assert.equal(await store.getApproval(w.id, old.id), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: creating purges this workspace's abandoned pending approvals`, async () => {
    const { store, w, raw, make, cleanup } = await fresh();
    try {
      const old = await make();
      raw(
        'UPDATE approvals SET expires_at = ? WHERE id = ?',
        new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
        old.id,
      );
      const recent = await make({ idempotencyKey: 'k-2', fingerprint: 'f2' });
      await make({ idempotencyKey: 'k-3', fingerprint: 'f3' });
      assert.equal(await store.getApproval(w.id, old.id), null);
      assert.equal(
        (await store.getApproval(w.id, recent.id)).status,
        'pending',
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: tool policies`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      assert.equal(
        await store.setToolPolicy(w.id, 'gmail.send', 'required'),
        null,
      );
      assert.deepEqual(await store.getToolPolicies(w.id), {
        'gmail.send': 'required',
      });
      assert.equal(
        await store.setToolPolicy(w.id, 'gmail.send', 'none'),
        'required',
      );
      assert.equal(await store.setToolPolicy(w.id, 'gmail.send', null), 'none');
      assert.deepEqual(await store.getToolPolicies(w.id), {});
      await assert.rejects(
        store.setToolPolicy(w.id, 'gmail.send', 'bogus'),
        TypeError,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: approval sign-in survives reconnecting`, async () => {
    const { store, w, conn, cleanup } = await fresh();
    try {
      assert.equal(
        (await store.getConnectionSummary(w.id, conn.id)).approval_signin,
        'restricted',
      );
      assert.equal(
        await store.setConnectionApprovalSignin(w.id, conn.id, 'quick'),
        'restricted',
      );
      const again = await store.upsertConnection({
        workspaceId: w.id,
        provider: 'google',
        integration: 'gmail',
        label: 'work',
        accountRef: 'a@example.com',
        scopes: ['openid'],
        tokens,
      });
      assert.equal(again.reconnected, true);
      assert.equal(
        (await store.getConnectionSummary(w.id, conn.id)).approval_signin,
        'quick',
      );
      assert.equal(
        (await store.getConnection(w.id, conn.id)).approval_signin,
        'quick',
      );
      assert.equal(
        (await store.listConnections(w.id))[0].approval_signin,
        'quick',
      );
      await assert.rejects(
        store.setConnectionApprovalSignin(w.id, 'nope', 'quick'),
        { name: 'TypeError', message: 'Connection not found' },
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: oauth state and idempotency keys carry the approval`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      await store.createOAuthState({
        stateHash: 's1',
        workspaceId: w.id,
        provider: 'google',
        label: 'work',
        verifier: 'v',
        expiresAt: '2999-01-01T00:00:00.000Z',
        purpose: 'approval',
        approvalId: 'apr_1',
      });
      const state = await store.consumeOAuthState(
        's1',
        new Date().toISOString(),
      );
      assert.equal(state.purpose, 'approval');
      assert.equal(state.approvalId, 'apr_1');
      await store.claimIdempotencyKey({
        workspaceId: w.id,
        key: 'k',
        fingerprint: 'f',
        toolId: 't',
      });
      await store.finishIdempotencyKey(w.id, 'k', {
        httpStatus: 202,
        approvalId: 'apr_1',
      });
      assert.equal(
        (await store.getIdempotencyKey(w.id, 'k')).approvalId,
        'apr_1',
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: getActiveApiKey returns a live key only`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      const key = await store.createApiKey(w.id, 'agent');
      assert.equal((await store.getActiveApiKey(key.id)).workspace_id, w.id);
      await store.revokeApiKey(w.id, key.id);
      assert.equal(await store.getActiveApiKey(key.id), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a members approval has no account_ref and pins the key connection`, async () => {
    const { store, w, make, cleanup } = await fresh();
    try {
      const made = await make({
        toolId: 'dart.send',
        connectionId: 'pc_1',
        approver: 'members',
      });
      assert.ok(made);
      const row = await store.getApproval(w.id, made.id);
      assert.deepEqual(
        [row.approver, row.accountRef, row.connectionId, row.decidedBy],
        ['members', null, 'pc_1', null],
      );
      assert.equal(
        (await store.getApproval(w.id, (await make()).id)).approver,
        'owner',
      );
      await assert.rejects(make({ approver: 'anyone' }), TypeError);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: settling records who decided`, async () => {
    const { store, w, make, cleanup } = await fresh();
    try {
      const made = await make({ connectionId: 'pc_1', approver: 'members' });
      assert.equal(
        await store.settleApproval(w.id, made.id, {
          to: 'approved',
          decidedBy: 'usr_1',
        }),
        true,
      );
      await store.settleApproval(w.id, made.id, {
        from: 'approved',
        to: 'approved',
        executionId: 'e1',
        httpStatus: 200,
      });
      const row = await store.getApproval(w.id, made.id);
      assert.deepEqual([row.decidedBy, row.executionId], ['usr_1', 'e1']);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: listApprovals filters by approver and status, newest first`, async () => {
    const { store, w, raw, make, cleanup } = await fresh();
    try {
      await make();
      const a = await make({
        connectionId: 'pc_1',
        approver: 'members',
        idempotencyKey: 'a',
      });
      const b = await make({
        connectionId: 'pc_1',
        approver: 'members',
        idempotencyKey: 'b',
      });
      raw(
        'UPDATE approvals SET created_at = ? WHERE id = ?',
        '2026-01-01T00:00:00.000Z',
        a.id,
      );
      const listed = await store.listApprovals(w.id);
      assert.deepEqual(
        listed.map((row) => row.id),
        [b.id, a.id],
      );
      assert.equal(JSON.stringify(listed).includes('secret-body-text'), false);
      await store.settleApproval(w.id, a.id, { to: 'denied' });
      assert.deepEqual(
        (await store.listApprovals(w.id, { status: 'denied' })).map(
          (row) => row.id,
        ),
        [a.id],
      );
      assert.deepEqual(
        (await store.listApprovals(w.id, { limit: 1 })).map((row) => row.id),
        [b.id],
      );
      const after = await store.listApprovals(w.id, {
        before: { createdAt: listed[0].createdAt, id: listed[0].id },
      });
      assert.deepEqual(
        after.map((row) => row.id),
        [a.id],
      );
      const other = await store.createWorkspace('Other');
      assert.deepEqual(await store.listApprovals(other.id), []);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: deleting the workspace deletes approvals and policies`, async () => {
    const { store, w, raw, make, cleanup } = await fresh();
    try {
      await make();
      await store.setToolPolicy(w.id, 'gmail.send', 'required');
      raw('DELETE FROM workspaces WHERE id = ?', w.id);
      assert.equal(raw('SELECT COUNT(*) AS n FROM approvals')[0].n, 0);
      assert.equal(
        raw('SELECT COUNT(*) AS n FROM workspace_tool_policies')[0].n,
        0,
      );
    } finally {
      await cleanup();
    }
  });
}
