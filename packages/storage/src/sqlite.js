import { DatabaseSync } from 'node:sqlite';
import { createStore } from './index.js';
import { isPending, loadMigrations } from './migrations.js';

export function openSqliteStore(path, { keyRing, extend, migrations } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      'PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;',
    );
    db.exec(
      'CREATE TABLE IF NOT EXISTS gori_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL)',
    );
    for (const migration of loadMigrations(undefined, migrations)) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = db
          .prepare('SELECT checksum FROM gori_migrations WHERE name = ?')
          .get(migration.name);
        if (isPending(migration, previous?.checksum)) {
          db.exec(migration.sql);
          db.prepare(
            'INSERT INTO gori_migrations (name, checksum) VALUES (?, ?)',
          ).run(migration.name, migration.checksum);
        }
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* keep the original failure */
        }
        throw error;
      }
    }
    return createStore(
      {
        run: async (sql, values) => db.prepare(sql).run(...values),
        first: async (sql, values) => db.prepare(sql).get(...values) ?? null,
        all: async (sql, values) => db.prepare(sql).all(...values),
        close: async () => db.close(),
      },
      { keyRing, extend },
    );
  } catch (error) {
    db.close();
    throw error;
  }
}
