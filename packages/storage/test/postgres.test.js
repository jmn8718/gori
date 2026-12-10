import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresStore, migratePostgres } from '../src/postgres.js';
import { generateKey, parseKeyRing } from '../src/crypto.js';

test('PostgreSQL binds values separately and maps an absent result to null', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return { rows: [] };
    },
  });
  const workspace = await store.createWorkspace("O'Reilly ?");
  assert.equal(
    calls[0][0],
    'INSERT INTO workspaces (id, name, created_at) VALUES ($1, $2, $3)',
  );
  assert.equal(calls[0][1][1], "O'Reilly ?");
  assert.equal(await store.getWorkspace(workspace.id), null);
  await store.revokeApiKey('owner', 'key');
  assert.match(calls.at(-1)[0], /workspace_id = \$2 AND id = \$3/);
  assert.deepEqual(calls.at(-1)[1].slice(1), ['owner', 'key']);
});

function migrationPool({ fail = false, failRollback = false } = {}) {
  const calls = [];
  const released = [];
  return {
    calls,
    released,
    connect: async () => ({
      query: async (sql) => {
        calls.push(sql);
        if (fail && sql.includes('CREATE TABLE workspaces'))
          throw new Error('DDL failure');
        if (failRollback && sql === 'ROLLBACK')
          throw new Error('Connection terminated');
        return { rows: [] };
      },
      release: (error) => {
        calls.push('release');
        released.push(error);
      },
    }),
  };
}
test('PostgreSQL migrations lock, apply, and commit on one client', async () => {
  const pool = migrationPool();
  await migratePostgres(pool);
  assert.equal(pool.calls[0], 'BEGIN');
  assert.match(pool.calls[1], /pg_advisory_xact_lock/);
  assert.ok(pool.calls.some((sql) => sql.includes('CREATE TABLE workspaces')));
  assert.deepEqual(pool.calls.slice(-2), ['COMMIT', 'release']);
});
test('failed migrations roll back and release the client', async () => {
  const pool = migrationPool({ fail: true });
  await assert.rejects(() => migratePostgres(pool), /DDL failure/);
  assert.deepEqual(pool.calls.slice(-2), ['ROLLBACK', 'release']);
  assert.deepEqual(pool.released, [undefined]);
});
test('a failed rollback keeps the original error and destroys the client', async () => {
  const pool = migrationPool({ fail: true, failRollback: true });
  await assert.rejects(() => migratePostgres(pool), /DDL failure/);
  assert.match(pool.released[0]?.message, /Connection terminated/);
});
test('PostgreSQL store exposes the shared ping and close contract', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (sql) => {
      calls.push(sql);
      return { rows: [] };
    },
    end: async () => calls.push('end'),
  });
  await store.ping();
  await store.close();
  assert.deepEqual(calls, ['SELECT 1', 'end']);
});
test('PostgreSQL adds credentials with numbered placeholders and maps rows', async () => {
  const calls = [];
  const listed = [
    {
      id: 'c1',
      provider: 'naver_search',
      label: 'Main',
      key_id: 'k1',
      created_at: 'now',
      updated_at: 'now',
    },
  ];
  const store = createPostgresStore(
    {
      query: async (...args) => {
        calls.push(args);
        return {
          rows: /FROM provider_credentials WHERE workspace_id = \$1 ORDER BY/.test(
            args[0],
          )
            ? listed
            : [],
        };
      },
    },
    { keyRing: await parseKeyRing(`k1:${generateKey()}`) },
  );
  await store.addProviderCredentials('w', 'naver_search', 'Main', {
    clientId: 'a',
    clientSecret: 'b',
  });
  const insert = calls.find(([sql]) =>
    sql.startsWith('INSERT INTO provider_credentials'),
  );
  assert.match(insert[0], /\$1.*\$8/s);
  assert.equal(insert[1].length, 8);
  assert.ok(
    !JSON.stringify(insert[1]).includes('"b"'),
    'the secret is bound encrypted',
  );
  assert.deepEqual(await store.listProviderCredentials('w'), listed);
});
test('PostgreSQL summaries bind placeholders in order and convert string aggregates', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return {
        rows: [
          {
            key: '2026-11-01',
            count: '3',
            success: '2',
            error: '1',
            avg_duration_ms: '12.6',
          },
        ],
      };
    },
  });
  const rows = await store.summarizeUsage({
    workspaceId: 'w',
    since: '2026-11-01',
    until: '2026-11-03',
    groupBy: 'day',
  });
  assert.match(
    calls[0][0],
    /workspace_id = \$1 AND started_at >= \$2 AND started_at < \$3/,
  );
  assert.deepEqual(calls[0][1], ['w', '2026-11-01', '2026-11-03']);
  assert.deepEqual(rows, [
    { key: '2026-11-01', count: 3, success: 2, error: 1, avg_duration_ms: 13 },
  ]);
});
test('PostgreSQL records executions with fourteen numbered placeholders', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return { rows: [] };
    },
  });
  await store.recordExecution({
    principal: 'workspace',
    workspaceId: 'w',
    apiKeyId: 'k',
    toolId: 't',
    outcome: 'error',
    errorCode: 'provider_error',
    httpStatus: 502,
    providerAttempts: 1,
    durationMs: 7,
    startedAt: '2026-11-01T00:00:00.000Z',
  });
  assert.match(
    calls[0][0],
    /VALUES \(\$1, 1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10, \$11, \$12, \$13, \$14\)/,
  );
  assert.equal(calls[0][1].length, 14);
  assert.deepEqual(calls[0][1].slice(1), [
    'workspace',
    'w',
    'k',
    't',
    'error',
    'provider_error',
    502,
    1,
    7,
    '2026-11-01T00:00:00.000Z',
    'http',
    null,
    null,
  ]);
});
test('PostgreSQL prune reports the deleted row count without reading ids', async () => {
  const store = createPostgresStore({
    query: async (sql) => ({ rows: [], rowCount: /^DELETE/.test(sql) ? 3 : 0 }),
  });
  assert.equal(await store.pruneExecutions('2026-11-02'), 3);
});
test('PostgreSQL binds the cursor predicate in order after the other filters', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return { rows: [] };
    },
  });
  await store.listExecutions({
    workspaceId: 'w',
    since: 's',
    limit: 2,
    cursor: { t: 'T', id: 'I' },
  });
  await store.listAuditEvents({ cursor: { t: 'T', id: 'I' } });
  await store.listWorkspaces({ limit: 3, cursor: { t: 'T', id: 'I' } });
  assert.match(
    calls[0][0],
    /workspace_id = \$1 AND started_at >= \$2 AND \(started_at < \$3 OR \(started_at = \$4 AND id < \$5\)\).*LIMIT \$6/s,
  );
  assert.deepEqual(calls[0][1], ['w', 's', 'T', 'T', 'I', 2]);
  assert.match(
    calls[1][0],
    /\(created_at < \$1 OR \(created_at = \$2 AND id < \$3\)\)/,
  );
  assert.deepEqual(calls[2][1], ['T', 'T', 'I', 3]);
});

