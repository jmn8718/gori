// Node entry point: selects a storage adapter from environment variables.
// Workers must import @gorihq/storage/d1 instead; this module loads Node-only drivers.
import { parseKeyRing } from './crypto.js';

// `extend` and `migrations` are passed to the adapter; see createStore and loadMigrations.
export async function openStore(
  env = process.env,
  { extend, migrations } = {},
) {
  if (!(env.GORI_STORAGE || undefined)) return null;
  switch (env.GORI_STORAGE) {
    case 'sqlite': {
      if (!env.GORI_SQLITE_PATH)
        throw new Error('GORI_STORAGE=sqlite requires GORI_SQLITE_PATH');
      const keyRing = await keyRingFrom(env);
      const { openSqliteStore } = await import('./sqlite.js');
      return openSqliteStore(env.GORI_SQLITE_PATH, {
        keyRing,
        extend,
        migrations,
      });
    }
    case 'postgres': {
      const keyRing = await keyRingFrom(env);
      const { openPostgresStore } = await import('./postgres.js');
      return openPostgresStore(
        env.DATABASE_URL ? { connectionString: env.DATABASE_URL } : {},
        { keyRing, extend, migrations },
      );
    }
    default:
      throw new Error(
        `Unsupported GORI_STORAGE: ${env.GORI_STORAGE} (expected sqlite or postgres)`,
      );
  }
}

async function keyRingFrom(env) {
  if (!env.GORI_ENCRYPTION_KEYS)
    throw new Error(
      'GORI_STORAGE requires GORI_ENCRYPTION_KEYS (generate one with: npm run admin -- encryption-key generate)',
    );
  return parseKeyRing(env.GORI_ENCRYPTION_KEYS);
}
