// D1 API double backed by real in-memory SQLite with every migration applied (test-only; never a live D1 runtime).
// `migrations` are an extension's extra folders, applied after core's as Wrangler would apply an assembled folder.
// `db` wraps a database the caller already migrated (to test a migration on existing rows); no migration is applied to it.
// `binding.db` is the SQLite database behind it; set `binding.broken = true` to make every query fail as if D1 were down.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { loadMigrations } from '../src/migrations.js';

export function d1Binding({ migrations, db: given } = {}) {
  const db = given ?? new DatabaseSync(':memory:');
  if (!given) {
    db.exec('PRAGMA foreign_keys = ON');
    for (const migration of loadMigrations(undefined, migrations))
      db.exec(migration.sql);
  }
  const binding = {
    db,
    broken: false,
    withSession(mode) {
      assert.equal(mode, 'first-primary');
      return this;
    },
    prepare(sql) {
      if (binding.broken) throw new Error('D1_ERROR: unavailable');
      return {
        bind: (...args) => ({
          run: async () => ({
            meta: { changes: db.prepare(sql).run(...args).changes },
          }),
          first: async () => db.prepare(sql).get(...args) ?? null,
          all: async () => ({ results: db.prepare(sql).all(...args) }),
        }),
      };
    },
  };
  return binding;
}
