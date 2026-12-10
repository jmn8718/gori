import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminService } from '../src/admin/service.js';
import { decodeCursor, encodeCursor } from '../src/admin/index.js';

const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const viewer = { ...owner, role: 'viewer' };
const code = (value) => ({ name: 'AdminError', code: value });

// A fake store plus fake audit wrapper that record every call.
function fakes({
  workspaces = [],
  keys = [],
  env = {},
  usage = 0,
  rate = {},
} = {}) {
  const calls = [];
  const rows = [...workspaces];
  const keyRows = [...keys];
  const store = {
    getWorkspace: async (id) => {
      calls.push(['store.getWorkspace', id]);
      return rows.find((w) => w.id === id) ?? null;
    },
    listWorkspaces: async (options) => {
      calls.push(['store.listWorkspaces', options]);
      return rows.slice(0, options.limit);
    },
    getCallUsage: async (id, period) => {
      calls.push(['store.getCallUsage', id, period]);
      return usage;
    },
    listWorkspaceIntegrations: async () => [],
    listIntegrations: async () => [],
    listProviderCredentials: async () => [],
    listWorkspaceOAuthApps: async () => [],
    listOAuthProviders: async () => [],
    getRateUsage: async (id, minute) => {
      calls.push(['store.getRateUsage', id, minute]);
      return rate;
    },
    countConnections: async () => 0,
    listWorkspacePeople: async () => [],
    listApiKeys: async (id) => {
      calls.push(['store.listApiKeys', id]);
      return keyRows
        .filter((k) => k.workspace_id === id)
        .map(({ workspace_id, ...rest }) => rest);
    },
  };
  const createAudit = (actor) => ({
    setMonthlyCallLimit: async (id, limit) => {
      calls.push(['audit.setMonthlyCallLimit', actor, id, limit]);
      const row = rows.find((w) => w.id === id);
      const previous = row.monthly_call_limit ?? null;
      row.monthly_call_limit = limit;
      return { previous, limit };
    },
    createWorkspace: async (name) => {
      calls.push(['audit.createWorkspace', actor, name]);
      const w = { id: 'w-new', name, created_at: 'now' };
      rows.unshift(w);
      return w;
    },
    createApiKey: async (workspaceId, name, options = {}) => {
      calls.push(['audit.createApiKey', actor, workspaceId, name, options]);
      return {
        id: 'k-new',
        workspace_id: workspaceId,
        name,
        created_at: 'now',
        scope: options.scope ?? null,
        expires_at: options.expiresAt ?? null,
        token: `gori_${'a'.repeat(64)}`,
      };
    },
    revokeApiKey: async (workspaceId, keyId) => {
      calls.push(['audit.revokeApiKey', actor, workspaceId, keyId]);
      keyRows.find((k) => k.id === keyId).revoked_at = 'revoked-now';
    },
  });
  return {
    calls,
    service: createAdminService({ store, createAudit, env }),
    keyRows,
  };
}
const ws = (id, createdAt = '2026-11-01T00:00:00.000Z') => ({
  id,
  name: id,
  created_at: createdAt,
});

test('every method authorizes first and touches nothing when denied', async () => {
  const { calls, service } = fakes({ workspaces: [ws('a')] });
  const attempts = [
    () => service.me(viewer),
    () => service.listProviders(viewer),
    () => service.listWorkspaces(viewer, {}),
    () => service.createWorkspace(viewer, { name: 'x' }),
    () => service.getWorkspace(viewer, 'a'),
    () => service.listApiKeys(viewer, 'a'),
    () => service.createApiKey(viewer, 'a', { name: 'x' }),
    () => service.revokeApiKey(viewer, 'a', 'k'),
    () => service.setQuota(viewer, 'a', { monthly_call_limit: 1 }),
  ];
  for (const attempt of attempts)
    await assert.rejects(attempt, code('forbidden'));
  assert.deepEqual(calls, []);
});

test('me returns the principal', async () => {
  assert.deepEqual(await fakes().service.me(owner), {
    kind: 'admin',
    actor: 'admin-key',
    role: 'owner',
  });
});

