#!/usr/bin/env node
// Copies core's migrations, then each extra folder's, into one folder for Wrangler's single `migrations_dir`.
// Usage: node assemble-migrations.js <output-dir> [extra-dir ...]
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMigrations } from '../src/migrations.js';

const [output, ...folders] = process.argv.slice(2);
if (!output) {
  console.error('Usage: assemble-migrations <output-dir> [extra-dir ...]');
  process.exit(1);
}
// D1 is SQLite, so it takes the shared top-level files, not a dialect override.
const migrations = loadMigrations(undefined, folders);
// Wrangler applies files in name order, so extension names must sort after core's (for example `cloud_0001_initial.sql`).
const names = migrations.map((migration) => migration.name);
const unordered = names.find(
  (name, index) => index > 0 && name < names[index - 1],
);
if (unordered) {
  console.error(
    `Migration ${unordered} sorts before an earlier folder's migration; rename it to sort after them`,
  );
  process.exit(1);
}
mkdirSync(output, { recursive: true });
for (const name of readdirSync(output))
  if (name.endsWith('.sql')) rmSync(join(output, name));
for (const { name, sql } of migrations) writeFileSync(join(output, name), sql);
console.log(`Wrote ${migrations.length} migrations to ${output}`);
