import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../src/run.js';
import { tools } from '../src/tools.js';
import { approvalBody } from '../src/approvals.js';

// A write-marked copy of a real Kakao tool, so the real parse and run paths execute (runners are looked up by id).
const TOOL = 'kakao.list_calendars';
const catalog = tools.map((tool) =>
  tool.id === TOOL ? { ...tool, access: 'write', approval: 'required' } : tool,
);
const principal = {
  kind: 'workspace',
  workspaceId: 'w1',
  apiKeyId: 'k1',
  integrations: new Set(['kakao']),
  credentials: { get: async () => null },
};

const counting = () => {
  const fetcher = async () => {
    fetcher.calls += 1;
    return Response.json({ calendars: [], subscribe_calendars: [] });
  };
  fetcher.calls = 0;
  return fetcher;
};
const fakeKeys = () => {
  const rows = new Map();
  const calls = { get: 0, claim: 0, finish: [], release: 0 };
  return {
    rows,
    calls,
    get: async (key) => {
      calls.get += 1;
      return rows.get(key) ?? null;
    },
    claim: async ({ key, fingerprint, toolId }) => {
      if (rows.has(key)) return { claimed: false, existing: rows.get(key) };
      rows.set(key, {
        key,
        fingerprint,
        toolId,
        executionId: null,
        httpStatus: null,
        errorCode: null,
        approvalId: null,
        finishedAt: null,
      });
      return { claimed: true };
    },
    finish: async (key, outcome) => {
      calls.finish.push(outcome);
      Object.assign(rows.get(key), outcome, {
        finishedAt: new Date().toISOString(),
      });
    },
    release: async (key) => {
      calls.release += 1;
      if (rows.get(key)?.finishedAt === null) rows.delete(key);
    },
  };
};
// Any use of this fake fails the test: approved runs must never touch idempotency.
const untouchable = new Proxy(
  {},
  {
    get: (_, name) => {
      throw new Error(`idempotency.${String(name)} used`);
    },
  },
);
const fakeQuota = ({ allowed = true } = {}) => {
  const quota = {
    held: 0,
    reserves: 0,
    limit: 10,
    reserve: async () => {
      quota.reserves += 1;
      if (allowed) quota.held += 1;
      return { allowed, used: allowed ? 1 : 10 };
    },
    release: async () => {
      quota.held -= 1;
    },
  };
  return quota;
};
const fakeApprovals = ({
  policies = {},
  accountRef = 'acct-1',
  instanceDefault,
} = {}) => {
  const rows = new Map();
  const approvals = {
    policies: async () => policies,
    instanceDefault,
    rows,
    created: [],
    create: async (args) => {
      if (!accountRef) return null;
      const id = `apr_${rows.size + 1}`;
      approvals.created.push(args);
      rows.set(id, {
        id,
        toolId: args.toolId,
        status: 'pending',
        expiresAt: new Date(Date.now() + 900000).toISOString(),
        executionId: null,
        errorCode: null,
      });
      return { id, token: `t-${id}`, expiresAt: rows.get(id).expiresAt };
    },
    get: async (id) => rows.get(id) ?? null,
  };
  return approvals;
};
const resolver = (
  found = {
    ok: true,
    connectionId: 'c1',
    accessToken: 'tok',
    accountRef: 'acct-1',
  },
) => ({ resolve: async () => found });

const base = (over) => ({
  principal,
  toolId: TOOL,
  input: {},
  channel: 'http',
  catalog,
  log: () => {},
  connections: resolver(),
  ...over,
});