test('listProviders returns ids and field names, never secrets', async () => {
  const providers = await fakes().service.listProviders(owner);
  assert.deepEqual(providers, [
    { id: 'kakao_search', fields: ['restApiKey'] },
    { id: 'dart', fields: ['apiKey'] },
  ]);
});

test('listWorkspaces sets next_cursor only when more rows exist and passes the decoded cursor on', async () => {
  const { calls, service } = fakes({
    workspaces: [
      ws('c', '2026-11-03T00:00:00.000Z'),
      ws('b', '2026-11-02T00:00:00.000Z'),
      ws('a'),
    ],
  });
  const first = await service.listWorkspaces(owner, { limit: '2' });
  assert.deepEqual(
    first.items.map((w) => w.id),
    ['c', 'b'],
  );
  assert.deepEqual(decodeCursor(first.next_cursor, 'workspaces'), {
    t: '2026-11-02T00:00:00.000Z',
    id: 'b',
  });
  assert.deepEqual(calls.at(-1), [
    'store.listWorkspaces',
    { limit: 3, cursor: null },
  ]);
  const all = await service.listWorkspaces(owner, { limit: '3' });
  assert.equal(all.next_cursor, null);
  const cursor = encodeCursor({ t: 'T', id: 'I' }, 'workspaces');
  await service.listWorkspaces(owner, { limit: '2', cursor });
  assert.deepEqual(calls.at(-1), [
    'store.listWorkspaces',
    { limit: 3, cursor: { t: 'T', id: 'I' } },
  ]);
  await assert.rejects(
    () => service.listWorkspaces(owner, { cursor: 'nope!' }),
    code('invalid_input'),
  );
  await assert.rejects(
    () => service.listWorkspaces(owner, { limit: '0' }),
    code('invalid_input'),
  );
});

test('createWorkspace validates the name and audits as the principal actor', async () => {
  const { calls, service } = fakes();
  const created = await service.createWorkspace(owner, { name: '  Acme ' });
  assert.equal(created.name, 'Acme');
  assert.deepEqual(calls.at(-1), [
    'audit.createWorkspace',
    'admin-key',
    'Acme',
  ]);
  for (const bad of [undefined, {}, { name: '' }, { name: 'x'.repeat(101) }])
    await assert.rejects(
      () => service.createWorkspace(owner, bad),
      code('invalid_input'),
    );
});

test('getWorkspace returns the workspace or not_found', async () => {
  const { service } = fakes({ workspaces: [ws('a')] });
  assert.equal((await service.getWorkspace(owner, 'a')).id, 'a');
  assert.equal(
    'monthly_call_limit' in (await service.getWorkspace(owner, 'a')),
    false,
    'the limit is reported inside quota only',
  );
  await assert.rejects(
    () => service.getWorkspace(owner, 'missing'),
    code('not_found'),
  );
  await assert.rejects(
    () => service.getWorkspace(owner, ''),
    code('invalid_input'),
  );
});

test('key methods throw not_found for an unknown workspace', async () => {
  const { service } = fakes();
  await assert.rejects(
    () => service.listApiKeys(owner, 'missing'),
    code('not_found'),
  );
  await assert.rejects(
    () => service.createApiKey(owner, 'missing', { name: 'x' }),
    code('not_found'),
  );
  await assert.rejects(
    () => service.revokeApiKey(owner, 'missing', 'k'),
    code('not_found'),
  );
});

test('createApiKey returns the token once and listApiKeys never does', async () => {
  const { service } = fakes({ workspaces: [ws('a')] });
  const created = await service.createApiKey(owner, 'a', { name: 'agent' });
  assert.deepEqual(Object.keys(created).sort(), [
    'created_at',
    'expires_at',
    'id',
    'name',
    'scope',
    'token',
  ]);
  assert.match(created.token, /^gori_[a-f0-9]{64}$/);
  const listed = await service.listApiKeys(owner, 'a');
  assert.ok(!JSON.stringify(listed).includes('gori_'));
  await assert.rejects(
    () => service.createApiKey(owner, 'a', { name: '' }),
    code('invalid_input'),
  );
});

