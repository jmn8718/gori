import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { d1Binding } from './d1-double.js';

function d1Fixture() {
  const binding = d1Binding();
  return {
    store: createD1Store(binding),
    exec: (sql, ...values) => binding.db.prepare(sql).run(...values),
    cleanup: () => binding.db.close(),
  };
}
function sqliteFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gori-idem-'));
  const path = join(dir, 'gori.sqlite');
  const store = openSqliteStore(path);
  return {
    store,
    exec: (sql, ...values) => {
      const db = new DatabaseSync(path);
      try {
        return db.prepare(sql).run(...values);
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
const claim = (w, key, fingerprint = 'f1') => ({
  workspaceId: w,
  key,
  fingerprint,
  toolId: 'gmail.send',
});

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: a key is claimed once`, async () => {
    const { store, cleanup } = open();
    try {
      const w = await store.createWorkspace('Acme');
      assert.deepEqual(await store.claimIdempotencyKey(claim(w.id, 'k1')), {
        claimed: true,
      });
      const second = await store.claimIdempotencyKey(claim(w.id, 'k1', 'f2'));
      assert.equal(second.claimed, false);
      assert.equal(second.existing.fingerprint, 'f1');
      assert.equal(second.existing.toolId, 'gmail.send');
      assert.equal(second.existing.finishedAt, null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: finish records the outcome and a finished key stays`, async () => {
    const { store, cleanup } = open();
    try {
      const w = await store.createWorkspace('Acme');
      await store.claimIdempotencyKey(claim(w.id, 'k1'));
      await store.finishIdempotencyKey(w.id, 'k1', {
        executionId: 'e1',
        httpStatus: 502,
        errorCode: 'provider_error',
      });
      const row = await store.getIdempotencyKey(w.id, 'k1');
      assert.equal(row.executionId, 'e1');
      assert.equal(row.httpStatus, 502);
      assert.equal(row.errorCode, 'provider_error');
      assert.ok(row.finishedAt);
      await store.finishIdempotencyKey(w.id, 'k1', {
        executionId: 'e2',
        httpStatus: 200,
        errorCode: null,
      });
      assert.equal(
        (await store.getIdempotencyKey(w.id, 'k1')).executionId,
        'e1',
        'a finished key is not overwritten',
      );
      await store.releaseIdempotencyKey(w.id, 'k1');
      assert.equal(
        (await store.getIdempotencyKey(w.id, 'k1')).executionId,
        'e1',
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: release frees an unfinished claim`, async () => {
    const { store, cleanup } = open();
    try {
      const w = await store.createWorkspace('Acme');
      await store.claimIdempotencyKey(claim(w.id, 'k1'));
      await store.releaseIdempotencyKey(w.id, 'k1');
      assert.deepEqual(await store.claimIdempotencyKey(claim(w.id, 'k1')), {
        claimed: true,
      });
    } finally {
      await cleanup();
    }
  });

  test(`${name}: keys are scoped to their workspace`, async () => {
    const { store, cleanup } = open();
    try {
      const a = await store.createWorkspace('A');
      const b = await store.createWorkspace('B');
      assert.deepEqual(await store.claimIdempotencyKey(claim(a.id, 'k1')), {
        claimed: true,
      });
      assert.deepEqual(await store.claimIdempotencyKey(claim(b.id, 'k1')), {
        claimed: true,
      });
      assert.equal(await store.getIdempotencyKey(b.id, 'other'), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a key older than 24 hours is absent and can be claimed again`, async () => {
    const { store, exec, cleanup } = open();
    try {
      const w = await store.createWorkspace('Acme');
      const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
      exec(
        "INSERT INTO idempotency_keys (workspace_id, key, fingerprint, tool_id, created_at) VALUES (?, 'k1', 'old', 't', ?)",
        w.id,
        old,
      );
      assert.equal(await store.getIdempotencyKey(w.id, 'k1'), null);
      assert.deepEqual(
        await store.claimIdempotencyKey(claim(w.id, 'k1', 'new')),
        { claimed: true },
      );
      assert.equal(
        (await store.getIdempotencyKey(w.id, 'k1')).fingerprint,
        'new',
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: deleting the workspace deletes its keys`, async () => {
    const { store, exec, cleanup } = open();
    try {
      const w = await store.createWorkspace('Acme');
      await store.claimIdempotencyKey(claim(w.id, 'k1'));
      exec('DELETE FROM workspaces WHERE id = ?', w.id);
      assert.equal(await store.getIdempotencyKey(w.id, 'k1'), null);
      assert.equal((await store.listExecutions()).length, 0);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: usage summaries do not count replays as calls`, async () => {
    const { store, cleanup } = open();
    try {
      const base = {
        principal: 'workspace',
        toolId: 'gmail.send',
        startedAt: '2026-12-08T00:00:00.000Z',
        httpStatus: 200,
        providerAttempts: 1,
        durationMs: 5,
      };
      await store.recordExecution({ ...base, outcome: 'success' });
      await store.recordExecution({
        ...base,
        outcome: 'success',
        errorCode: 'idempotent_replay',
      });
      const rows = await store.summarizeUsage({ groupBy: 'tool' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].count, 1);
      assert.equal((await store.listExecutions()).length, 2);
    } finally {
      await cleanup();
    }
  });
}
