import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { d1Binding } from './d1-double.js';
import {
  generateKey,
  parseKeyRing,
  CredentialUnavailableError,
} from '../src/crypto.js';
import { loadMigrations } from '../src/migrations.js';

// The same contract runs on SQLite and on the D1 API double (real SQLite behind the D1 interface).
// Each fixture gives the store, a raw SQL helper on the same database, and reopen(ring) for key rotation.
function d1Fixture(keyRing) {
  const binding = d1Binding();
  return {
    store: createD1Store(binding, { keyRing }),
    raw: (sql, values = []) => binding.db.prepare(sql).all(...values),
    reopen: (ring) => createD1Store(binding, { keyRing: ring }),
  };
}
function sqliteFixture(keyRing) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-oauth-'));
  const path = join(dir, 'gori.sqlite');
  const store = openSqliteStore(path, { keyRing });
  const side = new DatabaseSync(path);
  side.exec('PRAGMA foreign_keys = ON');
  return {
    store,
    raw: (sql, values = []) => side.prepare(sql).all(...values),
    reopen: (ring) => openSqliteStore(path, { keyRing: ring }),
  };
}
const adapters = { sqlite: sqliteFixture, d1: d1Fixture };
// A database with only 0001 applied: `seed(db)` writes rows into it, then the rest of the migrations apply as each runtime would apply them.
const [initial, ...later] = loadMigrations();
const legacy = {
  sqlite: async (keyRing, seed) => {
    const path = join(
      mkdtempSync(join(tmpdir(), 'gori-oauth-')),
      'gori.sqlite',
    );
    const db = new DatabaseSync(path);
    db.exec('PRAGMA synchronous = OFF'); // test-only: skip an fsync per statement while building the old database
    db.exec(initial.sql);
    db.exec(
      'CREATE TABLE gori_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL)',
    );
    db.prepare(
      'INSERT INTO gori_migrations (name, checksum) VALUES (?, ?)',
    ).run(initial.name, initial.checksum);
    await seed(db);
    db.close();
    return openSqliteStore(path, { keyRing });
  },
  d1: async (keyRing, seed) => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(initial.sql);
    await seed(db);
    for (const migration of later) db.exec(migration.sql);
    return createD1Store(d1Binding({ db }), { keyRing });
  },
};
const tokens = (n = 1) => ({
  accessToken: `access-${n}`,
  refreshToken: `refresh-${n}`,
  expiresAt: '2030-01-01T00:00:00.000Z',
});

