import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { defaultActor, runCli } from '../src/admin-cli.js';

const cli = new URL('../src/admin.js', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'gori-admin-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const baseEnv = (keys = `k1:${generateKey()}`, file = 'gori.sqlite') => ({
  PATH: process.env.PATH,
  GORI_STORAGE: 'sqlite',
  GORI_SQLITE_PATH: join(dir, file),
  GORI_ENCRYPTION_KEYS: keys,
});

// In-process: fast, used by most tests. runProcess spawns the real entry point for the few tests that cover it.
async function run(args, { env = baseEnv(), stdin = '', ...options } = {}) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(args, {
    env,
    stdin,
    out: (line) => {
      stdout += `${line}\n`;
    },
    err: (line) => {
      stderr += `${line}\n`;
    },
    ...options,
  });
  return { code, stdout, stderr };
}

function runProcess(args, { env = baseEnv(), stdin = '' } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}
const idOf = (output) => output.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)[0];

test('full workspace, key and credential flow never prints secrets (real process)', async () => {
  const run = runProcess;
  const env = baseEnv(undefined, 'flow.sqlite');
  const created = await run(['workspace', 'create', 'Acme'], { env });
  assert.equal(created.code, 0, created.stderr);
  const id = idOf(created.stdout);
  assert.match((await run(['workspace', 'list'], { env })).stdout, /Acme/);
  const key = await run(['key', 'create', id, 'agent'], { env });
  assert.match(key.stdout, /gori_[a-f0-9]{64}/);
  assert.match(key.stdout, /shown once/i);
  const set = await run(
    ['credential', 'add', id, 'kakao_search', '--label', 'Team A'],
    { env, stdin: '{"restApiKey":"kk-secret"}' },
  );
  assert.equal(set.code, 0, set.stderr);
  assert.ok(!(set.stdout + set.stderr).includes('kk-secret'));
  const connectionId = set.stdout.match(/connection (\S+) \(Team A\)/)[1];
  const list = await run(['credential', 'list', id], { env });
  assert.match(
    list.stdout,
    new RegExp(`${connectionId}\\s+kakao_search\\s+key k1.*Team A`),
  );
  assert.ok(!list.stdout.includes('kk-secret'));
  const keys = await run(['key', 'list', id], { env });
  assert.ok(!keys.stdout.includes(key.stdout.match(/gori_[a-f0-9]{64}/)[0]));
  const token = key.stdout.match(/Key id: (\S+)/)[1];
  assert.equal((await run(['key', 'revoke', id, token], { env })).code, 0);
  assert.equal(
    (await run(['credential', 'delete', id, connectionId], { env })).code,
    0,
  );
  assert.equal(
    (await run(['credential', 'list', id], { env })).stdout.trim(),
    '',
  );
});

test('rejects bad credential input without echoing values', async () => {
  const env = baseEnv(undefined, 'bad.sqlite');
  const id = idOf((await run(['workspace', 'create', 'W'], { env })).stdout);
  for (const [stdin, mention] of [
    ['{"restApiKey":1}', 'restApiKey'],
    ['{"restApiKey":""}', 'restApiKey'],
    ['{"restApiKey":"S3CRET","extra":"S3CRET"}', 'extra'],
    ['not json', 'JSON'],
  ]) {
    const result = await run(['credential', 'add', id, 'kakao_search'], {
      env,
      stdin,
    });
    assert.equal(result.code, 1, stdin);
    assert.ok(result.stderr.includes(mention), result.stderr);
    assert.ok(!result.stderr.includes('S3CRET'));
  }
});

test('rejects unknown or mistyped providers with the valid list', async () => {
  const env = baseEnv(undefined, 'prov.sqlite');
  const id = idOf((await run(['workspace', 'create', 'W'], { env })).stdout);
  for (const provider of ['Naver', 'line']) {
    const result = await run(['credential', 'add', id, provider], {
      env,
      stdin: '{}',
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /kakao_search, dart/);
  }
});

test('reports one-line errors without stack traces', async () => {
  const env = baseEnv(undefined, 'err.sqlite');
  for (const args of [
    ['key', 'create', 'missing', 'agent'],
    ['workspace', 'create'],
    ['credential', 'add', 'missing', 'kakao_search'],
    ['bogus'],
    [],
  ]) {
    const result = await run(args, { env, stdin: '{"restApiKey":"x"}' });
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr);
    assert.ok(!result.stderr.includes('    at '));
  }
});

