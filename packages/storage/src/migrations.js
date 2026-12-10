import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../migrations/', import.meta.url));

// Migrations are shared SQL in migrations/. A dialect directory such as
// migrations/postgres/ holds a same-named file only when that dialect's SQL differs.
// `folders` (paths or file URLs) are an extension's own migration folders, applied after core's in
// the order given, each with the same layout. Names are tracked alone, so they must be unique across folders.
export function loadMigrations(dialect, folders = []) {
  const seen = new Set();
  return [root, ...folders].flatMap((folder) => {
    const dir = folder instanceof URL ? fileURLToPath(folder) : resolve(folder);
    return readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => {
        if (seen.has(name))
          throw new Error(`Duplicate migration name: ${name}`);
        seen.add(name);
        const dialectFile = dialect && join(dir, dialect, name);
        const sql = readFileSync(
          dialectFile && existsSync(dialectFile)
            ? dialectFile
            : join(dir, name),
          'utf8',
        );
        return {
          name,
          sql,
          checksum: createHash('sha256').update(sql).digest('hex'),
        };
      });
  });
}

// Returns true when the migration still needs applying; throws if an applied one changed.
export function isPending(migration, appliedChecksum) {
  if (appliedChecksum && appliedChecksum !== migration.checksum) {
    throw new Error(`Applied migration changed: ${migration.name}`);
  }
  return !appliedChecksum;
}