test('a write that needs approval is held: no provider call, quota given back, key finished with the approval', async () => {
  const fetcher = counting();
  const quota = fakeQuota();
  const idempotency = fakeKeys();
  const approvals = fakeApprovals();
  const events = [];
  const recorded = [];
  let rated = 0;
  const rateLimit = {
    limits: { kakao: 10 },
    reserve: async () => {
      rated += 1;
      return { allowed: true };
    },
  };
  const result = await runTool(
    base({
      fetcher,
      quota,
      idempotency,
      approvals,
      rateLimit,
      idempotencyKey: 'k-1',
      audit: async (event) => {
        events.push(event);
      },
      recordExecution: async (event) => {
        recorded.push(event);
      },
    }),
  );
  assert.equal(result.status, 202);
  assert.equal(result.pending.approvalId, 'apr_1');
  assert.equal(result.pending.token, 't-apr_1');
  assert.equal(result.executionId, undefined);
  assert.equal(fetcher.calls, 0);
  assert.deepEqual([quota.reserves, quota.held, rated], [1, 0, 1]);
  assert.deepEqual(idempotency.calls.finish, [
    {
      executionId: null,
      httpStatus: 202,
      errorCode: null,
      approvalId: 'apr_1',
    },
  ]);
  assert.equal(recorded.length, 0);
  assert.deepEqual(events, [
    {
      action: 'approval.requested',
      targetId: 'apr_1',
      details: {
        approval_id: 'apr_1',
        tool_id: TOOL,
        connection_id: 'c1',
        api_key_id: 'k1',
      },
    },
  ]);
  assert.equal(approvals.created[0].connectionId, 'c1');
  assert.equal(approvals.created[0].idempotencyKey, 'k-1');
  assert.ok(approvals.created[0].fingerprint);
});

test('a workspace policy of none runs the write directly', async () => {
  const fetcher = counting();
  const result = await runTool(
    base({
      fetcher,
      idempotency: fakeKeys(),
      approvals: fakeApprovals({ policies: { [TOOL]: 'none' } }),
      idempotencyKey: 'k-1',
    }),
  );
  assert.equal(result.status, 200);
  assert.equal(fetcher.calls, 1);
});

test('a retry while pending replays 202 with the same approval; after it settles it replays 200', async () => {
  const fetcher = counting();
  const idempotency = fakeKeys();
  const approvals = fakeApprovals();
  const call = () =>
    runTool(base({ fetcher, idempotency, approvals, idempotencyKey: 'k-1' }));
  await call();
  const again = await call();
  assert.deepEqual(
    [again.status, again.replayed, again.approval.id],
    [202, true, 'apr_1'],
  );
  assert.equal(approvals.created.length, 1);
  Object.assign(approvals.rows.get('apr_1'), {
    status: 'approved',
    executionId: 'e1',
  });
  const settled = await call();
  assert.deepEqual(
    [
      settled.status,
      settled.replayed,
      settled.approval.status,
      settled.executionId,
    ],
    [200, true, 'approved', 'e1'],
  );
  assert.equal(fetcher.calls, 0);
});

test('a retry after a pending approval expired replays 200 with expired', async () => {
  const fetcher = counting();
  const idempotency = fakeKeys();
  const approvals = fakeApprovals();
  const call = () =>
    runTool(base({ fetcher, idempotency, approvals, idempotencyKey: 'k-1' }));
  await call();
  approvals.rows.get('apr_1').expiresAt = new Date(
    Date.now() - 1000,
  ).toISOString();
  const again = await call();
  assert.deepEqual(
    [again.status, again.replayed, approvalBody(again.approval).status],
    [200, true, 'expired'],
  );
  assert.equal(fetcher.calls, 0);
});