test('revokeApiKey is not_found for a key in another workspace and leaves it active', async () => {
  const { service, keyRows, calls } = fakes({
    workspaces: [ws('a'), ws('b')],
    keys: [
      {
        id: 'k1',
        workspace_id: 'b',
        name: 'n',
        created_at: 't',
        revoked_at: null,
      },
    ],
  });
  await assert.rejects(
    () => service.revokeApiKey(owner, 'a', 'k1'),
    code('not_found'),
  );
  assert.equal(keyRows[0].revoked_at, null);
  assert.ok(!calls.some((call) => call[0] === 'audit.revokeApiKey'));
});

test('revokeApiKey revokes once and is idempotent', async () => {
  const { service, calls } = fakes({
    workspaces: [ws('a')],
    keys: [
      {
        id: 'k1',
        workspace_id: 'a',
        name: 'n',
        created_at: 't',
        revoked_at: null,
      },
    ],
  });
  assert.deepEqual(await service.revokeApiKey(owner, 'a', 'k1'), {
    id: 'k1',
    revoked_at: 'revoked-now',
  });
  assert.deepEqual(await service.revokeApiKey(owner, 'a', 'k1'), {
    id: 'k1',
    revoked_at: 'revoked-now',
  });
  assert.equal(
    calls.filter((call) => call[0] === 'audit.revokeApiKey').length,
    1,
  );
});

// ---- Task 4: credentials, usage, executions, audit ----
function fakes2({ store = {}, audit = {}, workspaces = [ws('a')] } = {}) {
  const calls = [];
  const baseStore = {
    getWorkspace: async (id) => workspaces.find((w) => w.id === id) ?? null,
    listProviderCredentials: async (id) => {
      calls.push(['store.listProviderCredentials', id]);
      return [
        {
          id: 'c1',
          provider: 'kakao_search',
          label: 'Main',
          key_id: 'k1',
          created_at: 'u',
          updated_at: 'u',
        },
      ];
    },
    summarizeUsage: async (options) => {
      calls.push(['store.summarizeUsage', options]);
      return [
        {
          key: '2026-11-01',
          count: 1,
          success: 1,
          error: 0,
          avg_duration_ms: 5,
        },
      ];
    },
    listExecutions: async (options) => {
      calls.push(['store.listExecutions', options]);
      return [];
    },
    listAuditEvents: async (options) => {
      calls.push(['store.listAuditEvents', options]);
      return [];
    },
  };
  const baseAudit = {
    addProviderCredentials: async (workspaceId, provider, label, secrets) => {
      calls.push(['audit.add', workspaceId, provider, label, secrets]);
      return {
        id: 'c2',
        provider,
        label,
        key_id: 'k1',
        created_at: 'now',
        updated_at: 'now',
      };
    },
    updateProviderCredentials: async (workspaceId, id, changes) => {
      calls.push(['audit.update', workspaceId, id, changes]);
      return id === 'c1'
        ? {
            id,
            provider: 'kakao_search',
            label: changes.label ?? 'Main',
            key_id: 'k1',
            created_at: 'u',
            updated_at: 'now',
            previous_label: 'Main',
          }
        : null;
    },
    deleteProviderCredentials: async (workspaceId, id) => {
      calls.push(['audit.delete', workspaceId, id]);
      return id === 'c1' ? { provider: 'kakao_search', label: 'Main' } : null;
    },
    rotateCredentials: async () => {
      calls.push(['audit.rotate']);
      return {
        rotated: 2,
        failed: [{ workspace_id: 'a', provider: 'dart', key_id: 'k0' }],
      };
    },
  };
  const createAudit = (actor) => {
    calls.push(['createAudit', actor]);
    return { ...baseAudit, ...audit };
  };
  return {
    calls,
    service: createAdminService({
      store: { ...baseStore, ...store },
      createAudit,
    }),
  };
}
const named = (name, message) => Object.assign(new Error(message), { name });

