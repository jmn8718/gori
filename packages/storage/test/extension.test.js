import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../src/index.js';
import { emailOf, ensureUser } from '@gorihq/storage/helpers';
import { loadMigrations } from '../src/migrations.js';
import { openSqliteStore } from '../src/sqlite.js';
import { openPostgresStore } from '../src/postgres.js';
import { createD1Store } from '../src/d1.js';
import { d1Binding } from './d1-double.js';

const script = new URL('../scripts/assemble-migrations.js', import.meta.url);
const NOTES_SQL =
  'CREATE TABLE ext_notes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), body TEXT NOT NULL);\n';
// An extension in portable SQL over the adapter's run/first/all.
const extend = (db) => ({
  async addNote(workspaceId, body) {
    const id = crypto.randomUUID();
    await db.run(
      'INSERT INTO ext_notes (id, workspace_id, body) VALUES (?, ?, ?)',
      [id, workspaceId, body],
    );
    return id;
  },
  listNotes: (workspaceId) =>
    db.all('SELECT body FROM ext_notes WHERE workspace_id = ? ORDER BY body', [
      workspaceId,
    ]),
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-ext-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function folder(parent, name, files) {
  const dir = join(parent, name);
  for (const [file, sql] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), sql);
  }
  return dir;
}

test('SQLite applies extension migrations after core, once, and serves extension methods', async (t) => {
  const dir = tempDir(t);
  const migrations = [folder(dir, 'ext', { 'ext_0001_notes.sql': NOTES_SQL })];
  const path = join(dir, 'gori.sqlite');
  let store = openSqliteStore(path, { extend, migrations });
  const workspace = await store.createWorkspace('A');
  await store.addNote(workspace.id, 'hello');
  await store.close();
  // Reopening would fail on CREATE TABLE if the extension migration ran again.
  store = openSqliteStore(path, { extend, migrations });
  assert.deepEqual(
    (await store.listNotes(workspace.id)).map((row) => row.body),
    ['hello'],
  );
  await store.close();
  const db = new DatabaseSync(path);
  const names = db
    .prepare('SELECT name FROM gori_migrations ORDER BY rowid')
    .all()
    .map((row) => row.name);
  db.close();
  assert.deepEqual(
    names,
    loadMigrations(undefined, migrations).map((m) => m.name),
  );
  assert.equal(names.at(-1), 'ext_0001_notes.sql');
});

test('an extension reuses the store helpers and gets the user the store made', async (t) => {
  const store = openSqliteStore(join(tempDir(t), 'gori.sqlite'), {
    extend: (db) => ({
      userFor: (email) => ensureUser(db, emailOf(email)),
    }),
  });
  t.after(() => store.close());
  const workspace = await store.createWorkspace('A');
  const { user } = await store.addMember(workspace.id, 'Ada@Example.com', {
    addedBy: 'operator',
  });
  assert.deepEqual(await store.userFor(' ADA@example.com '), user);
  assert.equal(user.email, 'ada@example.com');
  assert.throws(() => emailOf(''), /non-empty string/);
});

test('an extension cannot replace a store method', () => {
  const adapter = {
    run: async () => {},
    first: async () => null,
    all: async () => [],
  };
  assert.throws(
    () => createStore(adapter, { extend: () => ({ createWorkspace() {} }) }),
    /cannot replace createWorkspace/,
  );
  assert.throws(
    () => createStore(adapter, { extend: () => ({ ping() {} }) }),
    /cannot replace ping/,
  );
  assert.equal(typeof createStore(adapter, { extend }).addNote, 'function');
});

test('the D1 double applies extension migrations after core', async (t) => {
  const binding = d1Binding({
    migrations: [
      folder(tempDir(t), 'ext', { 'ext_0001_notes.sql': NOTES_SQL }),
    ],
  });
  t.after(() => binding.db.close());
  const store = createD1Store(binding, { extend });
  const workspace = await store.createWorkspace('W');
  await store.addNote(workspace.id, 'hello');
  assert.deepEqual(
    (await store.listNotes(workspace.id)).map((row) => row.body),
    ['hello'],
  );
});

