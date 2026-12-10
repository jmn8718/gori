import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { d1Binding } from './d1-double.js';
import { loadMigrations } from '../src/migrations.js';
import { openStore } from '../src/node.js';
import {
  generateKey,
  parseKeyRing,
  CredentialUnavailableError,
} from '../src/crypto.js';

function d1Fixture({ keyRing } = {}) {
  const binding = d1Binding();
  const { db } = binding;
  return {
    store: createD1Store(binding, { keyRing }),
    db,
    exec: (sql, ...args) => db.prepare(sql).run(...args),
    reopen: (ring) => createD1Store(binding, { keyRing: ring }),
    cleanup: () => db.close(),
  };
}
function sqliteFixture({ keyRing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-cred-'));
  const path = join(dir, 'gori.sqlite');
  let store = openSqliteStore(path, { keyRing });
  const fixture = {
    store,
    // Raw writes on a second connection to the same file, for states the store API cannot produce.
    exec: (sql, ...args) => {
      const side = new DatabaseSync(path);
      try {
        side.exec('PRAGMA foreign_keys = ON');
        side.prepare(sql).run(...args);
      } finally {
        side.close();
      }
    },
    reopen: async (ring) => {
      await store.close();
      store = openSqliteStore(path, { keyRing: ring });
      return store;
    },
    cleanup: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return fixture;
}
for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: workspace ownership, authentication, and revocation`, async () => {
    const { store, cleanup } = open();
    try {
      const a = await store.createWorkspace('A');
      const b = await store.createWorkspace('B');
      const key = await store.createApiKey(a.id, 'agent');
      assert.equal((await store.authenticate(key.token)).workspace_id, a.id);
      assert.equal(await store.authenticate('invalid'), null);
      await store.revokeApiKey(b.id, key.id);
      assert.ok(await store.authenticate(key.token));
      await store.revokeApiKey(a.id, key.id);
      assert.equal(await store.authenticate(key.token), null);
      await assert.rejects(() => store.createApiKey('missing', 'agent'));
      await assert.rejects(() => store.createWorkspace(' '));
    } finally {
      await cleanup();
    }
  });
  test(`${name}: keys keep their scope and expiry, and listing shows both`, async () => {
    const { store, cleanup } = open();
    try {
      const ws = await store.createWorkspace('Acme');
      const scoped = await store.createApiKey(ws.id, 'scoped', {
        scope: ['kakao_search.search_places'],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      assert.deepEqual(
        [scoped.scope, scoped.expires_at],
        [['kakao_search.search_places'], '2999-01-01T00:00:00.000Z'],
      );
      assert.deepEqual((await store.authenticate(scoped.token)).scope, [
        'kakao_search.search_places',
      ]);
      const plain = await store.createApiKey(ws.id, 'plain');
      assert.deepEqual([plain.scope, plain.expires_at], [null, null]);
      assert.equal((await store.authenticate(plain.token)).scope, null);
      const listed = await store.listApiKeys(ws.id);
      const byName = Object.fromEntries(
        listed.map((key) => [key.name, [key.scope, key.expires_at]]),
      );
      assert.deepEqual(byName, {
        scoped: [['kakao_search.search_places'], '2999-01-01T00:00:00.000Z'],
        plain: [null, null],
      });
      assert.equal(
        listed.find((key) => key.name === 'plain').token_last4,
        plain.token.slice(-4),
        'only the last four characters are kept',
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: authenticate rejects a key the moment it expires`, async () => {
    const { store, exec, cleanup } = open();
    try {
      const ws = await store.createWorkspace('Acme');
      const key = await store.createApiKey(ws.id, 'agent', {
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      exec(
        'UPDATE api_keys SET expires_at = ? WHERE id = ?',
        new Date(Date.now() + 60_000).toISOString(),
        key.id,
      );
      assert.ok(await store.authenticate(key.token));
      exec(
        'UPDATE api_keys SET expires_at = ? WHERE id = ?',
        new Date(Date.now() - 1).toISOString(),
        key.id,
      );
      assert.equal(await store.authenticate(key.token), null);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: a corrupt stored scope allows nothing`, async () => {
    const { store, exec, cleanup } = open();
    try {
      const ws = await store.createWorkspace('Acme');
      const key = await store.createApiKey(ws.id, 'agent', {
        scope: ['naver_search.*'],
      });
      for (const corrupt of [
        'not json',
        '{"a":1}',
        '[1,2]',
        '"naver_search.*"',
      ]) {
        exec('UPDATE api_keys SET scope = ? WHERE id = ?', corrupt, key.id);
        assert.deepEqual(
          (await store.authenticate(key.token)).scope,
          [],
          corrupt,
        );
      }
    } finally {
      await cleanup();
    }
  });
  test(`${name}: reserveRate allows up to the limit in one minute, a new minute resets, a stale one never does`, async () => {
    const { store, cleanup } = open();
    try {
      const w = (await store.createWorkspace('W')).id;
      const at = (minute) =>
        store.reserveRate(w, 'kakao_search', `2026-12-02T10:${minute}`, 2);
      assert.deepEqual(await at('41'), { allowed: true, used: 1 });
      assert.deepEqual(await at('41'), { allowed: true, used: 2 });
      assert.deepEqual(await at('41'), { allowed: false, used: 2 });
      assert.deepEqual(await at('42'), { allowed: true, used: 1 });
      assert.deepEqual(await at('42'), { allowed: true, used: 2 });
      assert.deepEqual(
        await at('41'),
        { allowed: false, used: 2 },
        'a stale minute is refused, not reset',
      );
      assert.deepEqual(await store.getRateUsage(w, '2026-12-02T10:42'), {
        kakao_search: 2,
      });
      assert.deepEqual(
        await store.getRateUsage(w, '2026-12-02T10:43'),
        {},
        'only the current minute counts',
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: providers and workspaces count separately, and rows go with their workspace`, async () => {
    const { store, exec, cleanup } = open();
    try {
      const a = (await store.createWorkspace('A')).id;
      const b = (await store.createWorkspace('B')).id;
      const minute = '2026-12-02T10:41';
      assert.equal(
        (await store.reserveRate(a, 'kakao_search', minute, 1)).allowed,
        true,
      );
      assert.equal(
        (await store.reserveRate(a, 'naver_search', minute, 1)).allowed,
        true,
      );
      assert.equal(
        (await store.reserveRate(b, 'kakao_search', minute, 1)).allowed,
        true,
      );
      assert.equal(
        (await store.reserveRate(a, 'kakao_search', minute, 1)).allowed,
        false,
      );
      assert.deepEqual(await store.getRateUsage(a, minute), {
        kakao_search: 1,
        naver_search: 1,
      });
      exec('DELETE FROM workspaces WHERE id = ?', a);
      assert.deepEqual(await store.getRateUsage(a, minute), {});
    } finally {
      await cleanup();
    }
  });
  test(`${name}: concurrent reservations never exceed the limit`, async () => {
    const { store, cleanup } = open();
    try {
      const w = (await store.createWorkspace('W')).id;
      const results = await Promise.all(
        Array.from({ length: 15 }, () =>
          store.reserveRate(w, 'google', '2026-12-02T10:41', 10),
        ),
      );
      assert.equal(results.filter((result) => result.allowed).length, 10);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: shared contract for ping, close, names, and ids`, async () => {
    const { store, cleanup } = open();
    try {
      await store.ping();
      assert.equal(typeof store.close, 'function');
      assert.equal((await store.createWorkspace('  Padded  ')).name, 'Padded');
      const longPadded = ` ${'x'.repeat(100)} `;
      assert.equal(
        (await store.createWorkspace(longPadded)).name,
        'x'.repeat(100),
      );
      await assert.rejects(
        () => store.createWorkspace('x'.repeat(101)),
        TypeError,
      );
      await assert.rejects(() => store.createWorkspace(42), TypeError);
      assert.equal(
        (await store.createWorkspace('😀'.repeat(100))).name,
        '😀'.repeat(100),
      );
      await assert.rejects(
        () => store.createWorkspace('😀'.repeat(101)),
        TypeError,
      );
      await assert.rejects(() => store.createWorkspace('a\u0085b'), TypeError);
      await assert.rejects(() => store.signIn('a\u0085@x.com'), TypeError);
      await assert.rejects(() => store.setUserName('u', 'n\u0085'), TypeError);
      assert.equal(await store.getWorkspace(undefined), null);
      assert.equal(await store.getWorkspace('missing'), null);
    } finally {
      await cleanup();
    }
  });
}
test('SQLite close is async and ping fails afterward', async () => {
  const store = openSqliteStore(':memory:');
  await store.close();
  await assert.rejects(() => store.ping());
});
test('migration loader returns sorted, checksummed shared SQL', () => {
  const shared = loadMigrations();
  assert.equal(shared[0].name, '0001_initial.sql');
  assert.match(shared[0].checksum, /^[a-f0-9]{64}$/);
  // No PostgreSQL-specific file exists, so the dialect falls back to shared SQL.
  assert.deepEqual(loadMigrations('postgres'), shared);
});
test('openStore selects an adapter from the environment', async () => {
  assert.equal(await openStore({}), null);
  await assert.rejects(
    () => openStore({ GORI_STORAGE: 'mysql' }),
    /Unsupported GORI_STORAGE: mysql/,
  );
  await assert.rejects(
    () => openStore({ GORI_STORAGE: 'sqlite' }),
    /GORI_SQLITE_PATH/,
  );
  await assert.rejects(
    () => openStore({ GORI_STORAGE: 'sqlite', GORI_SQLITE_PATH: ':memory:' }),
    /GORI_ENCRYPTION_KEYS/,
  );
  await assert.rejects(
    () =>
      openStore({
        GORI_STORAGE: 'sqlite',
        GORI_SQLITE_PATH: ':memory:',
        GORI_ENCRYPTION_KEYS: 'k1:short',
      }),
    /GORI_ENCRYPTION_KEYS entry 1/,
  );
  const store = await openStore({
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: ':memory:',
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  });
  try {
    await store.ping();
    const workspace = await store.createWorkspace('W');
    const saved = await store.addProviderCredentials(
      workspace.id,
      'kakao_search',
      'Main',
      { restApiKey: 'k' },
    );
    assert.deepEqual(
      await store.getProviderCredentials(workspace.id, saved.id),
      { restApiKey: 'k' },
    );
  } finally {
    await store.close();
  }
});
test('SQLite persists across reopen and stores only a token hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gori-storage-'));
  const path = join(dir, 'gori.sqlite');
  let store;
  try {
    store = openSqliteStore(path);
    const workspace = await store.createWorkspace('Persistent');
    const key = await store.createApiKey(workspace.id, 'agent');
    await store.close();
    store = openSqliteStore(path);
    assert.equal((await store.getWorkspace(workspace.id)).name, 'Persistent');
    assert.ok(await store.authenticate(key.token));
    const db = new DatabaseSync(path);
    try {
      const row = db.prepare('SELECT * FROM api_keys').get();
      assert.equal(row.token_hash.length, 64);
      assert.ok(!JSON.stringify(row).includes(key.token));
    } finally {
      db.close();
    }
  } finally {
    await store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const secrets = { clientId: 'a', clientSecret: 'b' };
for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  const fixture = async () =>
    open({ keyRing: await parseKeyRing(`k1:${generateKey()}`) });
  test(`${name}: credentials round-trip, many per provider, renamed and replaced`, async () => {
    const { store, cleanup } = await fixture();
    try {
      const w = await store.createWorkspace('W');
      const first = await store.addProviderCredentials(
        w.id,
        'naver_search',
        ' Main ',
        secrets,
      );
      assert.equal(first.label, 'Main');
      assert.deepEqual(
        await store.getProviderCredentials(w.id, first.id),
        secrets,
      );
      const second = await store.addProviderCredentials(
        w.id,
        'naver_search',
        'Backup',
        { clientId: 'x', clientSecret: 'y' },
      );
      await assert.rejects(
        () =>
          store.addProviderCredentials(w.id, 'naver_search', 'Main', secrets),
        /Label already used/,
      );
      // The same label is fine for another provider.
      await store.addProviderCredentials(w.id, 'kakao_search', 'Main', {
        restApiKey: 'k',
      });
      const updated = await store.updateProviderCredentials(w.id, first.id, {
        secrets: { clientId: 'a', clientSecret: 'c' },
      });
      assert.equal(updated.label, 'Main');
      assert.equal(
        (await store.getProviderCredentials(w.id, first.id)).clientSecret,
        'c',
      );
      await assert.rejects(
        () =>
          store.updateProviderCredentials(w.id, second.id, { label: 'Main' }),
        /Label already used/,
      );
      assert.equal(
        (
          await store.updateProviderCredentials(w.id, second.id, {
            label: 'Spare',
          })
        ).previous_label,
        'Backup',
      );
      assert.equal(
        await store.updateProviderCredentials(w.id, 'missing', { label: 'X' }),
        null,
      );
      // Replacing a key while someone renames it keeps the new name: a secrets-only change never writes the label.
      await Promise.all([
        store.updateProviderCredentials(w.id, second.id, {
          secrets: { clientId: 'x', clientSecret: 'z' },
        }),
        store.updateProviderCredentials(w.id, second.id, { label: 'Renamed' }),
      ]);
      assert.equal(
        (await store.listProviderCredentials(w.id)).find(
          (row) => row.id === second.id,
        ).label,
        'Renamed',
      );
      await store.updateProviderCredentials(w.id, second.id, {
        label: 'Spare',
      });
      const list = await store.listProviderCredentials(w.id);
      // Keys added in the same millisecond tie on created_at and fall back to their random ids, so compare without that order.
      assert.deepEqual(list.map((row) => [row.provider, row.label]).sort(), [
        ['kakao_search', 'Main'],
        ['naver_search', 'Main'],
        ['naver_search', 'Spare'],
      ]);
      assert.equal(list[0].key_id, 'k1');
      assert.ok(
        !JSON.stringify(list).includes('clientSecret') &&
          !JSON.stringify(list).includes('"c"'),
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: credentials are isolated per workspace and deletable`, async () => {
    const { store, cleanup } = await fixture();
    try {
      const a = await store.createWorkspace('A');
      const b = await store.createWorkspace('B');
      const saved = await store.addProviderCredentials(
        a.id,
        'naver_search',
        'Main',
        secrets,
      );
      assert.equal(await store.getProviderCredentials(b.id, saved.id), null);
      assert.equal(
        await store.getProviderCredentials(undefined, saved.id),
        null,
      );
      assert.equal(await store.deleteProviderCredentials(b.id, saved.id), null);
      assert.equal(
        await store.updateProviderCredentials(b.id, saved.id, { label: 'X' }),
        null,
      );
      assert.deepEqual(await store.deleteProviderCredentials(a.id, saved.id), {
        provider: 'naver_search',
        label: 'Main',
      });
      assert.equal(await store.deleteProviderCredentials(a.id, saved.id), null);
      assert.equal(await store.getProviderCredentials(a.id, saved.id), null);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: unknown workspaces, invalid secrets and invalid labels are rejected`, async () => {
    const { store, cleanup } = await fixture();
    try {
      await assert.rejects(() =>
        store.addProviderCredentials(
          'missing',
          'naver_search',
          'Main',
          secrets,
        ),
      );
      const w = await store.createWorkspace('W');
      for (const bad of [[], null, { a: 1 }, { a: '' }, {}]) {
        await assert.rejects(
          () => store.addProviderCredentials(w.id, 'naver_search', 'Main', bad),
          TypeError,
        );
      }
      for (const bad of ['', ' ', 'x'.repeat(101), 'a\nb', null]) {
        await assert.rejects(
          () =>
            store.addProviderCredentials(w.id, 'naver_search', bad, secrets),
          TypeError,
        );
      }
    } finally {
      await cleanup();
    }
  });
  test(`${name}: credential methods require a key ring`, async () => {
    const { store, cleanup } = await open();
    try {
      const w = await store.createWorkspace('W');
      await assert.rejects(
        () =>
          store.addProviderCredentials(w.id, 'naver_search', 'Main', secrets),
        /Encryption keys are not configured/,
      );
      await assert.rejects(
        () => store.getProviderCredentials(w.id, 'any'),
        /Encryption keys are not configured/,
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: rotate re-encrypts only non-primary rows`, async () => {
    const old = `k1:${generateKey()}`;
    const { store, reopen, cleanup } = await open({
      keyRing: await parseKeyRing(old),
    });
    try {
      const a = await store.createWorkspace('A');
      const b = await store.createWorkspace('B');
      await store.addProviderCredentials(a.id, 'naver_search', 'Main', secrets);
      const kakao = await store.addProviderCredentials(
        b.id,
        'kakao_search',
        'Main',
        { restApiKey: 'k' },
      );
      const next = await reopen(
        await parseKeyRing(`k2:${generateKey()},${old}`),
      );
      assert.deepEqual(await next.rotateCredentials(), {
        rotated: 2,
        failed: [],
      });
      assert.deepEqual(
        (await next.listProviderCredentials(a.id)).map((r) => r.key_id),
        ['k2'],
      );
      assert.deepEqual(await next.getProviderCredentials(b.id, kakao.id), {
        restApiKey: 'k',
      });
      assert.deepEqual(await next.rotateCredentials(), {
        rotated: 0,
        failed: [],
      });
    } finally {
      await cleanup();
    }
  });
  test(`${name}: rotate reports undecryptable rows`, async () => {
    const k0 = `k0:${generateKey()}`;
    const k1 = `k1:${generateKey()}`;
    const { store, reopen, cleanup } = await open({
      keyRing: await parseKeyRing(k0),
    });
    try {
      const a = await store.createWorkspace('A');
      const b = await store.createWorkspace('B');
      await store.addProviderCredentials(a.id, 'naver_search', 'Main', secrets);
      const withK1 = await reopen(await parseKeyRing(k1));
      await withK1.addProviderCredentials(b.id, 'kakao_search', 'Main', {
        restApiKey: 'k',
      });
      const next = await reopen(
        await parseKeyRing(`k2:${generateKey()},${k1}`),
      );
      assert.deepEqual(await next.rotateCredentials(), {
        rotated: 1,
        failed: [
          {
            kind: 'credential',
            workspace_id: a.id,
            provider: 'naver_search',
            key_id: 'k0',
          },
        ],
      });
    } finally {
      await cleanup();
    }
  });
  test(`${name}: list methods never return hashes`, async () => {
    const { store, cleanup } = await fixture();
    try {
      const w = await store.createWorkspace('W');
      await store.createApiKey(w.id, 'agent');
      assert.deepEqual(
        (await store.listWorkspaces()).map((x) => x.id),
        [w.id],
      );
      const keys = await store.listApiKeys(w.id);
      assert.deepEqual(Object.keys(keys[0]).sort(), [
        'created_at',
        'expires_at',
        'id',
        'name',
        'revoked_at',
        'scope',
        'token_last4',
      ]);
    } finally {
      await cleanup();
    }
  });
}
test('D1 contract: a ciphertext moved to another row does not decrypt, and rows cascade', async () => {
  const { store, db, cleanup } = d1Fixture({
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  try {
    const a = await store.createWorkspace('A');
    const b = await store.createWorkspace('B');
    await store.addProviderCredentials(a.id, 'naver_search', 'Main', secrets);
    const moved = await store.addProviderCredentials(
      b.id,
      'naver_search',
      'Main',
      secrets,
    );
    db.prepare(
      'UPDATE provider_credentials SET ciphertext = (SELECT ciphertext FROM provider_credentials WHERE workspace_id = ?) WHERE workspace_id = ?',
    ).run(a.id, b.id);
    await assert.rejects(
      () => store.getProviderCredentials(b.id, moved.id),
      CredentialUnavailableError,
    );
    db.prepare('DELETE FROM workspaces').run();
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM provider_credentials').get().n,
      0,
    );
  } finally {
    cleanup();
  }
});

// Usage and audit: fixed rows across two days, two tools, two workspaces, plus one operator row.
const ex = (over = {}) => ({
  principal: 'workspace',
  workspaceId: 'wa',
  apiKeyId: 'k1',
  toolId: 'kakao_search.search_places',
  outcome: 'success',
  errorCode: null,
  httpStatus: 200,
  providerAttempts: 1,
  durationMs: 10,
  startedAt: '2026-11-01T10:00:00.000Z',
  ...over,
});
async function seedUsage(store) {
  await store.recordExecution(ex());
  await store.recordExecution(
    ex({
      outcome: 'error',
      errorCode: 'provider_error',
      httpStatus: 502,
      durationMs: 20,
      startedAt: '2026-11-01T11:00:00.000Z',
    }),
  );
  await store.recordExecution(
    ex({
      workspaceId: 'wb',
      toolId: 'naver_search.search_news',
      durationMs: 30,
      startedAt: '2026-11-02T09:00:00.000Z',
    }),
  );
  await store.recordExecution(
    ex({
      principal: 'operator',
      workspaceId: null,
      apiKeyId: null,
      durationMs: 40,
      startedAt: '2026-11-02T12:00:00.000Z',
    }),
  );
}
for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: recordExecution keeps a caller's id`, async () => {
    const { store, cleanup } = await open();
    try {
      await store.recordExecution(ex({ id: 'ex-1' }));
      await store.recordExecution(ex({ id: 'ex-2' }));
      assert.deepEqual(
        (await store.listExecutions()).map((row) => row.id).sort(),
        ['ex-1', 'ex-2'],
      );
      // Filtering by id finds one call.
      assert.deepEqual(
        (await store.listExecutions({ id: 'ex-1' })).map((row) => row.id),
        ['ex-1'],
      );
      assert.deepEqual(
        await store.listExecutions({ id: 'ex-1', workspaceId: 'other' }),
        [],
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: executions record, list newest first, clamp limit, and filter`, async () => {
    const { store, cleanup } = await open();
    try {
      await seedUsage(store);
      const all = await store.listExecutions();
      assert.equal(all.length, 4);
      assert.deepEqual(
        all.map((r) => r.started_at),
        [...all.map((r) => r.started_at)].sort().reverse(),
      );
      assert.equal(all[0].principal, 'operator');
      assert.equal((await store.listExecutions({ limit: 0 })).length, 1);
      assert.ok((await store.listExecutions({ limit: 5000 })).length <= 1000);
      assert.deepEqual(
        (await store.listExecutions({ workspaceId: null })).map(
          (r) => r.principal,
        ),
        ['operator'],
      );
      assert.equal(
        (await store.listExecutions({ workspaceId: 'wa' })).length,
        2,
      );
      assert.equal(
        (await store.listExecutions({ since: '2026-11-02' })).length,
        2,
      );
      assert.equal(
        (await store.listExecutions({ until: '2026-11-02' })).length,
        2,
      );
      assert.ok(!('query' in all[0]));
    } finally {
      await cleanup();
    }
  });
  test(`${name}: executions record the channel and default it to http`, async () => {
    const { store, cleanup } = await open();
    try {
      await store.recordExecution(
        ex({ startedAt: '2026-11-01T10:00:00.000Z' }),
      );
      await store.recordExecution(
        ex({ channel: 'mcp', startedAt: '2026-11-01T11:00:00.000Z' }),
      );
      assert.deepEqual(
        (await store.listExecutions()).map((r) => r.channel),
        ['mcp', 'http'],
      );
      await assert.rejects(
        () => store.recordExecution(ex({ channel: 'smoke' })),
        { name: 'TypeError', message: 'channel must be http or mcp' },
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: executions record the client, null when missing, capped at 200 characters, and group by it`, async () => {
    const { store, cleanup } = await open();
    try {
      await store.recordExecution(
        ex({
          client: 'Claude-User/1.0',
          startedAt: '2026-11-01T12:00:00.000Z',
        }),
      );
      await store.recordExecution(
        ex({ client: 'x'.repeat(500), startedAt: '2026-11-01T11:00:00.000Z' }),
      );
      await store.recordExecution(
        ex({ client: '', startedAt: '2026-11-01T10:00:00.000Z' }),
      );
      await store.recordExecution(
        ex({ startedAt: '2026-11-01T09:00:00.000Z' }),
      );
      assert.deepEqual(
        (await store.listExecutions()).map((r) => r.client),
        ['Claude-User/1.0', 'x'.repeat(200), null, null],
      );
      assert.deepEqual(
        (await store.summarizeUsage({ groupBy: 'client' })).map((r) => [
          r.key,
          r.count,
        ]),
        [
          ['Claude-User/1.0', 1],
          ['unknown', 2],
          ['x'.repeat(200), 1],
        ],
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: usage summaries by day, tool, outcome and workspace use integers`, async () => {
    const { store, cleanup } = await open();
    try {
      await seedUsage(store);
      const day = await store.summarizeUsage({ groupBy: 'day' });
      assert.deepEqual(day, [
        {
          key: '2026-11-01',
          count: 2,
          success: 1,
          error: 1,
          avg_duration_ms: 15,
        },
        {
          key: '2026-11-02',
          count: 2,
          success: 2,
          error: 0,
          avg_duration_ms: 35,
        },
      ]);
      assert.deepEqual(
        (await store.summarizeUsage({ groupBy: 'tool' })).map((r) => [
          r.key,
          r.count,
        ]),
        [
          ['kakao_search.search_places', 3],
          ['naver_search.search_news', 1],
        ],
      );
      assert.deepEqual(
        (await store.summarizeUsage({ groupBy: 'outcome' })).map((r) => [
          r.key,
          r.count,
        ]),
        [
          ['error', 1],
          ['success', 3],
        ],
      );
      assert.deepEqual(
        (await store.summarizeUsage({ groupBy: 'workspace' })).map(
          (r) => r.key,
        ),
        ['operator', 'wa', 'wb'],
      );
      for (const row of await store.summarizeUsage({ groupBy: 'day' })) {
        for (const field of ['count', 'success', 'error', 'avg_duration_ms'])
          assert.ok(Number.isInteger(row[field]), field);
      }
      assert.equal(
        (await store.summarizeUsage({ groupBy: 'day', workspaceId: 'wa' }))[0]
          .count,
        2,
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: invalid usage events and groupBy are rejected`, async () => {
    const { store, cleanup } = await open();
    try {
      for (const bad of [
        { principal: 'admin' },
        { outcome: 'ok' },
        { httpStatus: '200' },
        { durationMs: 1.5 },
        { toolId: '' },
      ]) {
        await assert.rejects(() => store.recordExecution(ex(bad)), TypeError);
      }
      await assert.rejects(
        () => store.summarizeUsage({ groupBy: 'hour' }),
        TypeError,
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: audit events round-trip details and pageing filters`, async () => {
    const { store, cleanup } = await open();
    try {
      await store.recordAuditEvent({
        workspaceId: 'wa',
        action: 'api_key.create',
        targetId: 'k1',
        actor: 'cli:test',
        details: { name: 'agent' },
      });
      await store.recordAuditEvent({
        workspaceId: null,
        action: 'credential.rotate',
        targetId: null,
        actor: 'cli:test',
        details: null,
      });
      const events = await store.listAuditEvents();
      assert.equal(events.length, 2);
      assert.deepEqual(
        events.find((e) => e.action === 'api_key.create').details,
        { name: 'agent' },
      );
      assert.equal(
        events.find((e) => e.action === 'credential.rotate').details,
        null,
      );
      assert.equal(
        (await store.listAuditEvents({ workspaceId: 'wa' })).length,
        1,
      );
      assert.equal(
        (await store.listAuditEvents({ workspaceId: null })).length,
        1,
      );
      assert.equal((await store.listAuditEvents({ limit: 1 })).length, 1);
      await assert.rejects(
        () => store.recordAuditEvent({ action: 'x', actor: '' }),
        TypeError,
      );
    } finally {
      await cleanup();
    }
  });
  test(`${name}: prune deletes only older executions`, async () => {
    const { store, cleanup } = await open();
    try {
      await seedUsage(store);
      await store.recordAuditEvent({
        workspaceId: null,
        action: 'credential.rotate',
        targetId: null,
        actor: 'a',
        details: null,
      });
      assert.equal(await store.pruneExecutions('2026-11-02'), 2);
      assert.equal((await store.listExecutions()).length, 2);
      assert.equal((await store.listAuditEvents()).length, 1);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: prune deletes only audit events older than the cutoff`, async () => {
    const { store, cleanup } = await open();
    try {
      await seedUsage(store);
      await store.recordAuditEvent({
        workspaceId: 'wa',
        action: 'workspace.create',
        targetId: 'wa',
        actor: 'a',
        details: null,
      });
      await store.recordAuditEvent({
        workspaceId: null,
        action: 'credential.rotate',
        targetId: null,
        actor: 'a',
        details: null,
      });
      assert.equal(await store.pruneAuditEvents('2000-01-01'), 0);
      assert.equal((await store.listAuditEvents()).length, 2);
      assert.equal(
        await store.pruneAuditEvents(
          new Date(Date.now() + 60000).toISOString(),
        ),
        2,
      );
      assert.equal((await store.listAuditEvents()).length, 0);
      assert.equal((await store.listExecutions()).length, 4);
      await assert.rejects(() => store.pruneAuditEvents(''), TypeError);
    } finally {
      await cleanup();
    }
  });
}

// Cursor pagination: newest first, keyset on (timestamp, id).
async function pages(read, column) {
  const seen = [];
  let cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const rows = await read(cursor);
    if (!rows.length) break;
    seen.push(...rows);
    cursor = { t: rows.at(-1)[column], id: rows.at(-1).id };
  }
  return seen;
}
for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: listWorkspaces pages newest first without gaps or repeats`, async () => {
    const { store, cleanup } = await open();
    try {
      const created = [];
      for (let i = 0; i < 7; i += 1)
        created.push((await store.createWorkspace(`W${i}`)).id);
      const all = await store.listWorkspaces({ limit: 100 });
      assert.deepEqual(all.map((w) => w.id).sort(), [...created].sort());
      assert.deepEqual(
        all.map((w) => w.created_at),
        [...all.map((w) => w.created_at)].sort().reverse(),
      );
      const paged = await pages(
        (cursor) => store.listWorkspaces({ limit: 2, cursor }),
        'created_at',
      );
      assert.deepEqual(
        paged.map((w) => w.id),
        all.map((w) => w.id),
      );
      assert.equal((await store.listWorkspaces()).length, 7);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: listExecutions and listAuditEvents honour a cursor with the other filters`, async () => {
    const { store, cleanup } = await open();
    try {
      await seedUsage(store);
      await store.recordExecution(
        ex({ startedAt: '2026-11-02T12:00:00.000Z' }),
      ); // same timestamp as the operator row
      const all = await store.listExecutions({ limit: 100 });
      assert.equal(all.length, 5);
      const paged = await pages(
        (cursor) => store.listExecutions({ limit: 2, cursor }),
        'started_at',
      );
      assert.deepEqual(
        paged.map((r) => r.id),
        all.map((r) => r.id),
      );
      const scoped = await pages(
        (cursor) =>
          store.listExecutions({ limit: 1, cursor, workspaceId: 'wa' }),
        'started_at',
      );
      assert.deepEqual(
        scoped.map((r) => r.workspace_id),
        ['wa', 'wa', 'wa'],
      );
      for (let i = 0; i < 5; i += 1)
        await store.recordAuditEvent({
          workspaceId: 'wa',
          action: 'api_key.create',
          targetId: `k${i}`,
          actor: 'a',
          details: null,
        });
      const events = await store.listAuditEvents({ limit: 100 });
      const pagedEvents = await pages(
        (cursor) => store.listAuditEvents({ limit: 2, cursor }),
        'created_at',
      );
      assert.deepEqual(
        pagedEvents.map((e) => e.id),
        events.map((e) => e.id),
      );
    } finally {
      await cleanup();
    }
  });
}
test('D1 contract: rows with identical timestamps are ordered and paged by id', async () => {
  const { store, db, cleanup } = d1Fixture();
  try {
    for (const id of ['a', 'b', 'c', 'd'])
      db.prepare(
        "INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')",
      ).run(id, id);
    const paged = await pages(
      (cursor) => store.listWorkspaces({ limit: 1, cursor }),
      'created_at',
    );
    assert.deepEqual(
      paged.map((w) => w.id),
      ['d', 'c', 'b', 'a'],
    );
  } finally {
    cleanup();
  }
});

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: monthly call counter reserves atomically, releases, and resets per period`, async () => {
    const { store, cleanup } = open();
    try {
      const ws = await store.createWorkspace('A');
      assert.deepEqual(await store.reserveCall(ws.id, '2026-12', 2), {
        allowed: true,
        used: 1,
      });
      assert.deepEqual(await store.reserveCall(ws.id, '2026-12', 2), {
        allowed: true,
        used: 2,
      });
      assert.deepEqual(await store.reserveCall(ws.id, '2026-12', 2), {
        allowed: false,
        used: 2,
      });
      assert.equal(await store.getCallUsage(ws.id, '2026-12'), 2);
      assert.equal(
        await store.getCallUsage(ws.id, '2027-01'),
        0,
        'a new period starts at zero',
      );
      assert.deepEqual(await store.reserveCall(ws.id, '2027-01', 2), {
        allowed: true,
        used: 1,
      });
      await store.releaseCall(ws.id, '2026-12');
      assert.equal(await store.getCallUsage(ws.id, '2026-12'), 1);
      await store.releaseCall(ws.id, '2026-12');
      await store.releaseCall(ws.id, '2026-12');
      assert.equal(
        await store.getCallUsage(ws.id, '2026-12'),
        0,
        'release never goes below zero',
      );
      await store.releaseCall(ws.id, '2030-01');
      assert.equal(await store.getCallUsage(ws.id, '2030-01'), 0);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: a limit of zero refuses without writing, and parallel reservations never exceed the limit`, async () => {
    const { store, cleanup } = open();
    try {
      const ws = await store.createWorkspace('A');
      assert.deepEqual(await store.reserveCall(ws.id, '2026-12', 0), {
        allowed: false,
        used: 0,
      });
      assert.equal(await store.getCallUsage(ws.id, '2026-12'), 0);
      const results = await Promise.all(
        Array.from({ length: 12 }, () =>
          store.reserveCall(ws.id, '2026-12', 7),
        ),
      );
      assert.equal(results.filter((r) => r.allowed).length, 7);
      assert.equal(await store.getCallUsage(ws.id, '2026-12'), 7);
    } finally {
      await cleanup();
    }
  });
  test(`${name}: monthly call limit is stored on the workspace and returned by getWorkspace and authenticate`, async () => {
    const { store, cleanup } = open();
    try {
      const ws = await store.createWorkspace('A');
      const key = await store.createApiKey(ws.id, 'agent');
      assert.equal((await store.getWorkspace(ws.id)).monthly_call_limit, null);
      assert.deepEqual(await store.setMonthlyCallLimit(ws.id, 100), {
        previous: null,
        limit: 100,
      });
      assert.equal((await store.getWorkspace(ws.id)).monthly_call_limit, 100);
      assert.equal(
        (await store.authenticate(key.token)).monthly_call_limit,
        100,
      );
      assert.deepEqual(await store.setMonthlyCallLimit(ws.id, 0), {
        previous: 100,
        limit: 0,
      });
      assert.deepEqual(await store.setMonthlyCallLimit(ws.id, null), {
        previous: 0,
        limit: null,
      });
      assert.equal(
        (await store.authenticate(key.token)).monthly_call_limit,
        null,
      );
      for (const bad of [-1, 1.5, '5', undefined, NaN]) {
        await assert.rejects(() => store.setMonthlyCallLimit(ws.id, bad), {
          name: 'TypeError',
          message: 'monthly call limit must be a non-negative integer or null',
        });
      }
    } finally {
      await cleanup();
    }
  });
}
test('D1 contract: deleting a workspace deletes its usage counters', async () => {
  const { store, db, cleanup } = d1Fixture();
  try {
    const ws = await store.createWorkspace('A');
    await store.reserveCall(ws.id, '2026-12', 5);
    db.prepare('DELETE FROM workspaces WHERE id = ?').run(ws.id);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM workspace_usage').get().n,
      0,
    );
  } finally {
    cleanup();
  }
});
test('setMonthlyCallLimit rejects a value above the PostgreSQL integer maximum', async () => {
  const { store, cleanup } = sqliteFixture();
  try {
    const ws = await store.createWorkspace('A');
    await assert.rejects(
      () => store.setMonthlyCallLimit(ws.id, 2147483648),
      TypeError,
    );
    assert.deepEqual(await store.setMonthlyCallLimit(ws.id, 2147483647), {
      previous: null,
      limit: 2147483647,
    });
  } finally {
    await cleanup();
  }
});
