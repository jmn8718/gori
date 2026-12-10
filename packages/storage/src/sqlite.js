import { DatabaseSync } from 'node:sqlite';
import { createStore } from './index.js';
import { isPending, loadMigrations } from './migrations.js';

export function openSqliteStore(path, { keyRing, extend, migrations } = {}) {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      // NORMAL in WAL cannot corrupt the database; a power cut may lose the last commits. FULL fsyncs every write on the event loop.
      'PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;',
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
    // Prepared once per SQL text: the store's SQL is a fixed set of strings, so this stays small.
    const statements = new Map();
    const prepared = (sql) => {
      let statement = statements.get(sql);
      if (!statement) statements.set(sql, (statement = db.prepare(sql)));
      return statement;
    };
    return createStore(
      {
        run: async (sql, values) => prepared(sql).run(...values),
        first: async (sql, values) => prepared(sql).get(...values) ?? null,
        all: async (sql, values) => prepared(sql).all(...values),
        close: async () => db.close(),
      },
      { keyRing, extend },
    );
  } catch (error) {
    db.close();
    throw error;
  }
}