test('credential, usage and history methods authorize first', async () => {
  const { calls, service } = fakes2();
  for (const attempt of [
    () => service.listCredentials(viewer, 'a'),
    () =>
      service.addCredentials(viewer, 'a', {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'k' },
      }),
    () => service.updateCredentials(viewer, 'a', 'c1', { label: 'X' }),
    () => service.deleteCredentials(viewer, 'a', 'c1'),
    () => service.rotateCredentials(viewer),
    () => service.usageSummary(viewer, {}),
    () => service.listExecutions(viewer, {}),
    () => service.listAuditEvents(viewer, {}),
  ])
    await assert.rejects(attempt, code('forbidden'));
  assert.deepEqual(calls, []);
});

test('addCredentials and updateCredentials reject bad providers, labels and secrets without echoing values', async () => {
  const { calls, service } = fakes2();
  const attempts = [
    ['Naver', { clientId: 'S3CRET', clientSecret: 'S3CRET' }],
    ['line', {}],
    ['kakao_search', []],
    ['kakao_search', null],
    ['kakao_search', 'S3CRET'],
    ['kakao_search', { restApiKey: 'S3CRET', extra: 'S3CRET' }],
    ['kakao_search', { restApiKey: '' }],
    ['kakao_search', { restApiKey: 5 }],
    ['dart', { restApiKey: 'S3CRET' }],
  ];
  const rejected = async (attempt) =>
    assert.rejects(attempt, (error) => {
      assert.equal(error.code, 'invalid_input');
      assert.ok(!error.message.includes('S3CRET'), error.message);
      return true;
    });
  for (const [provider, secrets] of attempts)
    await rejected(() =>
      service.addCredentials(owner, 'a', { provider, label: 'Main', secrets }),
    );
  // The stored connection is Kakao's, so Kakao's fields are the ones checked.
  await rejected(() =>
    service.updateCredentials(owner, 'a', 'c1', {
      secrets: { apiKey: 'S3CRET' },
    }),
  );
  for (const label of ['', ' ', 'x'.repeat(101), 5])
    await rejected(() =>
      service.addCredentials(owner, 'a', {
        provider: 'kakao_search',
        label,
        secrets: { restApiKey: 'S3CRET' },
      }),
    );
  await rejected(() => service.addCredentials(owner, 'a', null));
  await rejected(() => service.updateCredentials(owner, 'a', 'c1', {}));
  assert.ok(
    !calls.some(
      (call) => call[0] === 'audit.add' || call[0] === 'audit.update',
    ),
  );
});

test('addCredentials saves trimmed secrets through the audit wrapper and never returns them', async () => {
  const { calls, service } = fakes2();
  const result = await service.addCredentials(owner, 'a', {
    provider: 'kakao_search',
    label: ' Main ',
    secrets: { restApiKey: '  S3CRET  ' },
  });
  assert.deepEqual(result, {
    id: 'c2',
    provider: 'kakao_search',
    label: 'Main',
    created_at: 'now',
    updated_at: 'now',
  });
  assert.deepEqual(
    calls.filter((call) => call[0] === 'audit.add'),
    [['audit.add', 'a', 'kakao_search', 'Main', { restApiKey: 'S3CRET' }]],
  );
  assert.deepEqual(
    calls.find((call) => call[0] === 'createAudit'),
    ['createAudit', 'admin-key'],
  );
  await assert.rejects(
    () =>
      service.addCredentials(owner, 'missing', {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'k' },
      }),
    code('not_found'),
  );
  const taken = fakes2({
    audit: {
      addProviderCredentials: async () => {
        throw new TypeError('Label already used');
      },
    },
  });
  await assert.rejects(
    () =>
      taken.service.addCredentials(owner, 'a', {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'k' },
      }),
    code('label_taken'),
  );
});

test('updateCredentials renames or replaces one connection, and 404s an unknown one', async () => {
  const { calls, service } = fakes2();
  assert.deepEqual(
    await service.updateCredentials(owner, 'a', 'c1', {
      label: 'Spare',
      secrets: { restApiKey: ' new ' },
    }),
    {
      id: 'c1',
      provider: 'kakao_search',
      label: 'Spare',
      created_at: 'u',
      updated_at: 'now',
    },
  );
  assert.deepEqual(
    calls.filter((call) => call[0] === 'audit.update'),
    [
      [
        'audit.update',
        'a',
        'c1',
        { label: 'Spare', secrets: { restApiKey: 'new' } },
      ],
    ],
  );
  await assert.rejects(
    () => service.updateCredentials(owner, 'a', 'c9', { label: 'X' }),
    code('not_found'),
  );
  const taken = fakes2({
    audit: {
      updateProviderCredentials: async () => {
        throw new TypeError('Label already used');
      },
    },
  });
  await assert.rejects(
    () => taken.service.updateCredentials(owner, 'a', 'c1', { label: 'X' }),
    code('label_taken'),
  );
});

