import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { generateKey, parseKeyRing } from '../src/crypto.js';
import { d1Binding } from './d1-double.js';

function d1Fixture({ keyRing } = {}) {
  const binding = d1Binding();
  const { db } = binding;
  return {
    store: createD1Store(binding, { keyRing }),
    exec: (sql, ...args) => db.prepare(sql).run(...args),
    reopen: async (ring) => createD1Store(binding, { keyRing: ring }),
    cleanup: () => db.close(),
  };
}
function sqliteFixture({ keyRing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-integrations-'));
  const path = join(dir, 'gori.sqlite');
  let store = openSqliteStore(path, { keyRing });
  return {
    get store() {
      return store;
    },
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
}
const ring = async () => parseKeyRing(`k1:${generateKey()}`);

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: a fresh database has no platform keys`, async () => {
    const { store, cleanup } = open();
    try {
      assert.deepEqual(await store.listIntegrations(), []);
      assert.equal(
        store.allowedIntegrations,
        undefined,
        'access comes from gori.config.js, not the store',
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: platform credentials round trip and never appear in listings`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const saved = await store.setPlatformCredentials('kakao_search', {
        restApiKey: 'PLATFORM-SECRET',
      });
      assert.equal(saved.provider, 'kakao_search');
      assert.deepEqual(await store.getPlatformCredentials('kakao_search'), {
        restApiKey: 'PLATFORM-SECRET',
      });
      const list = await store.listIntegrations();
      assert.deepEqual(
        [list[0].provider, list[0].platform_configured],
        ['kakao_search', true],
      );
      assert.ok(!JSON.stringify(list).includes('PLATFORM-SECRET'));
      assert.equal(await store.deletePlatformCredentials('kakao_search'), true);
      assert.equal(
        await store.deletePlatformCredentials('kakao_search'),
        false,
      );
      assert.equal(await store.getPlatformCredentials('kakao_search'), null);
      assert.equal(
        (await store.listIntegrations())[0].platform_configured,
        false,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: resolveCredentials follows the key source`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      assert.equal(await store.resolveCredentials(w.id, 'kakao_search'), null);
      await store.setPlatformCredentials('kakao_search', {
        restApiKey: 'platform',
      });
      assert.deepEqual(await store.resolveCredentials(w.id, 'kakao_search'), {
        secrets: { restApiKey: 'platform' },
      });
      const own = await store.addProviderCredentials(
        w.id,
        'kakao_search',
        'Main',
        { restApiKey: 'own' },
      );
      assert.deepEqual(await store.resolveCredentials(w.id, 'kakao_search'), {
        secrets: { restApiKey: 'own' },
      });
      assert.deepEqual(
        await store.setWorkspaceKeySource(w.id, 'kakao_search', 'platform'),
        { previous: null, key_source: 'platform' },
      );
      assert.deepEqual(await store.resolveCredentials(w.id, 'kakao_search'), {
        secrets: { restApiKey: 'platform' },
      });
      assert.deepEqual(
        await store.resolveCredentials(w.id, 'kakao_search', 'Main'),
        { error: 'connection_not_found' },
        'a name never reaches past a platform pin',
      );
      await store.deletePlatformCredentials('kakao_search');
      assert.equal(
        await store.resolveCredentials(w.id, 'kakao_search'),
        null,
        'platform with no platform key never falls back to the own key',
      );
      await store.setWorkspaceKeySource(w.id, 'kakao_search', 'own');
      assert.deepEqual(await store.resolveCredentials(w.id, 'kakao_search'), {
        secrets: { restApiKey: 'own' },
      });
      await store.deleteProviderCredentials(w.id, own.id);
      await store.setPlatformCredentials('kakao_search', {
        restApiKey: 'platform',
      });
      assert.equal(
        await store.resolveCredentials(w.id, 'kakao_search'),
        null,
        'own with no own key never falls back to the platform key',
      );
      assert.deepEqual(await store.listWorkspaceIntegrations(w.id), [
        { provider: 'kakao_search', key_source: 'own' },
      ]);
      assert.deepEqual(
        await store.setWorkspaceKeySource(w.id, 'kakao_search', null),
        { previous: 'own', key_source: null },
      );
      assert.deepEqual(await store.listWorkspaceIntegrations(w.id), []);
      await assert.rejects(
        () => store.setWorkspaceKeySource(w.id, 'kakao_search', 'other'),
        TypeError,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: credentialRef names the key a call would use`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      assert.equal(await store.credentialRef(w.id, 'kakao_search'), null);
      await store.setPlatformCredentials('kakao_search', {
        restApiKey: 'platform',
      });
      assert.deepEqual(await store.credentialRef(w.id, 'kakao_search'), {
        id: 'platform',
      });
      const main = await store.addProviderCredentials(
        w.id,
        'kakao_search',
        'Main',
        { restApiKey: 'own' },
      );
      assert.deepEqual(await store.credentialRef(w.id, 'kakao_search'), {
        id: main.id,
      });
      const second = await store.addProviderCredentials(
        w.id,
        'kakao_search',
        'Second',
        { restApiKey: 'two' },
      );
      assert.deepEqual(
        await store.credentialRef(w.id, 'kakao_search', 'Second'),
        { id: second.id },
      );
      assert.equal(
        (await store.credentialRef(w.id, 'kakao_search')).error,
        'connection_required',
      );
      assert.deepEqual(
        await store.credentialRef(w.id, 'kakao_search', 'Nope'),
        { error: 'connection_not_found' },
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: with several own keys a call names one by label or id`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await store.setPlatformCredentials('kakao_search', {
        restApiKey: 'platform',
      });
      await store.addProviderCredentials(w.id, 'kakao_search', 'Team B', {
        restApiKey: 'b',
      });
      const a = await store.addProviderCredentials(
        w.id,
        'kakao_search',
        'Team A',
        { restApiKey: 'a' },
      );
      assert.deepEqual(await store.resolveCredentials(w.id, 'kakao_search'), {
        error: 'connection_required',
        connections: ['Team A', 'Team B'],
      });
      assert.deepEqual(
        await store.resolveCredentials(w.id, 'kakao_search', 'Team B'),
        { secrets: { restApiKey: 'b' } },
      );
      assert.deepEqual(
        await store.resolveCredentials(w.id, 'kakao_search', a.id),
        { secrets: { restApiKey: 'a' } },
      );
      assert.deepEqual(
        await store.resolveCredentials(w.id, 'kakao_search', 'Team C'),
        { error: 'connection_not_found' },
      );
      assert.deepEqual(
        await store.resolveCredentials(w.id, 'naver_search', 'Team A'),
        { error: 'connection_not_found' },
        'labels are per provider',
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: rotateCredentials re-encrypts platform keys and reports ones it cannot read`, async () => {
    const k0 = `k0:${generateKey()}`;
    const k1 = `k1:${generateKey()}`;
    const fx = open({ keyRing: await parseKeyRing(k0) });
    try {
      await fx.store.setPlatformCredentials('naver_search', {
        clientId: 'a',
        clientSecret: 'b',
      });
      const withK1 = await fx.reopen(await parseKeyRing(`${k1},${k0}`));
      assert.deepEqual(await withK1.rotateCredentials(), {
        rotated: 1,
        failed: [],
      });
      assert.deepEqual(await withK1.getPlatformCredentials('naver_search'), {
        clientId: 'a',
        clientSecret: 'b',
      });
      await (
        await fx.reopen(await parseKeyRing(k0))
      ).setPlatformCredentials('kakao_search', { restApiKey: 'k' });
      const next = await fx.reopen(
        await parseKeyRing(`k2:${generateKey()},${k1}`),
      );
      assert.deepEqual(await next.rotateCredentials(), {
        rotated: 1,
        failed: [
          {
            kind: 'platform_credential',
            workspace_id: null,
            provider: 'kakao_search',
            key_id: 'k0',
          },
        ],
      });
    } finally {
      await fx.cleanup();
    }
  });
}