test('rotate exits 1 and lists rows that no longer decrypt', async () => {
  const k0 = `k0:${generateKey()}`;
  const k1 = `k1:${generateKey()}`;
  const file = 'rotate.sqlite';
  const id = idOf(
    (await run(['workspace', 'create', 'W'], { env: baseEnv(k0, file) }))
      .stdout,
  );
  await run(['credential', 'add', id, 'kakao_search'], {
    env: baseEnv(k0, file),
    stdin: '{"restApiKey":"x"}',
  });
  const orphaned = await run(['credential', 'rotate'], {
    env: baseEnv(`k2:${generateKey()},${k1}`, file),
  });
  assert.equal(orphaned.code, 1);
  assert.match(orphaned.stderr, new RegExp(`workspace ${id}.*kakao_search`));
  const ok = await run(['credential', 'rotate'], {
    env: baseEnv(`k2:${generateKey()},${k0}`, file),
  });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /rotated 1/);
});

test('encryption-key generate works without storage (real process)', async () => {
  const result = await runProcess(['encryption-key', 'generate', 'k3'], {
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.code, 0, result.stderr);
  const [id, key] = result.stdout.trim().split(':');
  assert.equal(id, 'k3');
  assert.equal(atob(key).length, 32);
});

test('storage commands require GORI_STORAGE (real process)', async () => {
  const result = await runProcess(['workspace', 'list'], {
    env: { PATH: process.env.PATH },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /GORI_STORAGE/);
});

test('credential delete rejects an unknown connection id instead of reporting success', async () => {
  const env = baseEnv(undefined, 'delete.sqlite');
  const id = idOf((await run(['workspace', 'create', 'W'], { env })).stdout);
  await run(['credential', 'add', id, 'kakao_search'], {
    env,
    stdin: '{"restApiKey":"x"}',
  });
  const result = await run(['credential', 'delete', id, 'kakao_search'], {
    env,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not found/i);
  assert.match(
    (await run(['credential', 'list', id], { env })).stdout,
    /kakao_search.*Default/,
  );
});

test('key revoke rejects an unknown key id and reports an already revoked key', async () => {
  const env = baseEnv(undefined, 'revoke.sqlite');
  const id = idOf((await run(['workspace', 'create', 'W'], { env })).stdout);
  const key = (await run(['key', 'create', id, 'agent'], { env })).stdout.match(
    /Key id: (\S+)/,
  )[1];
  const missing = await run(['key', 'revoke', id, 'nosuchkey'], { env });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /API key not found/);
  assert.equal((await run(['key', 'revoke', id, key], { env })).code, 0);
  const again = await run(['key', 'revoke', id, key], { env });
  assert.equal(again.code, 0);
  assert.match(again.stdout, /already revoked/);
});

// Usage, executions and audit commands.
import { openSqliteStore } from '@gorihq/storage/sqlite';
const row = (over = {}) => ({
  principal: 'workspace',
  workspaceId: 'wa',
  apiKeyId: 'k1',
  toolId: 'kakao_search.search_places',
  outcome: 'success',
  errorCode: null,
  httpStatus: 200,
  providerAttempts: 1,
  durationMs: 10,
  startedAt: new Date().toISOString(),
  ...over,
});
async function seed(file, rows) {
  const store = openSqliteStore(join(dir, file));
  for (const r of rows) await store.recordExecution(r);
  await store.close();
}
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

test('management commands are audited with the resolved actor', async () => {
  const file = 'actor.sqlite';
  const env = baseEnv(undefined, file);
  await run(['workspace', 'create', 'One', '--actor', 'alice'], { env });
  await run(['workspace', 'create', 'Two'], {
    env: { ...env, GORI_ACTOR: 'bob' },
  });
  await run(['workspace', 'create', 'Three'], { env });
  const events = JSON.parse((await run(['audit', '--json'], { env })).stdout);
  assert.deepEqual(events.map((e) => e.details.name).sort(), [
    'One',
    'Three',
    'Two',
  ]);
  const actors = Object.fromEntries(
    events.map((e) => [e.details.name, e.actor]),
  );
  assert.equal(actors.One, 'alice');
  assert.equal(actors.Two, 'bob');
  assert.match(actors.Three, /^cli:/);
  assert.match((await run(['audit'], { env })).stdout, /workspace\.create/);
});

test('usage defaults to the last 7 days grouped by day', async () => {
  const file = 'usage-default.sqlite';
  await seed(file, [row(), row({ startedAt: daysAgo(30) })]);
  const rows = JSON.parse(
    (await run(['usage', '--json'], { env: baseEnv(undefined, file) })).stdout,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
});

test('usage --by tool --json matches the store summary', async () => {
  const file = 'usage-tool.sqlite';
  await seed(file, [
    row(),
    row({
      toolId: 'naver_search.search_news',
      outcome: 'error',
      errorCode: 'provider_error',
      httpStatus: 502,
    }),
  ]);
  const rows = JSON.parse(
    (
      await run(['usage', '--by', 'tool', '--json'], {
        env: baseEnv(undefined, file),
      })
    ).stdout,
  );
  assert.deepEqual(
    rows.map((r) => [r.key, r.count, r.error]),
    [
      ['kakao_search.search_places', 1, 0],
      ['naver_search.search_news', 1, 1],
    ],
  );
  assert.equal(
    (await run(['usage', '--by', 'hour'], { env: baseEnv(undefined, file) }))
      .code,
    1,
  );
});

test('a date-only --since includes the whole UTC day', async () => {
  const file = 'usage-since.sqlite';
  await seed(file, [
    row({ startedAt: '2026-11-08T23:59:00.000Z' }),
    row({ startedAt: '2026-11-07T23:59:00.000Z' }),
  ]);
  const rows = JSON.parse(
    (
      await run(
        ['usage', '--since', '2026-11-08', '--until', '2026-11-09', '--json'],
        { env: baseEnv(undefined, file) },
      )
    ).stdout,
  );
  assert.deepEqual(
    rows.map((r) => [r.key, r.count]),
    [['2026-11-08', 1]],
  );
});

test('an invalid --since exits 1 with one line', async () => {
  const result = await run(['usage', '--since', 'yesterday'], {
    env: baseEnv(undefined, 'usage-bad.sqlite'),
  });
  assert.equal(result.code, 1);
  assert.equal(result.stderr.trim().split('\n').length, 1);
});

test('an unknown workspace prints No executions found and exits 0', async () => {
  const result = await run(['executions', '--workspace', 'typo'], {
    env: baseEnv(undefined, 'usage-none.sqlite'),
  });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /No executions found/);
});

test('--workspace and --operator are mutually exclusive', async () => {
  const result = await run(['usage', '--workspace', 'wa', '--operator'], {
    env: baseEnv(undefined, 'usage-excl.sqlite'),
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /mutually exclusive/);
});

test('executions filters by operator and honours --limit', async () => {
  const file = 'usage-exec.sqlite';
  await seed(file, [
    row(),
    row(),
    row({ principal: 'operator', workspaceId: null, apiKeyId: null }),
  ]);
  const env = baseEnv(undefined, file);
  const operator = JSON.parse(
    (await run(['executions', '--operator', '--json'], { env })).stdout,
  );
  assert.deepEqual(
    operator.map((r) => r.principal),
    ['operator'],
  );
  assert.equal(
    JSON.parse(
      (await run(['executions', '--limit', '1', '--json'], { env })).stdout,
    ).length,
    1,
  );
  assert.match(
    (await run(['executions'], { env })).stdout,
    /kakao_search\.search_places/,
  );
});

test('executions prints the channel after the principal', async () => {
  const file = 'usage-channel.sqlite';
  await seed(file, [row({ channel: 'mcp' })]);
  const env = baseEnv(undefined, file);
  const [header, line] = (await run(['executions'], { env })).stdout.split(
    '\n',
  );
  assert.match(header, /principal\s+channel\s+workspace_id/);
  assert.match(line, /workspace\s+mcp\s+wa/);
  assert.equal(
    JSON.parse((await run(['executions', '--json'], { env })).stdout)[0]
      .channel,
    'mcp',
  );
});

test('usage prune validates --before and deletes only older executions', async () => {
  const file = 'usage-prune.sqlite';
  await seed(file, [row(), row({ startedAt: daysAgo(40) })]);
  const env = baseEnv(undefined, file);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  for (const args of [
    ['usage', 'prune'],
    ['usage', 'prune', '--before', 'not-a-date'],
    ['usage', 'prune', '--before', tomorrow],
  ]) {
    assert.equal((await run(args, { env })).code, 1, args.join(' '));
  }
  assert.equal(
    JSON.parse((await run(['executions', '--json'], { env })).stdout).length,
    2,
  );
  const pruned = await run(
    ['usage', 'prune', '--before', daysAgo(10).slice(0, 10)],
    { env },
  );
  assert.equal(pruned.code, 0, pruned.stderr);
  assert.match(pruned.stdout, /Deleted 1 /);
  assert.equal(
    JSON.parse((await run(['executions', '--json'], { env })).stdout).length,
    1,
  );
  assert.ok(
    JSON.parse((await run(['audit', '--json'], { env })).stdout).length === 0,
  );
});

test('usage prune rejects scope and window flags instead of pruning everything', async () => {
  const file = 'prune-flags.sqlite';
  await seed(file, [
    row({ startedAt: daysAgo(40) }),
    row({ workspaceId: 'wb', startedAt: daysAgo(40) }),
  ]);
  const env = baseEnv(undefined, file);
  const before = daysAgo(10).slice(0, 10);
  for (const extra of [
    ['--workspace', 'wa'],
    ['--operator'],
    ['--since', '7d'],
    ['--until', before],
    ['--by', 'day'],
    ['--limit', '1'],
  ]) {
    const result = await run(['usage', 'prune', '--before', before, ...extra], {
      env,
    });
    assert.equal(result.code, 1, extra.join(' '));
    assert.equal(result.stderr.trim().split('\n').length, 1);
  }
  assert.equal(
    JSON.parse((await run(['executions', '--json'], { env })).stdout).length,
    2,
  );
  const typo = await run(['usage', 'prun', '--before', before], { env });
  assert.equal(typo.code, 1);
  assert.equal(
    JSON.parse((await run(['executions', '--json'], { env })).stdout).length,
    2,
  );
});

test('audit prune validates --before, rejects scope flags, and deletes only older audit events', async () => {
  const file = 'audit-prune.sqlite';
  const env = baseEnv(undefined, file);
  await run(['workspace', 'create', 'Old'], { env });
  const db = new DatabaseSync(join(dir, file));
  db.exec("UPDATE audit_events SET created_at = '2020-01-01T00:00:00.000Z'");
  db.close();
  await run(['workspace', 'create', 'New'], { env });
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  for (const args of [
    ['audit', 'prune'],
    ['audit', 'prune', '--before', 'not-a-date'],
    ['audit', 'prune', '--before', tomorrow],
    ['audit', 'prune', '--before', '2021-01-01', '--workspace', 'wa'],
    ['audit', 'prun', '--before', '2021-01-01'],
  ]) {
    const result = await run(args, { env });
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stderr.trim().split('\n').length, 1);
  }
  assert.equal(
    JSON.parse((await run(['audit', '--json'], { env })).stdout).length,
    2,
  );
  const pruned = await run(['audit', 'prune', '--before', '2021-01-01'], {
    env,
  });
  assert.equal(pruned.code, 0, pruned.stderr);
  assert.match(pruned.stdout, /Deleted 1 audit events/);
  assert.equal(
    JSON.parse((await run(['audit', '--json'], { env })).stdout).length,
    1,
  );
});

test('dates must be real ISO dates, with a zone when a time is given', async () => {
  const env = baseEnv(undefined, 'dates.sqlite');
  for (const bad of [
    'Nov 8',
    '1',
    '12',
    '2026-02-30',
    '2026-13-01',
    '2026-11-08T10:00',
    '2026/11/08',
    '7',
    '7w',
  ]) {
    const result = await run(['usage', '--since', bad], { env });
    assert.equal(result.code, 1, bad);
    assert.match(result.stderr, /Invalid date/);
  }
  for (const good of [
    '2026-11-08',
    '2026-11-08T10:00:00Z',
    '2026-11-08T10:00:00.123+09:00',
    '7d',
    '12h',
  ]) {
    assert.equal(
      (await run(['usage', '--since', good], { env })).code,
      0,
      good,
    );
  }
});

test('the default actor survives a user id with no passwd entry', () => {
  assert.equal(
    defaultActor(() => ({ username: 'ops' })),
    'cli:ops',
  );
  assert.equal(
    defaultActor(() => {
      throw new Error('ENOENT: no such user');
    }),
    'cli:unknown',
  );
});

test('a key that was saved but could not be audited is still printed', async () => {
  const env = baseEnv(undefined, 'audit-fail.sqlite');
  const id = idOf((await run(['workspace', 'create', 'W'], { env })).stdout);
  const real = await openStore(env);
  const failing = {
    ...real,
    recordAuditEvent: async () => {
      throw new Error('audit down');
    },
  };
  const result = await run(['key', 'create', id, 'agent'], {
    env,
    openStore: async () => failing,
  });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /Token: gori_[a-f0-9]{64}/);
  assert.match(result.stderr, /audit down/);
});

test('cli validation errors come from the admin service', async () => {
  const env = baseEnv(undefined, 'service-msgs.sqlite');
  const id = idOf((await run(['workspace', 'create', 'W'], { env })).stdout);
  const cases = [
    [['usage', '--since', 'Nov 8'], /Invalid date/],
    [['executions', '--limit', '0'], /limit must be a positive integer/],
    [['key', 'revoke', id, 'nosuchkey'], /API key not found/],
    [['key', 'list', 'missing'], /Workspace not found/],
    [['usage', '--by', 'hour'], /groupBy must be one of/],
  ];
  for (const [args, message] of cases) {
    const result = await run(args, { env });
    assert.equal(result.code, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
    assert.equal(result.stderr.trim().split('\n').length, 1);
  }
});

test('workspace list shows every workspace, not just the first page', async () => {
  const env = baseEnv(undefined, 'many.sqlite');
  for (let i = 0; i < 3; i += 1)
    await run(['workspace', 'create', `W${i}`], { env });
  const listed = (await run(['workspace', 'list'], { env })).stdout
    .trim()
    .split('\n');
  assert.equal(listed.length, 3);
});

test('workspace quota shows usage and sets or clears the override', async () => {
  const env = baseEnv(undefined, 'quota.sqlite');
  const created = await run(['workspace', 'create', 'Acme'], { env });
  const id = created.stdout.match(/Workspace id: (\S+)/)[1];
  const shown = await run(['workspace', 'quota', id], { env });
  assert.equal(shown.code, 0);
  assert.match(shown.stdout, /limit: none/);
  assert.match(shown.stdout, /used: 0/);
  const set = await run(['workspace', 'quota', id, '--set', '100'], { env });
  assert.equal(set.code, 0);
  assert.match(set.stdout, /limit: 100 \(workspace\)/);
  assert.match(set.stdout, /remaining: 100/);
  const withDefault = await run(['workspace', 'quota', id, '--clear'], {
    env: { ...env, GORI_DEFAULT_MONTHLY_CALLS: '7' },
  });
  assert.match(withDefault.stdout, /limit: 7 \(env\)/);
  const audit = await run(['audit', '--workspace', id, '--json'], { env });
  assert.equal(
    JSON.parse(audit.stdout).filter((event) => event.action === 'quota.set')
      .length,
    2,
  );
});
test('workspace quota rejects bad flags with a one-line usage error', async () => {
  const env = baseEnv(undefined, 'quota-bad.sqlite');
  const id = (await run(['workspace', 'create', 'Acme'], { env })).stdout.match(
    /Workspace id: (\S+)/,
  )[1];
  for (const args of [
    ['workspace', 'quota', id, '--set', 'abc'],
    ['workspace', 'quota', id, '--set', '5', '--clear'],
    ['workspace', 'quota', id, '--set', '-1'],
    ['workspace', 'quota'],
  ]) {
    const result = await run(args, { env });
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stderr.trim().split('\n').length, 1);
  }
});

// ---- OAuth provider apps and connections -----------------------------------------------------------------------------------------------
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';

test('oauth provider set reads the secret from stdin, never prints it, and list never shows it', async () => {
  const env = {
    ...baseEnv(undefined, 'oauth-cli.sqlite'),
    GORI_PUBLIC_URL: 'https://gori.example',
  };
  const set = await run(
    [
      'oauth',
      'provider',
      'set',
      'google',
      '--client-id',
      'cid-1',
      '--scopes',
      GMAIL,
    ],
    { env, stdin: 'TOP-SECRET-CLIENT\n' },
  );
  assert.equal(set.code, 0, set.stderr);
  assert.ok(!(set.stdout + set.stderr).includes('TOP-SECRET-CLIENT'));
  const list = await run(['oauth', 'provider', 'list'], { env });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /google\s+true\s+true\s+cid-1/);
  assert.ok(!list.stdout.includes('TOP-SECRET-CLIENT'));
  const json = JSON.parse(
    (await run(['oauth', 'provider', 'list', '--json'], { env })).stdout,
  );
  assert.equal(json[0].redirect_uri, 'https://gori.example/v1/oauth/callback');
  const kept = await run(
    ['oauth', 'provider', 'set', 'google', '--client-id', 'cid-2'],
    { env, stdin: '' },
  );
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(
    (await run(['oauth', 'provider', 'list'], { env })).stdout,
    /google\s+true\s+true\s+cid-2/,
  );
  const audit = (await run(['audit', '--json'], { env })).stdout;
  assert.ok(!audit.includes('TOP-SECRET-CLIENT'));
  assert.match(audit, /oauth_provider\.set/);
  assert.equal(
    (await run(['oauth', 'provider', 'delete', 'google'], { env })).code,
    0,
  );
  assert.match(
    (await run(['oauth', 'provider', 'list'], { env })).stdout,
    /google\s+false\s+false/,
  );
});