test('deleteCredentials removes one connection and 404s an unknown one', async () => {
  const { service } = fakes2();
  assert.deepEqual(await service.deleteCredentials(owner, 'a', 'c1'), {
    id: 'c1',
  });
  await assert.rejects(
    () => service.deleteCredentials(owner, 'a', 'c9'),
    code('not_found'),
  );
  await assert.rejects(
    () => service.deleteCredentials(owner, 'missing', 'c1'),
    code('not_found'),
  );
});

test('rotateCredentials returns failed rows and still resolves', async () => {
  const { service } = fakes2();
  assert.deepEqual(await service.rotateCredentials(owner), {
    rotated: 2,
    failed: [{ workspace_id: 'a', provider: 'dart', key_id: 'k0' }],
  });
});

test('listCredentials returns metadata only', async () => {
  const { service } = fakes2();
  const list = await service.listCredentials(owner, 'a');
  assert.deepEqual(Object.keys(list[0]).sort(), [
    'created_at',
    'id',
    'key_id',
    'label',
    'provider',
    'updated_at',
  ]);
  await assert.rejects(
    () => service.listCredentials(owner, 'missing'),
    code('not_found'),
  );
});

test('store failures map to credentials_not_configured and credential_unavailable; others propagate', async () => {
  const noKeys = fakes2({
    audit: {
      addProviderCredentials: async () => {
        throw new TypeError('Encryption keys are not configured');
      },
    },
    store: {
      listProviderCredentials: async () => {
        throw new TypeError('Encryption keys are not configured');
      },
    },
  });
  await assert.rejects(
    () =>
      noKeys.service.addCredentials(owner, 'a', {
        provider: 'kakao_search',
        label: 'Main',
        secrets: { restApiKey: 'k' },
      }),
    code('credentials_not_configured'),
  );
  const unreadable = fakes2({
    audit: {
      rotateCredentials: async () => {
        throw named('CredentialUnavailableError', 'x');
      },
    },
  });
  await assert.rejects(
    () => unreadable.service.rotateCredentials(owner),
    code('credential_unavailable'),
  );
  const down = new Error('db down');
  const failing = fakes2({
    audit: {
      deleteProviderCredentials: async () => {
        throw down;
      },
    },
  });
  await assert.rejects(
    () => failing.service.deleteCredentials(owner, 'a', 'c1'),
    (error) => error === down,
  );
});

test('usageSummary maps the workspace filter and validates its inputs', async () => {
  const { calls, service } = fakes2();
  await service.usageSummary(owner, {
    groupBy: 'tool',
    since: '2026-11-01',
    until: '2026-11-08',
  });
  assert.deepEqual(calls.at(-1), [
    'store.summarizeUsage',
    {
      workspaceId: undefined,
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-11-08T00:00:00.000Z',
      groupBy: 'tool',
    },
  ]);
  await service.usageSummary(owner, { workspaceId: 'operator' });
  assert.equal(calls.at(-1)[1].workspaceId, null);
  assert.equal(calls.at(-1)[1].groupBy, 'day');
  await service.usageSummary(owner, { workspaceId: 'a' });
  assert.equal(calls.at(-1)[1].workspaceId, 'a');
  await assert.rejects(
    () => service.usageSummary(owner, { groupBy: 'hour' }),
    code('invalid_input'),
  );
  await assert.rejects(
    () => service.usageSummary(owner, { since: 'Nov 8' }),
    code('invalid_input'),
  );
});