test('a different input with the same key is still idempotency_key_reused', async () => {
  const idempotency = fakeKeys();
  const approvals = fakeApprovals();
  await runTool(base({ idempotency, approvals, idempotencyKey: 'k-1' }));
  const result = await runTool(
    base({
      idempotency,
      approvals,
      idempotencyKey: 'k-1',
      input: { connection: 'other' },
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [422, 'idempotency_key_reused'],
  );
});

test('a connection that cannot be approved is refused, its quota and key released', async () => {
  const fetcher = counting();
  const quota = fakeQuota();
  const idempotency = fakeKeys();
  const result = await runTool(
    base({
      fetcher,
      quota,
      idempotency,
      approvals: fakeApprovals({ accountRef: null }),
      idempotencyKey: 'k-1',
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_not_approvable'],
  );
  assert.equal(fetcher.calls, 0);
  assert.equal(quota.held, 0);
  assert.equal(idempotency.calls.release, 1);
  assert.equal(idempotency.rows.size, 0);
});

test('a write that needs approval is refused when there is no approvals service', async () => {
  const fetcher = counting();
  const result = await runTool(
    base({ fetcher, idempotency: fakeKeys(), idempotencyKey: 'k-1' }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_not_approvable'],
  );
  assert.equal(fetcher.calls, 0);
});

test('an approved run calls the provider once, records and audits it, and never touches idempotency', async () => {
  const fetcher = counting();
  const events = [];
  const recorded = [];
  let rated = 0;
  const rateLimit = {
    limits: { kakao: 10 },
    reserve: async () => {
      rated += 1;
      return { allowed: true };
    },
  };
  const result = await runTool(
    base({
      fetcher,
      quota: fakeQuota(),
      rateLimit,
      idempotency: untouchable,
      approvals: fakeApprovals(),
      approved: { approvalId: 'apr_1', accountRef: 'acct-1' },
      audit: async (event) => {
        events.push(event);
      },
      recordExecution: async (event) => {
        recorded.push(event);
      },
    }),
  );
  assert.equal(result.status, 200);
  assert.equal(fetcher.calls, 1);
  assert.equal(rated, 0);
  assert.equal(recorded.length, 1);
  assert.equal(result.executionId, recorded[0].id);
  assert.deepEqual(
    events.map((event) => event.action),
    ['tool.write'],
  );
});

test('an approved run is refused when the connection now belongs to another account', async () => {
  const fetcher = counting();
  const connections = resolver({
    ok: true,
    connectionId: 'c1',
    accessToken: 'tok',
    accountRef: 'acct-2',
  });
  const result = await runTool(
    base({
      fetcher,
      connections,
      idempotency: untouchable,
      approved: { approvalId: 'apr_1', accountRef: 'acct-1' },
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_not_approvable'],
  );
  assert.equal(fetcher.calls, 0);
});

test('an approved run still honours quota', async () => {
  const fetcher = counting();
  const result = await runTool(
    base({
      fetcher,
      quota: fakeQuota({ allowed: false }),
      idempotency: untouchable,
      approved: { approvalId: 'apr_1', accountRef: 'acct-1' },
    }),
  );
  assert.deepEqual([result.status, result.error], [429, 'quota_exceeded']);
  assert.equal(fetcher.calls, 0);
});

test('an approved run whose connection is gone answers that code', async () => {
  const fetcher = counting();
  const connections = resolver({
    ok: false,
    status: 404,
    error: 'connection_not_found',
  });
  const result = await runTool(
    base({
      fetcher,
      connections,
      idempotency: untouchable,
      approved: { approvalId: 'apr_1', accountRef: 'acct-1' },
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [404, 'connection_not_found'],
  );
  assert.equal(fetcher.calls, 0);
});

// The catalog says 'none'; only a default can hold these.
const quiet = (over) =>
  base({
    catalog: tools.map((tool) =>
      tool.id === TOOL
        ? { ...tool, access: 'write', approval: 'none', ...over }
        : tool,
    ),
    idempotency: fakeKeys(),
    idempotencyKey: 'k-1',
  });

test('a workspace default of required holds a write', async () => {
  const fetcher = counting();
  const result = await runTool({
    ...quiet(),
    fetcher,
    approvals: fakeApprovals({ policies: { '*': 'required' } }),
  });
  assert.equal(result.status, 202);
  assert.equal(fetcher.calls, 0);
});

test('an instance default of required holds a write', async () => {
  const fetcher = counting();
  const result = await runTool({
    ...quiet(),
    fetcher,
    approvals: fakeApprovals({ instanceDefault: 'required' }),
  });
  assert.equal(result.status, 202);
  assert.equal(fetcher.calls, 0);
});

test('a required default on a non-approvable tool refuses', async () => {
  const fetcher = counting();
  const result = await runTool({
    ...quiet({ connection: { provider: 'nobody', scope: 'x' } }),
    fetcher,
    approvals: fakeApprovals({ policies: { '*': 'required' } }),
  });
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_not_approvable'],
  );
  assert.equal(fetcher.calls, 0);
});

// A write-marked copy of a key-based tool: workspace members approve it on the dashboard (#77).
const KEYED = 'dart.get_company';
const keyedCatalog = tools.map((tool) =>
  tool.id === KEYED ? { ...tool, access: 'write', approval: 'required' } : tool,
);
const keyedPrincipal = (refs = { a: 'pc_a', b: 'pc_b' }) => ({
  kind: 'workspace',
  workspaceId: 'w1',
  apiKeyId: 'k1',
  integrations: new Set(['dart']),
  credentials: {
    get: async () => ({ secrets: { apiKey: 'x' } }),
    ref: async (provider, name) =>
      refs === null
        ? null
        : name === undefined
          ? { id: refs.a }
          : refs[name]
            ? { id: refs[name] }
            : { error: 'connection_not_found' },
    missing: { status: 403, error: 'provider_not_connected' },
  },
});
const keyed = (over) => ({
  principal: keyedPrincipal(),
  toolId: KEYED,
  input: { corp_code: '00126380' },
  channel: 'http',
  catalog: keyedCatalog,
  log: () => {},
  ...over,
});

test('a held key-based write pins the saved key and calls no provider', async () => {
  const fetcher = counting();
  const approvals = fakeApprovals();
  const result = await runTool(
    keyed({
      fetcher,
      approvals,
      idempotency: fakeKeys(),
      idempotencyKey: 'k-1',
      input: { corp_code: '00126380', connection: 'b' },
    }),
  );
  assert.equal(result.status, 202);
  assert.equal(result.pending.approver, 'members');
  assert.deepEqual(
    [approvals.created[0].approver, approvals.created[0].connectionId],
    ['members', 'pc_b'],
  );
  assert.equal(fetcher.calls, 0);
});

test('a held key-based write without a saved key is refused like a run, and nothing is held', async () => {
  const approvals = fakeApprovals();
  const missing = await runTool(
    keyed({
      principal: keyedPrincipal(null),
      fetcher: counting(),
      approvals,
      idempotency: fakeKeys(),
      idempotencyKey: 'k-1',
    }),
  );
  assert.deepEqual(
    [missing.status, missing.error],
    [403, 'provider_not_connected'],
  );
  const unknown = await runTool(
    keyed({
      fetcher: counting(),
      approvals,
      idempotency: fakeKeys(),
      idempotencyKey: 'k-2',
      input: { corp_code: '00126380', connection: 'zzz' },
    }),
  );
  assert.deepEqual(
    [unknown.status, unknown.error],
    [404, 'connection_not_found'],
  );
  assert.equal(approvals.created.length, 0);
});

test('an approved key-based run on the pinned key calls the provider once, without idempotency', async () => {
  const fetcher = counting();
  const result = await runTool(
    keyed({
      fetcher,
      idempotency: untouchable,
      approved: { approvalId: 'apr_1', connectionId: 'pc_a' },
    }),
  );
  assert.notEqual(result.error, 'connection_not_approvable');
  assert.equal(fetcher.calls, 1);
});

test('an approved key-based run whose saved key changed is refused', async () => {
  const fetcher = counting();
  const result = await runTool(
    keyed({
      fetcher,
      idempotency: untouchable,
      approved: { approvalId: 'apr_1', connectionId: 'pc_old' },
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_not_approvable'],
  );
  assert.equal(fetcher.calls, 0);
});

test('an approved key-based run whose saved key is gone or renamed is refused as not approvable', async () => {
  for (const [principal, input] of [
    [keyedPrincipal(null), undefined],
    [keyedPrincipal(), { corp_code: '00126380', connection: 'renamed' }],
  ]) {
    const fetcher = counting();
    const result = await runTool(
      keyed({
        principal,
        fetcher,
        idempotency: untouchable,
        approved: { approvalId: 'apr_1', connectionId: 'pc_a' },
        ...(input ? { input } : {}),
      }),
    );
    assert.deepEqual(
      [result.status, result.error],
      [409, 'connection_not_approvable'],
    );
    assert.equal(fetcher.calls, 0);
  }
});
