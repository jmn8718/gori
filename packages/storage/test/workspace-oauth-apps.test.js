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
  const dir = mkdtempSync(join(tmpdir(), 'gori-wsapps-'));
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

const TOKENS = {
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: '2030-01-01T00:00:00.000Z',
};
const connect = (store, workspaceId, account, oauthApp, oauthClientId) =>
  store.upsertConnection({
    workspaceId,
    provider: 'google',
    integration: 'gmail',
    label: account,
    accountRef: account,
    scopes: ['openid'],
    tokens: TOKENS,
    oauthApp,
    oauthClientId,
  });
const statusOf = async (store, workspaceId, id) => {
  const row = await store.getConnectionSummary(workspaceId, id);
  return [row.status, row.status_reason];
};

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: a workspace app round trips and is never listed with its secret`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await assert.rejects(
        () =>
          store.setWorkspaceOAuthApp(w.id, 'google', {
            clientId: 'c1',
            scopes: ['openid'],
          }),
        TypeError,
      );
      assert.deepEqual(
        await store.setWorkspaceOAuthApp(w.id, 'google', {
          clientId: 'c1',
          clientSecret: 'S3CRET',
          scopes: ['openid', 'email'],
        }),
        { previous: null, reconnect: 0, expired: [] },
      );
      assert.deepEqual(await store.getWorkspaceOAuthApp(w.id, 'google'), {
        provider: 'google',
        clientId: 'c1',
        clientSecret: 'S3CRET',
        scopes: ['openid', 'email'],
      });
      const listed = await store.listWorkspaceOAuthApps(w.id);
      assert.deepEqual(
        listed.map(({ provider, client_id, scopes, connections }) => ({
          provider,
          client_id,
          scopes,
          connections,
        })),
        [
          {
            provider: 'google',
            client_id: 'c1',
            scopes: ['openid', 'email'],
            connections: 0,
          },
        ],
      );
      assert.ok(!JSON.stringify(listed).includes('S3CRET'));
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c1',
        scopes: ['openid'],
      });
      assert.equal(
        (await store.getWorkspaceOAuthApp(w.id, 'google')).clientSecret,
        'S3CRET',
        'an omitted secret keeps the stored one',
      );
      assert.equal(await store.getWorkspaceOAuthApp(w.id, 'kakao'), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: changing the client id marks that app's connections, not the Gori app's`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c1',
        clientSecret: 's',
        scopes: ['openid'],
      });
      const a = await connect(store, w.id, 'a@x', 'workspace', 'c1');
      const b = await connect(store, w.id, 'b@x', 'workspace', 'c1');
      const p = await connect(store, w.id, 'p@x', 'platform', 'gori');
      assert.equal(
        (await store.listWorkspaceOAuthApps(w.id))[0].connections,
        2,
      );
      const changedApp = await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c2',
        clientSecret: 's2',
        scopes: ['openid'],
      });
      assert.deepEqual(
        { ...changedApp, expired: changedApp.expired.toSorted() },
        {
          previous: { client_id: 'c1' },
          reconnect: 2,
          expired: [a.id, b.id].sort(),
        },
      );
      assert.deepEqual(await statusOf(store, w.id, a.id), [
        'needs_reauth',
        'oauth_app_changed',
      ]);
      assert.deepEqual(await statusOf(store, w.id, b.id), [
        'needs_reauth',
        'oauth_app_changed',
      ]);
      assert.deepEqual(await statusOf(store, w.id, p.id), ['active', null]);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: saving the same client id marks nothing`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c1',
        clientSecret: 's',
        scopes: ['openid'],
      });
      const a = await connect(store, w.id, 'a@x', 'workspace', 'c1');
      assert.deepEqual(
        await store.setWorkspaceOAuthApp(w.id, 'google', {
          clientId: 'c1',
          clientSecret: 'new',
          scopes: ['openid', 'email'],
        }),
        { previous: { client_id: 'c1' }, reconnect: 0, expired: [] },
      );
      assert.deepEqual(await statusOf(store, w.id, a.id), ['active', null]);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: deleting a workspace app marks its connections and reports how many`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c1',
        clientSecret: 's',
        scopes: ['openid'],
      });
      const a = await connect(store, w.id, 'a@x', 'workspace', 'c1');
      const p = await connect(store, w.id, 'p@x', 'platform', 'gori');
      assert.deepEqual(await store.deleteWorkspaceOAuthApp(w.id, 'google'), {
        reconnect: 1,
        expired: [a.id],
      });
      assert.equal(await store.deleteWorkspaceOAuthApp(w.id, 'google'), null);
      assert.equal(await store.getWorkspaceOAuthApp(w.id, 'google'), null);
      assert.deepEqual(await statusOf(store, w.id, p.id), ['active', null]);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: reconnecting the same account records the new app`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      const first = await connect(store, w.id, 'a@x', 'platform', 'gori');
      const again = await connect(store, w.id, 'a@x', 'workspace', 'c1');
      assert.equal(again.id, first.id);
      const row = await store.getConnection(w.id, first.id);
      assert.deepEqual(
        [row.oauth_app, row.oauth_client_id],
        ['workspace', 'c1'],
      );
      await store.markConnectionAppChanged(w.id, first.id);
      assert.deepEqual(await statusOf(store, w.id, first.id), [
        'needs_reauth',
        'oauth_app_changed',
      ]);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: states and pending connections carry the app`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      const expiresAt = new Date(Date.now() + 60000).toISOString();
      const { id } = await store.createPendingConnection({
        workspaceId: w.id,
        userId: '',
        provider: 'google',
        integration: 'gmail',
        requestedLabel: null,
        expiresAt,
        oauthApp: 'workspace',
        oauthClientId: 'c1',
      });
      const summary = await store.getConnectionSummary(w.id, id);
      assert.deepEqual(
        [summary.oauth_app, summary.oauth_client_id],
        ['workspace', 'c1'],
      );
      await store.createOAuthState({
        stateHash: 'h1',
        workspaceId: w.id,
        provider: 'google',
        label: '',
        verifier: 'v',
        expiresAt,
        connectionId: id,
        oauthApp: 'workspace',
        oauthClientId: 'c1',
      });
      const state = await store.consumeOAuthState(
        'h1',
        new Date().toISOString(),
      );
      assert.deepEqual(
        [state.oauthApp, state.oauthClientId],
        ['workspace', 'c1'],
      );
      await store.createOAuthState({
        stateHash: 'h2',
        workspaceId: w.id,
        provider: 'google',
        label: '',
        verifier: 'v',
        expiresAt,
      });
      const old = await store.consumeOAuthState('h2', new Date().toISOString());
      assert.deepEqual([old.oauthApp, old.oauthClientId], [null, null]);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: deleting a workspace drops its app`, async () => {
    const { store, exec, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c1',
        clientSecret: 's',
        scopes: ['openid'],
      });
      exec('DELETE FROM workspaces WHERE id = ?', w.id);
      assert.equal(await store.getWorkspaceOAuthApp(w.id, 'google'), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: rotateCredentials re-encrypts workspace apps and reports ones it cannot read`, async () => {
    const k0 = `k0:${generateKey()}`;
    const k1 = `k1:${generateKey()}`;
    const fx = open({ keyRing: await parseKeyRing(k0) });
    try {
      const w = await fx.store.createWorkspace('Acme');
      await fx.store.setWorkspaceOAuthApp(w.id, 'google', {
        clientId: 'c1',
        clientSecret: 's',
        scopes: ['openid'],
      });
      const withK1 = await fx.reopen(await parseKeyRing(`${k1},${k0}`));
      assert.deepEqual(await withK1.rotateCredentials(), {
        rotated: 1,
        failed: [],
      });
      assert.equal(
        (await withK1.getWorkspaceOAuthApp(w.id, 'google')).clientSecret,
        's',
      );
      const w2 = await withK1.createWorkspace('Beta');
      await (
        await fx.reopen(await parseKeyRing(k0))
      ).setWorkspaceOAuthApp(w2.id, 'google', {
        clientId: 'c9',
        clientSecret: 's',
        scopes: ['openid'],
      });
      const next = await fx.reopen(
        await parseKeyRing(`k2:${generateKey()},${k1}`),
      );
      assert.deepEqual(await next.rotateCredentials(), {
        rotated: 1,
        failed: [
          {
            kind: 'workspace_oauth_app',
            workspace_id: w2.id,
            provider: 'google',
            key_id: 'k0',
          },
        ],
      });
    } finally {
      await fx.cleanup();
    }
  });
}