test('listExecutions and listAuditEvents page with next_cursor and reject a malformed cursor', async () => {
  const rows = [
    { id: 'r3', started_at: '2026-11-03', created_at: '2026-11-03' },
    { id: 'r2', started_at: '2026-11-02', created_at: '2026-11-02' },
    { id: 'r1', started_at: '2026-11-01', created_at: '2026-11-01' },
  ];
  const { service } = fakes2({
    store: {
      listExecutions: async (options) => rows.slice(0, options.limit),
      listAuditEvents: async (options) => rows.slice(0, options.limit),
    },
  });
  const executions = await service.listExecutions(owner, {
    limit: '2',
    workspaceId: 'operator',
  });
  assert.deepEqual(
    executions.items.map((r) => r.id),
    ['r3', 'r2'],
  );
  assert.deepEqual(
    decodeCursor(executions.next_cursor, 'executions:operator'),
    { t: '2026-11-02', id: 'r2' },
  );
  const events = await service.listAuditEvents(owner, { limit: '3' });
  assert.equal(events.next_cursor, null);
  assert.deepEqual(
    decodeCursor(
      (await service.listAuditEvents(owner, { limit: '1' })).next_cursor,
      'audit',
    ),
    { t: '2026-11-03', id: 'r3' },
  );
  for (const method of ['listExecutions', 'listAuditEvents']) {
    await assert.rejects(
      () =>
        service[method](owner, {
          cursor: Buffer.from('{"t":1}').toString('base64url'),
        }),
      code('invalid_input'),
    );
  }
  // A cursor from another list is rejected, not silently applied.
  const foreign = encodeCursor({ t: 'T', id: 'I' }, 'workspaces');
  for (const method of ['listExecutions', 'listAuditEvents'])
    await assert.rejects(
      () => service[method](owner, { cursor: foreign }),
      code('invalid_input'),
    );
});

test('an executions or audit cursor is bound to its workspace filter; an unfiltered list stays unbound', async () => {
  const rows = [
    { id: 'r2', started_at: '2026-11-02', created_at: '2026-11-02' },
    { id: 'r1', started_at: '2026-11-01', created_at: '2026-11-01' },
  ];
  const { service } = fakes2({
    workspaces: [ws('a'), ws('b')],
    store: {
      listExecutions: async (options) => rows.slice(0, options.limit),
      listAuditEvents: async (options) => rows.slice(0, options.limit),
    },
  });
  for (const method of ['listExecutions', 'listAuditEvents']) {
    const fromB = (
      await service[method](owner, { workspaceId: 'b', limit: '1' })
    ).next_cursor;
    await assert.rejects(
      () => service[method](owner, { workspaceId: 'a', cursor: fromB }),
      code('invalid_input'),
    );
    await assert.rejects(
      () => service[method](owner, { cursor: fromB }),
      code('invalid_input'),
    );
    assert.ok(
      (await service[method](owner, { workspaceId: 'b', cursor: fromB })).items,
    );
    const all = (await service[method](owner, { limit: '1' })).next_cursor;
    await assert.rejects(
      () => service[method](owner, { workspaceId: 'a', cursor: all }),
      code('invalid_input'),
    );
    assert.ok((await service[method](owner, { cursor: all })).items);
  }
});

