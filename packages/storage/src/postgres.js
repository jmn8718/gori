import { createStore } from './index.js';
import { isPending, loadMigrations } from './migrations.js';

// Only repository-owned SQL from createStore is translated; user values stay bound.
export function createPostgresStore(pool, { keyRing, extend } = {}) {
  const query = (sql, values) => {
    let index = 0;
    return pool.query(
      sql.replace(/\?/g, () => `$${++index}`),
      values,
    );
  };
  return createStore(
    {
      run: query,
      first: async (sql, values) => (await query(sql, values)).rows[0] ?? null,
      all: async (sql, values) => (await query(sql, values)).rows,
      // Two instances claiming webhooks at once take different rows instead of waiting on, then losing, the same ones.
      skipLocked: ' FOR UPDATE SKIP LOCKED',
      ping: async () => {
        await pool.query('SELECT 1');
      },
      close: () => pool.end(),
    },
    { keyRing, extend },
  );
}

export async function migratePostgres(pool, { migrations } = {}) {
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN');
    // Serialize schema initialization across simultaneous application starts.
    await client.query('SELECT pg_advisory_xact_lock(739204810)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS gori_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL)',
    );
    for (const migration of loadMigrations('postgres', migrations)) {
      const { rows } = await client.query(
        'SELECT checksum FROM gori_migrations WHERE name = $1',
        [migration.name],
      );
      if (isPending(migration, rows[0]?.checksum)) {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO gori_migrations (name, checksum) VALUES ($1, $2)',
          [migration.name, migration.checksum],
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // The connection is unusable; destroy it rather than return it to the pool,
      // and surface the original failure instead of the rollback error.
      releaseError = rollbackError;
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

export async function openPostgresStore(
  config = {},
  { keyRing, extend, migrations } = {},
) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({
    connectionTimeoutMillis: 10000,
    max: 10,
    ...config,
  });
  // Idle connection errors must not crash the process. Server error messages do not
  // include the connection string, so log the message without the config object.
  pool.on('error', (error) =>
    console.error(`PostgreSQL idle connection failed: ${error.message}`),
  );
  try {
    await migratePostgres(pool, { migrations });
    return createPostgresStore(pool, { keyRing, extend });
  } catch (error) {
    await pool.end();
    throw error;
  }
}