for (const [name, open] of Object.entries(adapters)) {
  const fresh = async () => {
    const keyRing = await parseKeyRing(`k1:${generateKey()}`);
    const { store, raw, reopen } = open(keyRing);
    const ws = await store.createWorkspace('Acme');
    return { store, ws, raw, reopen };
  };
  const connect = (store, ws, extra = {}) =>
    store.upsertConnection({
      workspaceId: ws.id,
      provider: 'google',
      integration: 'gmail',
      label: 'work',
      accountRef: 'a@example.com',
      scopes: ['openid', 'email'],
      tokens: tokens(),
      ...extra,
    });

  test(`${name}: provider app round trip`, async () => {
    const { store } = await fresh();
    await store.setOAuthProvider('google', {
      clientId: 'cid',
      clientSecret: 'sekret-value',
      scopes: ['openid', 'email'],
      enabled: true,
    });
    assert.deepEqual(await store.getOAuthProvider('google'), {
      provider: 'google',
      clientId: 'cid',
      clientSecret: 'sekret-value',
      scopes: ['openid', 'email'],
      enabled: true,
    });
    const listed = await store.listOAuthProviders();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].client_id, 'cid');
    assert.ok(!JSON.stringify(listed).includes('sekret-value'));
    assert.ok(!('clientSecret' in listed[0]));
    await store.setOAuthProvider('google', {
      clientId: 'cid2',
      scopes: ['openid'],
      enabled: false,
    });
    const kept = await store.getOAuthProvider('google');
    assert.equal(kept.clientSecret, 'sekret-value');
    assert.equal(kept.enabled, false);
    await store.deleteOAuthProvider('google');
    assert.equal(await store.getOAuthProvider('google'), null);
  });

  test(`${name}: first save of a provider app needs a client secret`, async () => {
    const { store } = await fresh();
    await assert.rejects(
      () =>
        store.setOAuthProvider('google', {
          clientId: 'cid',
          scopes: [],
          enabled: true,
        }),
      /client secret is required/,
    );
  });

  test(`${name}: state is single use and expires`, async () => {
    const { store, ws } = await fresh();
    const base = {
      workspaceId: ws.id,
      provider: 'google',
      label: 'work',
      verifier: 'v-secret',
    };
    await store.createOAuthState({
      ...base,
      stateHash: 'h1',
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    assert.deepEqual(
      await store.consumeOAuthState('h1', '2029-01-01T00:00:00.000Z'),
      {
        workspaceId: ws.id,
        provider: 'google',
        label: 'work',
        verifier: 'v-secret',
        source: 'api',
        connectionId: null,
        oauthApp: null,
        oauthClientId: null,
        purpose: null,
        approvalId: null,
        integration: null,
        scopes: [],
      },
    );
    await store.createOAuthState({
      ...base,
      stateHash: 'h3',
      source: 'dashboard',
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(
      (await store.consumeOAuthState('h3', '2029-01-01T00:00:00.000Z')).source,
      'dashboard',
    );
    await store.createOAuthState({
      ...base,
      stateHash: 'h5',
      source: 'member',
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(
      (await store.consumeOAuthState('h5', '2029-01-01T00:00:00.000Z')).source,
      'member',
    );
    await assert.rejects(
      () =>
        store.createOAuthState({
          ...base,
          stateHash: 'h4',
          source: 'phish',
          expiresAt: '2030-01-01T00:00:00.000Z',
        }),
      /source/,
    );
    assert.equal(
      await store.consumeOAuthState('h1', '2029-01-01T00:00:00.000Z'),
      null,
    );
    await store.createOAuthState({
      ...base,
      stateHash: 'h2',
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    assert.equal(
      await store.consumeOAuthState('h2', '2029-01-01T00:00:00.000Z'),
      null,
    );
    assert.equal(
      await store.consumeOAuthState('nope', '2029-01-01T00:00:00.000Z'),
      null,
    );
  });

  test(`${name}: upsert creates, reconnects and suffixes labels`, async () => {
    const { store, ws } = await fresh();
    const first = await connect(store, ws);
    assert.equal(first.reconnected, false);
    assert.equal(first.label, 'work');
    await store.markConnection(
      ws.id,
      first.id,
      'needs_reauth',
      'invalid_grant',
    );
    const again = await connect(store, ws, {
      label: 'ignored',
      scopes: ['openid'],
      tokens: tokens(2),
    });
    assert.deepEqual(
      [again.id, again.reconnected, again.label],
      [first.id, true, 'work'],
    );
    const row = await store.getConnection(ws.id, first.id);
    assert.equal(row.status, 'active');
    assert.equal(row.last_error_code, null);
    assert.deepEqual(row.scopes, ['openid']);
    assert.equal(row.tokens.accessToken, 'access-2');
    const second = await connect(store, ws, { accountRef: 'b@example.com' });
    assert.equal(second.label, 'work 2');
    const third = await connect(store, ws, { accountRef: 'c@example.com' });
    assert.equal(third.label, 'work 3');
    const listed = await store.listConnections(ws.id);
    assert.deepEqual(
      listed.map((c) => c.label),
      ['work', 'work 2', 'work 3'],
    );
    assert.ok(!JSON.stringify(listed).includes('access-'));
  });

  test(`${name}: concurrent connects of one account or one label do not fail`, async () => {
    const { store, ws } = await fresh();
    const same = await Promise.all([
      connect(store, ws),
      connect(store, ws, { tokens: tokens(2) }),
    ]);
    assert.deepEqual(same.map((r) => r.reconnected).sort(), [false, true]);
    assert.equal((await store.listConnections(ws.id)).length, 1);
    const labels = await Promise.all([
      connect(store, ws, { accountRef: 'x@example.com', label: 'shared' }),
      connect(store, ws, { accountRef: 'y@example.com', label: 'shared' }),
    ]);
    assert.deepEqual(labels.map((r) => r.label).sort(), ['shared', 'shared 2']);
  });

  test(`${name}: concurrent renames to one label give label taken, not a database error`, async () => {
    const { store, ws } = await fresh();
    const a = await connect(store, ws, {
      accountRef: 'a@example.com',
      label: 'a',
    });
    const b = await connect(store, ws, {
      accountRef: 'b@example.com',
      label: 'b',
    });
    const results = await Promise.allSettled([
      store.renameConnection(ws.id, a.id, 'same'),
      store.renameConnection(ws.id, b.id, 'same'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const failure = results.find((r) => r.status === 'rejected').reason;
    assert.match(failure.message, /Label already used/);
  });

  test(`${name}: connections are scoped to their workspace`, async () => {
    const { store, ws } = await fresh();
    const other = await store.createWorkspace('Other');
    const c = await connect(store, ws);
    assert.equal(await store.getConnection(other.id, c.id), null);
    assert.equal(await store.deleteConnection(other.id, c.id), null);
    assert.ok(await store.getConnection(ws.id, c.id));
    assert.deepEqual(await store.listConnections(other.id), []);
    await assert.rejects(
      () => store.renameConnection(other.id, c.id, 'x'),
      /Connection not found/,
    );
    const second = await connect(store, ws, {
      accountRef: 'b@example.com',
      label: 'home',
    });
    await assert.rejects(
      () => store.renameConnection(ws.id, second.id, 'work'),
      /Label already used/,
    );
    assert.deepEqual(
      await store.renameConnection(ws.id, second.id, 'personal'),
      { previous: 'home' },
    );
    assert.deepEqual(await store.deleteConnection(ws.id, c.id), {
      provider: 'google',
      integration: 'gmail',
      label: 'work',
    });
  });

  test(`${name}: saveRefreshedTokens is a compare and set`, async () => {
    const { store, ws } = await fresh();
    const c = await connect(store, ws);
    const results = await Promise.all([
      store.saveRefreshedTokens(ws.id, c.id, 0, tokens(2)),
      store.saveRefreshedTokens(ws.id, c.id, 0, tokens(3)),
    ]);
    assert.deepEqual(results.filter(Boolean).length, 1);
    const row = await store.getConnection(ws.id, c.id);
    assert.equal(row.token_version, 1);
    assert.equal(row.tokens.accessToken, results[0] ? 'access-2' : 'access-3');
  });

  test(`${name}: markConnection with a token version changes only a connection still holding it`, async () => {
    const { store, ws } = await fresh();
    const c = await connect(store, ws);
    assert.equal(
      await store.saveRefreshedTokens(ws.id, c.id, 0, tokens(2)),
      true,
    );
    assert.equal(
      await store.markConnection(
        ws.id,
        c.id,
        'needs_reauth',
        'invalid_grant',
        0,
      ),
      false,
    );
    assert.equal((await store.getConnection(ws.id, c.id)).status, 'active');
    assert.equal(
      await store.markConnection(
        ws.id,
        c.id,
        'needs_reauth',
        'invalid_grant',
        1,
      ),
      true,
    );
    assert.equal(
      (await store.getConnection(ws.id, c.id)).status,
      'needs_reauth',
    );
  });

  test(`${name}: saveRefreshedTokens does not undo an app-change invalidation`, async () => {
    const { store, ws } = await fresh();
    const c = await connect(store, ws);
    assert.equal(await store.markConnectionAppChanged(ws.id, c.id), true);
    assert.equal(
      await store.saveRefreshedTokens(ws.id, c.id, 0, tokens(2)),
      true,
    );
    const [row] = await store.listConnections(ws.id);
    assert.equal(row.status, 'needs_reauth');
    assert.equal(row.status_reason, 'oauth_app_changed');
  });

  test(`${name}: saveRefreshedTokens reactivates a needs_reauth connection`, async () => {
    const { store, ws } = await fresh();
    const c = await connect(store, ws);
    await store.markConnection(ws.id, c.id, 'needs_reauth', 'invalid_grant');
    assert.equal(
      await store.saveRefreshedTokens(ws.id, c.id, 0, tokens(2)),
      true,
    );
    const row = await store.getConnection(ws.id, c.id);
    assert.deepEqual([row.status, row.last_error_code], ['active', null]);
  });

  test(`${name}: deleting a workspace cascades its connections`, async () => {
    const { store, ws, raw } = await fresh();
    await connect(store, ws);
    raw('DELETE FROM workspaces WHERE id = ?', [ws.id]);
    assert.deepEqual(raw('SELECT id FROM oauth_connections'), []);
  });

  test(`${name}: rotation re-encrypts provider apps and connections`, async () => {
    const k1 = `k1:${generateKey()}`;
    const k2 = `k2:${generateKey()}`;
    const { store, ws, reopen } = await (async () => {
      const f = open(await parseKeyRing(k1));
      return { ...f, ws: await f.store.createWorkspace('Acme') };
    })();
    await store.setOAuthProvider('google', {
      clientId: 'cid',
      clientSecret: 'sekret',
      scopes: ['openid', 'email'],
      enabled: true,
    });
    const c = await connect(store, ws);
    const next = reopen(await parseKeyRing(`${k2},${k1}`));
    const result = await next.rotateCredentials();
    assert.deepEqual(result.failed, []);
    assert.equal(result.rotated, 2);
    assert.equal(
      (await next.getOAuthProvider('google')).clientSecret,
      'sekret',
    );
    assert.equal(
      (await next.getConnection(ws.id, c.id)).tokens.accessToken,
      'access-1',
    );
    const without = reopen(await parseKeyRing(k2));
    const again = await without.rotateCredentials();
    assert.deepEqual(again, { rotated: 0, failed: [] });
  });

  test(`${name}: rotation reports rows it cannot decrypt with their kind`, async () => {
    const k1 = `k1:${generateKey()}`;
    const { store, ws, reopen } = await (async () => {
      const f = open(await parseKeyRing(k1));
      return { ...f, ws: await f.store.createWorkspace('Acme') };
    })();
    await store.setOAuthProvider('google', {
      clientId: 'cid',
      clientSecret: 'sekret',
      scopes: [],
      enabled: true,
    });
    const c = await connect(store, ws);
    const lost = reopen(await parseKeyRing(`k2:${generateKey()}`));
    const { failed } = await lost.rotateCredentials();
    assert.deepEqual(failed.map((f) => f.kind).sort(), [
      'connection',
      'oauth_provider',
    ]);
    assert.equal(
      failed.find((f) => f.kind === 'oauth_provider').workspace_id,
      null,
    );
    assert.equal(
      failed.find((f) => f.kind === 'connection').workspace_id,
      ws.id,
    );
    assert.ok(c.id);
  });

  test(`${name}: recordExecution stores connection_id`, async () => {
    const { store, ws } = await fresh();
    await store.recordExecution({
      principal: 'workspace',
      workspaceId: ws.id,
      toolId: 'gmail.search_messages',
      outcome: 'success',
      httpStatus: 200,
      providerAttempts: 1,
      durationMs: 5,
      startedAt: '2026-11-26T00:00:00.000Z',
      connectionId: 'conn-1',
    });
    const [row] = await store.listExecutions({ workspaceId: ws.id });
    assert.equal(row.connection_id, 'conn-1');
  });

  // End users (#31): pending rows, per-user uniqueness, copies across workspaces.
  const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
  const pending = (store, ws, userId = 'u1', extra = {}) =>
    store.createPendingConnection({
      workspaceId: ws.id,
      userId,
      provider: 'google',
      integration: 'gmail',
      requestedLabel: null,
      expiresAt: iso(600000),
      ...extra,
    });
  const activate = async (
    store,
    ws,
    id,
    userId = 'u1',
    accountRef = 'me@example.com',
    base = 'work',
  ) =>
    store.activateConnection({
      workspaceId: ws.id,
      connectionId: id,
      accountRef,
      scopes: ['openid', 'email'],
      tokens: tokens(),
      label: await store.chooseLabel({
        workspaceId: ws.id,
        userId,
        provider: 'google',
        integration: 'gmail',
        base,
      }),
    });

  test(`${name}: a pending connection is listed, reported expired when due, and pruned after a day`, async () => {
    const { store, ws } = await fresh();
    const { id } = await pending(store, ws, 'u1', { expiresAt: iso(-1000) });
    const [row] = await store.listConnections(ws.id, { userId: 'u1' });
    assert.deepEqual(
      [row.id, row.user_id, row.status, row.label, row.account_ref],
      [id, 'u1', 'expired', null, null],
    );
    assert.deepEqual(await store.listConnections(ws.id, { userId: 'u2' }), []);
    assert.equal(
      (await store.getConnectionSummary(ws.id, id)).status,
      'expired',
    );
    assert.equal((await store.getConnection(ws.id, id)).tokens, null);
    assert.equal(await store.pruneStaleConnections(ws.id, iso(-60000)), 0);
    assert.equal(await store.pruneStaleConnections(ws.id, iso(1000)), 1);
    assert.deepEqual(await store.listConnections(ws.id), []);
  });

  test(`${name}: activating fills the row and clears expires_at; failing records the reason`, async () => {
    const { store, ws } = await fresh();
    const { id } = await pending(store, ws);
    assert.equal(
      (await store.listConnections(ws.id, { userId: 'u1' }))[0].status,
      'pending',
    );
    const saved = await activate(store, ws, id);
    assert.deepEqual(saved, { id, label: 'work', reconnected: false });
    const row = await store.getConnectionSummary(ws.id, id);
    assert.deepEqual(
      [row.status, row.expires_at, row.account_ref, row.label],
      ['active', null, 'me@example.com', 'work'],
    );
    assert.deepEqual((await store.getConnection(ws.id, id)).tokens, tokens());
    assert.deepEqual(
      await store.findConnectionByAccount({
        workspaceId: ws.id,
        userId: 'u1',
        provider: 'google',
        integration: 'gmail',
        accountRef: 'me@example.com',
      }),
      { id, label: 'work' },
    );
    assert.equal(
      await store.findConnectionByAccount({
        workspaceId: ws.id,
        userId: 'u2',
        provider: 'google',
        integration: 'gmail',
        accountRef: 'me@example.com',
      }),
      null,
    );
    const other = await pending(store, ws);
    await store.failConnection(ws.id, other.id, 'denied');
    const failed = await store.getConnectionSummary(ws.id, other.id);
    assert.deepEqual(
      [failed.status, failed.status_reason, failed.expires_at],
      ['failed', 'denied', null],
    );
  });

  test(`${name}: activating a pending row that was deleted meanwhile returns null and creates nothing`, async () => {
    const { store, ws } = await fresh();
    const { id } = await pending(store, ws);
    await store.deleteConnection(ws.id, id);
    assert.equal(await activate(store, ws, id), null);
    assert.deepEqual(await store.listConnections(ws.id), []);
  });

  test(`${name}: two users of one workspace connect the same account under the same label`, async () => {
    const { store, ws } = await fresh();
    await activate(store, ws, (await pending(store, ws, 'u1')).id, 'u1');
    await activate(store, ws, (await pending(store, ws, 'u2')).id, 'u2');
    assert.equal(
      await store.chooseLabel({
        workspaceId: ws.id,
        userId: 'u1',
        provider: 'google',
        integration: 'gmail',
        base: 'work',
      }),
      'work 2',
    );
    assert.equal(
      await store.chooseLabel({
        workspaceId: ws.id,
        userId: 'u3',
        provider: 'google',
        integration: 'gmail',
        base: 'work',
      }),
      'work',
    );
    assert.deepEqual(
      (await store.listConnections(ws.id))
        .map((row) => [row.user_id, row.label])
        .sort(),
      [
        ['u1', 'work'],
        ['u2', 'work'],
      ],
    );
  });

  test(`${name}: countAccountCopies counts usable rows in every workspace except the given one`, async () => {
    const { store, ws } = await fresh();
    const ws2 = await store.createWorkspace('Other');
    const a = await activate(store, ws, (await pending(store, ws)).id);
    const b = await activate(store, ws2, (await pending(store, ws2)).id);
    await store.markConnection(ws2.id, b.id, 'needs_reauth', 'invalid_grant');
    await pending(store, ws, 'u9');
    const count = () =>
      store.countAccountCopies({
        provider: 'google',
        accountRef: 'me@example.com',
        exceptId: a.id,
      });
    assert.equal(await count(), 1);
    await store.deleteConnection(ws2.id, b.id);
    assert.equal(await count(), 0);
  });

  test(`${name}: rotation skips pending and failed rows`, async () => {
    const k1 = `k1:${generateKey()}`;
    const f = open(await parseKeyRing(k1));
    const ws = await f.store.createWorkspace('Acme');
    await pending(f.store, ws);
    await f.store.failConnection(
      ws.id,
      (await pending(f.store, ws, 'u2')).id,
      'denied',
    );
    await activate(f.store, ws, (await pending(f.store, ws, 'u3')).id, 'u3');
    const next = f.reopen(await parseKeyRing(`k2:${generateKey()},${k1}`));
    assert.deepEqual(await next.rotateCredentials(), {
      rotated: 1,
      failed: [],
    });
  });

  test(`${name}: an OAuth state carries its connection id`, async () => {
    const { store, ws } = await fresh();
    const base = {
      workspaceId: ws.id,
      provider: 'google',
      label: '',
      verifier: 'v',
      expiresAt: iso(600000),
    };
    await store.createOAuthState({
      ...base,
      stateHash: 's1',
      connectionId: 'c1',
    });
    assert.equal(
      (await store.consumeOAuthState('s1', iso(0))).connectionId,
      'c1',
    );
    await store.createOAuthState({ ...base, stateHash: 's2' });
    assert.equal(
      (await store.consumeOAuthState('s2', iso(0))).connectionId,
      null,
    );
  });

  test(`${name}: rows from before the migration are workspace accounts`, async () => {
    const { store, ws } = await fresh();
    const { id } = await connect(store, ws);
    const [row] = await store.listConnections(ws.id, { userId: '' });
    assert.deepEqual([row.id, row.user_id, row.status], [id, '', 'active']);
    assert.deepEqual(await store.listConnections(ws.id, { userId: 'u1' }), []);
  });

  // Per-integration connections (migration 0002).
  test(`${name}: migration 0002 assigns integrations to existing connections`, async () => {
    const keyRing = await parseKeyRing(`k1:${generateKey()}`);
    const g = 'https://www.googleapis.com/auth/';
    const rows = [
      ['c1', 'google', `${g}gmail.readonly ${g}youtube.readonly`],
      ['c2', 'google', `${g}youtube.readonly`],
      ['c3', 'google', 'openid email'],
      ['c4', 'kakao', 'profile'],
      ['c5', 'mcp:srv1', ''],
    ];
    const store = await legacy[name](keyRing, async (db) => {
      db.prepare(
        "INSERT INTO workspaces (id, name, created_at) VALUES ('w1', 'Acme', '2026-01-01T00:00:00.000Z')",
      ).run();
      for (const [id, provider, scopes] of rows) {
        const sealed = await keyRing.encrypt(
          JSON.stringify(tokens()),
          `gori:oauth_connections:v1:w1:${id}`,
        );
        db.prepare(
          `INSERT INTO oauth_connections (id, workspace_id, provider, label, account_ref, status, scopes, key_id, tokens_ciphertext, created_at, updated_at)
          VALUES (?, 'w1', ?, ?, ?, 'active', ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        ).run(
          id,
          provider,
          id,
          `${id}@example.com`,
          scopes,
          sealed.keyId,
          sealed.ciphertext,
        );
      }
    });
    const listed = await store.listConnections('w1');
    assert.deepEqual(
      listed
        .map((row) => [row.id, row.integration, row.scopes.join(' ')])
        .sort(),
      rows.map(([id, , scopes], i) => [
        id,
        ['gmail', 'youtube', 'gmail', 'kakao', 'mcp'][i],
        scopes,
      ]),
    );
    const row = await store.getConnection('w1', 'c2');
    assert.equal(row.integration, 'youtube');
    assert.deepEqual(row.tokens, tokens());
  });

  test(`${name}: one account can be connected once per integration`, async () => {
    const { store, ws } = await fresh();
    const gmail = await connect(store, ws);
    const youtube = await connect(store, ws, { integration: 'youtube' });
    assert.notEqual(gmail.id, youtube.id);
    assert.deepEqual(
      [gmail.reconnected, youtube.reconnected, youtube.label],
      [false, false, 'work'],
    );
    assert.equal(
      (await connect(store, ws, { integration: 'youtube', tokens: tokens(2) }))
        .id,
      youtube.id,
    );
    assert.equal(
      (await store.getConnectionSummary(ws.id, youtube.id)).integration,
      'youtube',
    );
    assert.deepEqual(
      await store.findConnectionByAccount({
        workspaceId: ws.id,
        userId: '',
        provider: 'google',
        integration: 'youtube',
        accountRef: 'a@example.com',
      }),
      { id: youtube.id, label: 'work' },
    );
    assert.equal(
      await store.countAccountCopies({
        provider: 'google',
        accountRef: 'a@example.com',
        exceptId: gmail.id,
      }),
      1,
    );
  });

  test(`${name}: labels are unique per integration`, async () => {
    const { store, ws } = await fresh();
    await activate(store, ws, (await pending(store, ws)).id);
    const choose = (integration) =>
      store.chooseLabel({
        workspaceId: ws.id,
        userId: 'u1',
        provider: 'google',
        integration,
        base: 'work',
      });
    assert.deepEqual(
      [await choose('gmail'), await choose('youtube')],
      ['work 2', 'work'],
    );
    const yt = await pending(store, ws, 'u1', { integration: 'youtube' });
    assert.equal(
      (await store.getConnectionSummary(ws.id, yt.id)).integration,
      'youtube',
    );
    const other = await connect(store, ws, {
      accountRef: 'b@example.com',
      label: 'home',
      integration: 'youtube',
    });
    assert.deepEqual(await store.renameConnection(ws.id, other.id, 'work'), {
      previous: 'home',
    });
    const second = await connect(store, ws, {
      accountRef: 'c@example.com',
      label: 'x',
      integration: 'youtube',
    });
    await assert.rejects(
      () => store.renameConnection(ws.id, second.id, 'work'),
      /Label already used/,
    );
  });

  test(`${name}: oauth state carries integration and scopes`, async () => {
    const { store, ws } = await fresh();
    const scopes = [
      'openid',
      'email',
      'https://www.googleapis.com/auth/gmail.readonly',
    ];
    await store.createOAuthState({
      workspaceId: ws.id,
      provider: 'google',
      label: 'w',
      verifier: 'v',
      expiresAt: iso(600000),
      stateHash: 'i1',
      integration: 'gmail',
      scopes,
    });
    const state = await store.consumeOAuthState('i1', iso(0));
    assert.deepEqual([state.integration, state.scopes], ['gmail', scopes]);
  });

  test(`${name}: narrowConnectionScopes replaces the scopes`, async () => {
    const { store, ws } = await fresh();
    const c = await connect(store, ws, {
      scopes: [
        'openid',
        'email',
        'https://www.googleapis.com/auth/gmail.readonly',
      ],
    });
    const before = (await store.getConnectionSummary(ws.id, c.id)).updated_at;
    await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(
      await store.narrowConnectionScopes({
        workspaceId: ws.id,
        connectionId: c.id,
        scopes: ['openid'],
      }),
      true,
    );
    const row = await store.getConnection(ws.id, c.id);
    assert.deepEqual(row.scopes, ['openid']);
    assert.ok(row.updated_at > before);
    assert.equal(row.tokens.accessToken, 'access-1');
    const other = await store.createWorkspace('Other');
    assert.equal(
      await store.narrowConnectionScopes({
        workspaceId: other.id,
        connectionId: c.id,
        scopes: [],
      }),
      false,
    );
  });
}

test('provider secret is bound to its provider', async () => {
  const { store, raw } = sqliteFixture(
    await parseKeyRing(`k1:${generateKey()}`),
  );
  await store.setOAuthProvider('google', {
    clientId: 'cid',
    clientSecret: 'sekret',
    scopes: [],
    enabled: true,
  });
  raw("UPDATE oauth_providers SET provider = 'other'");
  await assert.rejects(
    () => store.getOAuthProvider('other'),
    CredentialUnavailableError,
  );
});

test('the verifier and tokens are not readable in the raw tables', async () => {
  const { store, raw } = sqliteFixture(
    await parseKeyRing(`k1:${generateKey()}`),
  );
  const ws = await store.createWorkspace('Acme');
  await store.createOAuthState({
    stateHash: 'h',
    workspaceId: ws.id,
    provider: 'google',
    label: 'w',
    verifier: 'plain-verifier',
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
  await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'google',
    integration: 'gmail',
    label: 'w',
    accountRef: 'a',
    scopes: [],
    tokens: tokens(),
  });
  const dump = JSON.stringify([
    raw('SELECT * FROM oauth_states'),
    raw('SELECT * FROM oauth_connections'),
  ]);
  assert.ok(
    !dump.includes('plain-verifier') &&
      !dump.includes('access-1') &&
      !dump.includes('refresh-1'),
  );
});