test('getWorkspace reports the quota: workspace limit, default limit, or none', async () => {
  const period = new Date().toISOString().slice(0, 7);
  const own = await fakes({
    workspaces: [{ ...ws('a'), monthly_call_limit: 100 }],
    usage: 40,
    env: { GORI_DEFAULT_MONTHLY_CALLS: '10' },
  }).service.getWorkspace(owner, 'a');
  assert.deepEqual(
    { ...own.quota, resets_at: typeof own.quota.resets_at },
    {
      limit: 100,
      source: 'workspace',
      period,
      used: 40,
      remaining: 60,
      resets_at: 'string',
    },
  );
  const inherited = await fakes({
    workspaces: [ws('a')],
    usage: 4,
    env: { GORI_DEFAULT_MONTHLY_CALLS: '10' },
  }).service.getWorkspace(owner, 'a');
  assert.deepEqual(
    [inherited.quota.limit, inherited.quota.source, inherited.quota.remaining],
    [10, 'env', 6],
  );
  const none = await fakes({
    workspaces: [ws('a')],
    usage: 3,
  }).service.getWorkspace(owner, 'a');
  assert.deepEqual(
    [
      none.quota.limit,
      none.quota.source,
      none.quota.used,
      none.quota.remaining,
    ],
    [null, null, 3, null],
  );
  const over = await fakes({
    workspaces: [{ ...ws('a'), monthly_call_limit: 2 }],
    usage: 5,
  }).service.getWorkspace(owner, 'a');
  assert.equal(over.quota.remaining, 0, 'remaining never goes negative');
});
test('setQuota sets and clears the override through the audit wrapper and returns the quota', async () => {
  const { service, calls } = fakes({
    workspaces: [ws('a')],
    env: { GORI_DEFAULT_MONTHLY_CALLS: '10' },
  });
  const set = await service.setQuota(owner, 'a', { monthly_call_limit: 0 });
  assert.deepEqual([set.limit ?? set.quota?.limit], [0]);
  assert.ok(
    calls.some(
      (call) =>
        call[0] === 'audit.setMonthlyCallLimit' &&
        call[1] === 'admin-key' &&
        call[2] === 'a' &&
        call[3] === 0,
    ),
  );
  const cleared = await service.setQuota(owner, 'a', {
    monthly_call_limit: null,
  });
  assert.deepEqual([cleared.limit, cleared.source], [10, 'env']);
});
test('setQuota rejects bad values and unknown workspaces before writing', async () => {
  const { service, calls } = fakes({ workspaces: [ws('a')] });
  for (const input of [
    undefined,
    null,
    {},
    { monthly_call_limit: -1 },
    { monthly_call_limit: '7' },
    { monthly_call_limit: 1.5 },
    { monthly_call_limit: true },
    [],
  ]) {
    await assert.rejects(
      () => service.setQuota(owner, 'a', input),
      code('invalid_input'),
    );
  }
  await assert.rejects(
    () => service.setQuota(owner, 'missing', { monthly_call_limit: 1 }),
    code('not_found'),
  );
  assert.ok(!calls.some((call) => call[0] === 'audit.setMonthlyCallLimit'));
});
test('setQuota rejects a limit above the PostgreSQL integer maximum', async () => {
  const { service } = fakes({ workspaces: [ws('a')] });
  await assert.rejects(
    () => service.setQuota(owner, 'a', { monthly_call_limit: 2147483648 }),
    code('invalid_input'),
  );
  await service.setQuota(owner, 'a', { monthly_call_limit: 2147483647 });
});

test('createApiKey stores scope and expiry and returns them once with the token', async () => {
  const { service, calls } = fakes({ workspaces: [ws('a')] });
  const created = await service.createApiKey(owner, 'a', {
    name: 'agent',
    scope: ['kakao_search.search_places', 'gmail.*'],
    expires_at: '2999-01-01T09:00:00+09:00',
  });
  assert.deepEqual(
    [created.scope, created.expires_at],
    [['gmail.*', 'kakao_search.search_places'], '2999-01-01T00:00:00.000Z'],
  );
  assert.deepEqual(
    calls.find((call) => call[0] === 'audit.createApiKey').slice(4),
    [
      {
        scope: ['gmail.*', 'kakao_search.search_places'],
        expiresAt: '2999-01-01T00:00:00.000Z',
      },
    ],
  );
});

test('createApiKey rejects a bad scope or expiry with invalid_input and creates nothing', async () => {
  const { service, calls } = fakes({ workspaces: [ws('a')] });
  for (const input of [
    { scope: [] },
    { scope: ['nope.tool'] },
    { scope: 'gmail.*' },
    { expires_at: '2000-01-01T00:00:00Z' },
    { expires_at: 'soon' },
  ]) {
    await assert.rejects(
      () => service.createApiKey(owner, 'a', { name: 'agent', ...input }),
      code('invalid_input'),
      JSON.stringify(input),
    );
  }
  assert.ok(!calls.some((call) => call[0] === 'audit.createApiKey'));
});