test('migration names must be unique across core and extra folders', (t) => {
  const dir = tempDir(t);
  const core = loadMigrations()[0].name;
  assert.throws(
    () =>
      loadMigrations(undefined, [folder(dir, 'a', { [core]: 'SELECT 1;' })]),
    new RegExp(`Duplicate migration name: ${core}`),
  );
  const b = folder(dir, 'b', { 'ext_0001.sql': 'SELECT 1;' });
  const c = folder(dir, 'c', { 'ext_0001.sql': 'SELECT 2;' });
  assert.throws(
    () => loadMigrations(undefined, [b, c]),
    /Duplicate migration name: ext_0001.sql/,
  );
});

test('extra folders keep their order and their own dialect overrides', (t) => {
  const dir = tempDir(t);
  const first = folder(dir, 'first', {
    'z_0001.sql': 'SELECT 1;',
    'postgres/z_0001.sql': 'SELECT 10;',
  });
  const second = folder(dir, 'second', { 'a_0001.sql': 'SELECT 2;' });
  const loaded = loadMigrations('postgres', [first, second]);
  const core = loadMigrations('postgres');
  assert.deepEqual(loaded.slice(0, core.length), core);
  assert.deepEqual(
    loaded.slice(core.length).map((m) => [m.name, m.sql]),
    [
      ['z_0001.sql', 'SELECT 10;'],
      ['a_0001.sql', 'SELECT 2;'],
    ],
  );
  assert.equal(loadMigrations(undefined, [first]).at(-1).sql, 'SELECT 1;');
});

test('assemble-migrations copies core then extension files into one folder in name order', (t) => {
  const dir = tempDir(t);
  const ext = folder(dir, 'ext', {
    'ext_0001_notes.sql': NOTES_SQL,
    'ext_0002_more.sql': 'SELECT 1;',
    'postgres/ext_0001_notes.sql': 'x',
  });
  const output = join(dir, 'out');
  folder(dir, 'out', { 'stale.sql': 'SELECT 0;' });
  execFileSync(process.execPath, [script.pathname, output, ext]);
  const expected = [
    ...loadMigrations().map((m) => m.name),
    'ext_0001_notes.sql',
    'ext_0002_more.sql',
  ];
  assert.deepEqual(readdirSync(output).sort(), expected);
  // A name that would sort among core's files would make Wrangler apply it out of order.
  const early = folder(dir, 'early', { '0000_early.sql': 'SELECT 1;' });
  const result = spawnSync(process.execPath, [script.pathname, output, early], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /0000_early.sql sorts before/);
  assert.equal(spawnSync(process.execPath, [script.pathname]).status, 1);
});

test(
  'live PostgreSQL: extension migrations apply after core, once, with extension methods',
  {
    skip: !process.env.GORI_TEST_POSTGRES_URL,
  },
  async (t) => {
    const { default: pg } = await import('pg');
    const connectionString = process.env.GORI_TEST_POSTGRES_URL;
    const schema = `gori_test_${crypto.randomUUID().replaceAll('-', '')}`;
    const migrations = [
      folder(tempDir(t), 'ext', { 'ext_0001_notes.sql': NOTES_SQL }),
    ];
    const admin = new pg.Pool({ connectionString });
    let store;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      const config = { connectionString, options: `-c search_path=${schema}` };
      store = await openPostgresStore(config, { extend, migrations });
      const workspace = await store.createWorkspace('A');
      await store.addNote(workspace.id, 'hello');
      await store.close();
      store = await openPostgresStore(config, { extend, migrations });
      assert.deepEqual(
        (await store.listNotes(workspace.id)).map((row) => row.body),
        ['hello'],
      );
      const { rows } = await admin.query(
        `SELECT name FROM ${schema}.gori_migrations`,
      );
      assert.equal(rows.length, loadMigrations('postgres', migrations).length);
      assert.ok(rows.some((row) => row.name === 'ext_0001_notes.sql'));
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
);
