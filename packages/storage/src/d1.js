import { createStore } from './index.js';

export function createD1Store(database, { keyRing, extend } = {}) {
  // Read from the primary so revocation is not delayed by replica lag.
  const db = database.withSession('first-primary');
  return createStore(
    {
      run: (sql, values) =>
        db
          .prepare(sql)
          .bind(...values)
          .run(),
      first: (sql, values) =>
        db
          .prepare(sql)
          .bind(...values)
          .first(),
      all: async (sql, values) =>
        (
          await db
            .prepare(sql)
            .bind(...values)
            .all()
        ).results,
      // The binding is owned by the Workers runtime; there is nothing to close.
    },
    { keyRing, extend },
  );
}