test('listTools returns id, provider, title, summary, description and input schema for the catalog', async () => {
  const { service } = fakes();
  const listed = await service.listTools(owner);
  assert.deepEqual(
    listed.map((tool) => tool.id),
    [
      'kakao_search.search_places',
      'kakao_search.search_address',
      'dart.list_disclosures',
      'dart.get_company',
      'dart.get_financial_accounts',
      'dart.get_financial_statements',
      'dart.get_financial_ratios',
      'dart.get_dividends',
      'dart.get_executives',
      'dart.get_employees',
      'dart.get_largest_shareholders',
      'dart.get_capital_changes',
      'dart.get_treasury_stock',
      'dart.get_major_holdings',
      'dart.get_insider_holdings',
      'gmail.search_messages',
      'gmail.get_message',
      'gmail.send_email',
      'gmail.forward_message',
      'gmail.create_draft',
      'gmail.send_draft',
      'gmail.delete_draft',
      'gmail.modify_labels',
      'gmail.trash_message',
      'gmail.list_labels',
      'youtube.search_videos',
      'youtube.get_video',
      'youtube.list_my_videos',
      'youtube.get_channel',
      'youtube.list_channel_videos',
      'youtube.list_playlists',
      'youtube.list_playlist_items',
      'youtube.list_subscriptions',
      'youtube.list_categories',
      'youtube.create_playlist',
      'youtube.update_playlist',
      'youtube.delete_playlist',
      'youtube.add_playlist_item',
      'youtube.delete_playlist_item',
      'youtube.update_video',
      'youtube.delete_video',
      'youtube.rate_video',
      'youtube.list_comment_threads',
      'youtube.post_comment',
      'youtube.reply_to_comment',
      'youtube.delete_comment',
      'youtube.moderate_comment',
      'instagram.get_profile',
      'instagram.list_media',
      'instagram.get_media',
      'instagram.list_media_children',
      'instagram.list_comments',
      'instagram.list_comment_replies',
      'instagram.get_media_insights',
      'instagram.get_account_insights',
      'instagram.get_publishing_limit',
      'instagram.create_post',
      'instagram.reply_to_comment',
      'instagram.hide_comment',
      'instagram.delete_comment',
      'kakao.get_profile',
      'kakao.list_calendars',
      'kakao.list_calendar_events',
      'kakao.send_to_me',
      'kakao.list_friends',
      'kakao.send_to_friends',
      'kakao.create_calendar_event',
      'kakao.update_calendar_event',
      'kakao.delete_calendar_event',
      'naver.get_profile',
      'naver.create_calendar_event',
    ],
  );
  assert.deepEqual(Object.keys(listed[0]).sort(), [
    'description',
    'id',
    'inputSchema',
    'provider',
    'summary',
    'title',
  ]);
  assert.deepEqual(listed[0].inputSchema.required, ['query']);
  const send = listed.find((tool) => tool.id === 'gmail.send_email');
  assert.deepEqual(
    send.scope,
    ['https://www.googleapis.com/auth/gmail.send'],
    'an account tool names the permissions it needs, as a list',
  );
  assert.ok(
    !('scope' in listed.find((tool) => tool.id === 'naver.get_profile')),
    'no scope: no field',
  );
  await assert.rejects(() =>
    service.listTools({ kind: 'admin', actor: 'x', role: 'nobody' }),
  );
});

test("getWorkspace reports each provider's limit and this minute's use", async () => {
  const { service, calls } = fakes({
    workspaces: [ws('a')],
    env: { GORI_RATE_LIMITS: 'dart:0' },
    rate: { kakao_search: 3 },
  });
  const workspace = await service.getWorkspace(owner, 'a');
  assert.deepEqual(workspace.rate_limits, {
    dart: { limit: 0, used: 0, source: 'env' },
    gmail: { limit: 60, used: 0, source: 'builtin' },
    kakao_search: { limit: 60, used: 3, source: 'builtin' },
    instagram: { limit: 60, used: 0, source: 'builtin' },
    kakao: { limit: 60, used: 0, source: 'builtin' },
    naver: { limit: 60, used: 0, source: 'builtin' },
    youtube: { limit: 60, used: 0, source: 'builtin' },
  });
  assert.match(
    calls.find((call) => call[0] === 'store.getRateUsage')[2],
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/,
  );
});