test('PostgreSQL reserves a call with one upsert, binds in order, and falls back to a read when refused', async () => {
  const calls = [];
  const answers = [
    { rows: [{ used: 3 }] },
    { rows: [] },
    { rows: [{ used: 3 }] },
  ];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return answers.shift() ?? { rows: [] };
    },
  });
  assert.deepEqual(await store.reserveCall('w1', '2026-12', 3), {
    allowed: true,
    used: 3,
  });
  assert.match(
    calls[0][0],
    /^INSERT INTO workspace_usage \(workspace_id, period, used\) VALUES \(\$1, \$2, 1\)\s+ON CONFLICT \(workspace_id, period\) DO UPDATE SET used = workspace_usage\.used \+ 1 WHERE workspace_usage\.used < \$3 RETURNING used$/,
  );
  assert.deepEqual(calls[0][1], ['w1', '2026-12', 3]);
  assert.deepEqual(await store.reserveCall('w1', '2026-12', 3), {
    allowed: false,
    used: 3,
  });
  assert.match(
    calls[2][0],
    /SELECT used FROM workspace_usage WHERE workspace_id = \$1 AND period = \$2/,
  );
  await store.releaseCall('w1', '2026-12');
  assert.match(
    calls.at(-1)[0],
    /UPDATE workspace_usage SET used = used - 1 WHERE workspace_id = \$1 AND period = \$2 AND used > 0/,
  );
  calls.length = 0;
  assert.deepEqual(await store.reserveCall('w1', '2026-12', 0), {
    allowed: false,
    used: 0,
  });
  assert.ok(
    calls.every(([sql]) => !sql.startsWith('INSERT')),
    'a zero limit never writes',
  );
});

test('PostgreSQL refreshes tokens with a numbered compare and set and consumes state with DELETE RETURNING', async () => {
  const { generateKey, parseKeyRing } = await import('../src/crypto.js');
  const calls = [];
  const answers = [
    { rowCount: 1, rows: [] },
    { rowCount: 0, rows: [] },
  ];
  const keyRing = await parseKeyRing(`k1:${generateKey()}`);
  const store = createPostgresStore(
    {
      query: async (...args) => {
        calls.push(args);
        return answers.shift() ?? { rows: [] };
      },
    },
    { keyRing },
  );
  assert.equal(
    await store.saveRefreshedTokens('w1', 'c1', 4, {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 'T',
    }),
    true,
  );
  assert.match(
    calls[0][0],
    /UPDATE oauth_connections SET status = CASE WHEN status_reason = 'oauth_app_changed' THEN status ELSE 'active' END, last_error_code = CASE WHEN status_reason = 'oauth_app_changed' THEN last_error_code ELSE NULL END, key_id = \$1, tokens_ciphertext = \$2, access_expires_at = \$3, token_version = token_version \+ 1, updated_at = \$4\s+WHERE id = \$5 AND workspace_id = \$6 AND token_version = \$7$/,
  );
  assert.deepEqual(calls[0][1].slice(4), ['c1', 'w1', 4]);
  assert.equal(
    await store.saveRefreshedTokens('w1', 'c1', 4, {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 'T',
    }),
    false,
  );
  calls.length = 0;
  assert.equal(await store.consumeOAuthState('hash', 'T'), null);
  assert.match(
    calls[0][0],
    /^DELETE FROM oauth_states WHERE state_hash = \$1 RETURNING /,
  );
});

test('PostgreSQL idempotency claims bind values and use ON CONFLICT DO NOTHING', async () => {
  const calls = [];
  const store = createPostgresStore({
    query: async (...args) => {
      calls.push(args);
      return { rows: [], rowCount: 1 };
    },
  });
  assert.deepEqual(
    await store.claimIdempotencyKey({
      workspaceId: 'w1',
      key: 'k1',
      fingerprint: 'f',
      toolId: 't',
    }),
    { claimed: true },
  );
  const insert = calls.find(([sql]) =>
    sql.startsWith('INSERT INTO idempotency_keys'),
  );
  assert.match(
    insert[0],
    /VALUES \(\$1, \$2, \$3, \$4, \$5\)\s+ON CONFLICT \(workspace_id, key\) DO NOTHING/,
  );
  assert.deepEqual(insert[1].slice(0, 4), ['w1', 'k1', 'f', 't']);
});