test('oauth provider set refuses a missing client id, an unknown provider, a first save without a secret and a disallowed scope', async () => {
  const env = baseEnv(undefined, 'oauth-cli-bad.sqlite');
  for (const [args, stdin, message] of [
    [['oauth', 'provider', 'set', 'google'], 'x', /client-id/i],
    [
      ['oauth', 'provider', 'set', 'nope', '--client-id', 'c'],
      'x',
      /provider/i,
    ],
    [['oauth', 'provider', 'set', 'google', '--client-id', 'c'], '', /secret/i],
    [
      [
        'oauth',
        'provider',
        'set',
        'google',
        '--client-id',
        'c',
        '--scopes',
        'https://mail.google.com/',
      ],
      'x',
      /scope/i,
    ],
  ]) {
    const result = await run(args, { env, stdin });
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
  }
});

test('connection list prints the workspace connections without tokens', async () => {
  const env = baseEnv(undefined, 'oauth-cli-conn.sqlite');
  const created = await run(['workspace', 'create', 'Acme'], { env });
  const id = idOf(created.stdout);
  const store = await openStore(env);
  await store.upsertConnection({
    workspaceId: id,
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'w@example.com',
    scopes: ['openid'],
    tokens: {
      accessToken: 'acc-secret',
      refreshToken: 'ref-secret',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  });
  await store.close();
  const listed = await run(['connection', 'list', id], { env });
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /work\s+google\s+w@example.com\s+active/);
  assert.ok(!listed.stdout.includes('secret'));
  assert.match(
    (await run(['connection', 'list', 'missing'], { env })).stderr,
    /not found/i,
  );
  assert.equal((await run(['connection', 'list'], { env })).code, 1);
});

test('credential rotate names the kind of a row it cannot decrypt', async () => {
  const dbFile = 'oauth-cli-rotate.sqlite';
  const old = `k1:${generateKey()}`;
  const env = baseEnv(old, dbFile);
  const store = await openStore(env);
  await store.setOAuthProvider('google', {
    clientId: 'c',
    clientSecret: 's',
    scopes: ['openid'],
    enabled: true,
  });
  await store.close();
  const lost = await run(['credential', 'rotate'], {
    env: baseEnv(`k2:${generateKey()}`, dbFile),
  });
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, /oauth provider google key k1/);
  assert.ok(!/workspace null/.test(lost.stderr));
});

test('key create takes --scope and --expires, and key list shows them', async () => {
  const env = baseEnv(undefined, 'scoped.sqlite');
  const id = idOf((await run(['workspace', 'create', 'Acme'], { env })).stdout);
  const created = await run(
    [
      'key',
      'create',
      id,
      'agent',
      '--scope',
      'kakao_search.search_places, gmail.*',
      '--expires',
      '2999-01-01',
    ],
    { env },
  );
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /gori_[a-f0-9]{64}/);
  assert.match(
    (await run(['key', 'create', id, 'plain'], { env })).stdout,
    /gori_/,
  );
  const listed = (await run(['key', 'list', id], { env })).stdout;
  assert.match(
    listed,
    /scope=gmail\.\*,kakao_search\.search_places\s+expires=2999-01-01T00:00:00\.000Z\s+agent/,
  );
  assert.match(listed, /scope=all\s+expires=never\s+plain/);
  const bad = await run(['key', 'create', id, 'x', '--scope', 'nope.tool'], {
    env,
  });
  assert.notEqual(bad.code, 0);
});
