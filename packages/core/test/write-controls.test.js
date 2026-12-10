import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../src/run.js';
import { tools } from '../src/tools.js';
const ALL = new Set([
  'kakao_search',
  'dart',
  'gmail',
  'youtube',
  'instagram',
  'kakao',
  'naver',
  'mcp',
]);
const working = {
  get: async () => ({ secrets: { restApiKey: 'r' } }),
  missing: { status: 403, error: 'provider_not_connected' },
};
const principal = {
  kind: 'workspace',
  workspaceId: 'w1',
  apiKeyId: 'k1',
  integrations: ALL,
  credentials: working,
};
// A write-marked copy of a real tool, so the real credential and fetch paths run (executeTool looks tools up by id).
const asWrite = (id) => ({
  ...tools.find((tool) => tool.id === id),
  access: 'write',
});
const catalog = tools.map((tool) =>
  tool.id === 'kakao_search.search_places' ||
  tool.id === 'gmail.search_messages'
    ? asWrite(tool.id)
    : tool,
);

const counting = (respond = () => Response.json({ documents: [] })) => {
  const fetcher = async (...args) => {
    fetcher.calls += 1;
    return respond(...args);
  };
  fetcher.calls = 0;
  return fetcher;
};
// In-memory store with the Task 2 semantics, bound to one workspace.
const fakeKeys = ({ beforeClaim } = {}) => {
  const rows = new Map();
  const calls = { get: 0, claim: 0, finish: 0, release: 0 };
  return {
    rows,
    calls,
    get: async (key) => {
      calls.get += 1;
      return rows.get(key) ?? null;
    },
    claim: async ({ key, fingerprint, toolId }) => {
      calls.claim += 1;
      await beforeClaim?.();
      if (rows.has(key)) return { claimed: false, existing: rows.get(key) };
      rows.set(key, {
        key,
        fingerprint,
        toolId,
        executionId: null,
        httpStatus: null,
        errorCode: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
      });
      return { claimed: true };
    },
    finish: async (key, { executionId, httpStatus, errorCode }) => {
      calls.finish += 1;
      Object.assign(rows.get(key), {
        executionId,
        httpStatus,
        errorCode,
        finishedAt: new Date().toISOString(),
      });
    },
    release: async (key) => {
      calls.release += 1;
      if (rows.get(key)?.finishedAt === null) rows.delete(key);
    },
  };
};
const fakeQuota = () => {
  const calls = { reserve: 0, release: 0 };
  return {
    calls,
    limit: 10,
    reserve: async () => {
      calls.reserve += 1;
      return { allowed: true, used: 1 };
    },
    release: async () => {
      calls.release += 1;
    },
  };
};
const base = (over) => ({
  principal,
  toolId: 'kakao_search.search_places',
  input: { query: '서울' },
  channel: 'http',
  catalog,
  fetcher: counting(),
  log: () => {},
  idempotency: fakeKeys(),
  ...over,
});

test('a built-in write without a key is refused before anything runs', async () => {
  const fetcher = counting();
  const quota = fakeQuota();
  const result = await runTool(base({ fetcher, quota }));
  assert.deepEqual(
    [result.status, result.error],
    [400, 'idempotency_key_required'],
  );
  assert.equal(fetcher.calls, 0);
  assert.equal(quota.calls.reserve, 0);
});
test('a malformed key is invalid_input', async () => {
  const result = await runTool(base({ idempotencyKey: 'has space' }));
  assert.deepEqual([result.status, result.error], [400, 'invalid_input']);
});
test('the operator key cannot call a write tool', async () => {
  const fetcher = counting();
  const result = await runTool(
    base({
      principal: { kind: 'operator', integrations: ALL, credentials: working },
      idempotencyKey: 'k-1',
      fetcher,
    }),
  );
  assert.deepEqual([result.status, result.error], [403, 'tool_not_allowed']);
  assert.equal(fetcher.calls, 0);
});
test('a repeat replays the first outcome without calling the provider', async () => {
  const fetcher = counting();
  const idempotency = fakeKeys();
  const quota = fakeQuota();
  const rated = { n: 0 };
  const rateLimit = {
    limits: { kakao_search: 10 },
    reserve: async () => {
      rated.n += 1;
      return { allowed: true };
    },
  };
  const events = [];
  const call = () =>
    runTool(
      base({
        idempotencyKey: 'k-1',
        fetcher,
        idempotency,
        quota,
        rateLimit,
        recordExecution: async (event) => {
          events.push(event);
        },
      }),
    );
  const first = await call();
  assert.equal(first.status, 200);
  assert.equal(fetcher.calls, 1);
  const second = await call();
  assert.equal(second.status, 200);
  assert.equal(second.replayed, true);
  assert.equal(second.executionId, first.executionId);
  assert.equal(second.data, undefined);
  assert.equal(fetcher.calls, 1);
  assert.deepEqual([quota.calls.reserve, rated.n], [1, 1]);
  assert.deepEqual(
    [
      events[1].errorCode,
      events[1].outcome,
      events[1].httpStatus,
      events[1].providerAttempts,
    ],
    ['idempotent_replay', 'success', 200, 0],
  );
});
test('a failed first call replays its failure', async () => {
  const fetcher = counting(() => new Response('boom', { status: 500 }));
  const idempotency = fakeKeys();
  const first = await runTool(
    base({ idempotencyKey: 'k-1', fetcher, idempotency }),
  );
  const second = await runTool(
    base({ idempotencyKey: 'k-1', fetcher, idempotency }),
  );
  assert.deepEqual([first.status, first.error], [502, 'provider_error']);
  assert.deepEqual(
    [second.status, second.error, second.replayed],
    [502, 'provider_error', true],
  );
  assert.equal(fetcher.calls, 1);
});
test('a different input with the same key is idempotency_key_reused', async () => {
  const idempotency = fakeKeys();
  await runTool(base({ idempotencyKey: 'k-1', idempotency }));
  const result = await runTool(
    base({ idempotencyKey: 'k-1', idempotency, input: { query: '부산' } }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [422, 'idempotency_key_reused'],
  );
});
test('concurrent claims run the provider once', async () => {
  const fetcher = counting();
  const quota = fakeQuota();
  let release;
  const bothLooked = new Promise((resolve) => {
    release = resolve;
  });
  const idempotency = fakeKeys({ beforeClaim: () => bothLooked });
  const get = idempotency.get;
  idempotency.get = async (key) => {
    const row = await get(key);
    if (idempotency.calls.get === 2) release();
    return row;
  };
  const results = await Promise.all(
    [1, 2].map(() =>
      runTool(base({ idempotencyKey: 'k-1', fetcher, idempotency, quota })),
    ),
  );
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(
    results.find((result) => result.status === 409).error,
    'idempotency_in_progress',
  );
  assert.deepEqual(quota.calls, { reserve: 2, release: 1 });
  assert.equal(fetcher.calls, 1);
});
test('a lost claim whose winner vanished is in progress and never runs', async () => {
  const fetcher = counting();
  const idempotency = {
    ...fakeKeys(),
    claim: async () => ({ claimed: false, existing: null }),
  };
  const result = await runTool(
    base({ idempotencyKey: 'k-1', fetcher, idempotency }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'idempotency_in_progress'],
  );
  assert.equal(fetcher.calls, 0);
});
test('a refusal inside the runner releases the key', async () => {
  const idempotency = fakeKeys();
  const missing = { ...working, get: async () => null };
  const first = await runTool(
    base({
      idempotencyKey: 'k-1',
      idempotency,
      principal: { ...principal, credentials: missing },
    }),
  );
  assert.deepEqual(
    [first.status, first.error],
    [403, 'provider_not_connected'],
  );
  const second = await runTool(base({ idempotencyKey: 'k-1', idempotency }));
  assert.equal(second.status, 200);
});
test('a throw before any request releases the key', async () => {
  const idempotency = fakeKeys();
  const fetcher = counting();
  const down = {
    ...working,
    get: async () => {
      throw new Error('store down');
    },
  };
  await assert.rejects(
    runTool(
      base({
        idempotencyKey: 'k-1',
        idempotency,
        fetcher,
        principal: { ...principal, credentials: down },
      }),
    ),
    /store down/,
  );
  const second = await runTool(
    base({ idempotencyKey: 'k-1', idempotency, fetcher }),
  );
  assert.equal(second.status, 200);
  assert.equal(fetcher.calls, 1);
});
test('a throw after a request was sent keeps the claim', async () => {
  // The kakao_search runner catches every fetch failure, so a write copy of a connected tool is used: googleCall reads
  // `response.status` outside its try, and a null response throws after the request was counted.
  const idempotency = fakeKeys();
  const fetcher = counting(() => null);
  const connections = {
    resolve: async () => ({ ok: true, connectionId: 'c1', accessToken: 't' }),
  };
  const over = {
    toolId: 'gmail.search_messages',
    input: { query: 'x' },
    idempotencyKey: 'k-1',
    idempotency,
    fetcher,
    connections,
  };
  await assert.rejects(runTool(base(over)), TypeError);
  assert.equal(fetcher.calls, 1);
  const second = await runTool(base(over));
  assert.deepEqual(
    [second.status, second.error],
    [409, 'idempotency_in_progress'],
  );
  assert.equal(fetcher.calls, 1);
});
test('a replayed connection_expired outcome does not mark the connection again', async () => {
  const marked = [];
  const connections = {
    resolve: async () => ({ ok: true, connectionId: 'c1', accessToken: 't' }),
    markRejected: async (...args) => {
      marked.push(args);
    },
  };
  const over = {
    toolId: 'gmail.search_messages',
    input: { query: 'x' },
    idempotencyKey: 'k-1',
    idempotency: fakeKeys(),
    fetcher: counting(() => new Response('', { status: 401 })),
    connections,
  };
  const first = await runTool(base(over));
  assert.deepEqual([first.status, first.error], [409, 'connection_expired']);
  assert.equal(marked.length, 1);
  const second = await runTool(base(over));
  assert.deepEqual(
    [second.status, second.error, second.replayed],
    [409, 'connection_expired', true],
  );
  assert.equal(marked.length, 1);
});
test('a read tool ignores the key', async () => {
  const idempotency = fakeKeys();
  const result = await runTool(
    base({ catalog: tools, idempotencyKey: 'k-1', idempotency }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(idempotency.calls, {
    get: 0,
    claim: 0,
    finish: 0,
    release: 0,
  });
});

const customTool = (annotations, id = 'mcp.srv.send') => ({
  id,
  provider: 'mcp',
  title: 'send',
  inputSchema: { type: 'object' },
  server: { id: 's1', name: 'srv' },
  remoteName: 'send',
  ...(annotations ? { annotations } : {}),
});
const fakeCustom = (
  list,
  behave = async () => ({
    status: 200,
    data: { ok: true },
    providerAttempts: 1,
  }),
) => {
  const custom = {
    tools: list,
    calls: 0,
    call: async (...args) => {
      custom.calls += 1;
      return behave(...args);
    },
  };
  return custom;
};
test('a custom tool runs without a key and honours one when given', async () => {
  const custom = fakeCustom([customTool()]);
  const idempotency = fakeKeys();
  const over = {
    toolId: 'mcp.srv.send',
    input: { to: 'a' },
    custom,
    idempotency,
  };
  assert.equal((await runTool(base(over))).status, 200);
  assert.deepEqual(idempotency.calls, {
    get: 0,
    claim: 0,
    finish: 0,
    release: 0,
  });
  const first = await runTool(base({ ...over, idempotencyKey: 'c-1' }));
  const second = await runTool(base({ ...over, idempotencyKey: 'c-1' }));
  assert.equal(first.status, 200);
  assert.deepEqual([second.status, second.replayed], [200, true]);
  assert.equal(custom.calls, 2);
});
test('a custom tool that throws releases its key', async () => {
  let fail = true;
  const custom = fakeCustom([customTool()], async () => {
    if (fail) throw new Error('bug');
    return { status: 200, providerAttempts: 1 };
  });
  const over = {
    toolId: 'mcp.srv.send',
    input: {},
    custom,
    idempotency: fakeKeys(),
    idempotencyKey: 'c-1',
  };
  await assert.rejects(runTool(base(over)), /bug/);
  fail = false;
  assert.equal((await runTool(base(over))).status, 200);
});
test('a custom tool marked read-only is not audited; one without hints is', async () => {
  const events = [];
  const custom = fakeCustom([
    customTool({ readOnlyHint: true }, 'mcp.srv.read'),
    customTool(),
  ]);
  const audit = async (event) => {
    events.push(event);
  };
  await runTool(base({ toolId: 'mcp.srv.read', input: {}, custom, audit }));
  assert.equal(events.length, 0);
  await runTool(base({ toolId: 'mcp.srv.send', input: {}, custom, audit }));
  assert.equal(events.length, 1);
  assert.equal(events[0].details.tool_id, 'mcp.srv.send');
});
test('every write that reaches the provider is audited without input', async () => {
  const events = [];
  const audit = async (event) => {
    events.push(event);
  };
  const idempotency = fakeKeys();
  const ok = await runTool(
    base({
      idempotencyKey: 'k-1',
      idempotency,
      audit,
      recordExecution: async () => {},
    }),
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    action: 'tool.write',
    targetId: ok.executionId,
    details: {
      tool_id: 'kakao_search.search_places',
      api_key_id: 'k1',
      status: 200,
      error_code: null,
    },
  });
  await runTool(
    base({
      idempotencyKey: 'k-2',
      idempotency,
      audit,
      fetcher: counting(() => new Response('', { status: 500 })),
    }),
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events[1].details, {
    tool_id: 'kakao_search.search_places',
    api_key_id: 'k1',
    status: 502,
    error_code: 'provider_error',
  });
  await runTool(base({ audit })); // refused before the provider: no key
  await runTool(base({ idempotencyKey: 'k-1', idempotency, audit })); // replay
  assert.equal(events.length, 2);
});
test('a failing audit is logged and changes nothing', async () => {
  const logs = [];
  const result = await runTool(
    base({
      idempotencyKey: 'k-1',
      log: (line) => logs.push(line),
      audit: async () => {
        throw new Error('db password=hunter2');
      },
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(logs, [
    'audit_record_failed tool=kakao_search.search_places',
  ]);
});
test('a write tool whose first provider request fails makes no second request', async () => {
  const when = {
    start_at: '2026-12-01T09:00:00+09:00',
    end_at: '2026-12-01T10:00:00+09:00',
  };
  const inputs = {
    'kakao_search.search_places': { query: 'x' },
    'gmail.search_messages': { query: 'x' },
    'kakao.send_to_me': { text: 'x' },
    'kakao.send_to_friends': { receiver_uuids: ['u'], text: 'x' },
    'kakao.create_calendar_event': { title: 'x', ...when },
    'kakao.update_calendar_event': { event_id: 'e', title: 'x' },
    'kakao.delete_calendar_event': { event_id: 'e' },
    'naver.create_calendar_event': { title: 'x', ...when },
    'gmail.send_email': { to: ['a@x.com'], subject: 's', body: 'b' },
    'gmail.forward_message': { id: 'm1', to: ['a@x.com'] },
    'gmail.create_draft': { to: ['a@x.com'], subject: 's', body: 'b' },
    'gmail.send_draft': { draft_id: 'd1' },
    'gmail.delete_draft': { draft_id: 'd1' },
    'gmail.modify_labels': { id: 'm1', add_label_ids: ['STARRED'] },
    'gmail.trash_message': { id: 'm1' },
    'youtube.create_playlist': { title: 'x' },
    'youtube.update_playlist': { id: 'PL1', title: 'x' },
    'youtube.delete_playlist': { id: 'PL1' },
    'youtube.add_playlist_item': {
      playlist_id: 'PL1',
      video_id: 'dQw4w9WgXcQ',
    },
    'youtube.delete_playlist_item': { id: 'abcd' },
    'youtube.update_video': { id: 'dQw4w9WgXcQ', title: 'x' },
    'youtube.delete_video': { id: 'dQw4w9WgXcQ' },
    'youtube.rate_video': { id: 'dQw4w9WgXcQ', rating: 'like' },
    'youtube.post_comment': { video_id: 'dQw4w9WgXcQ', text: 'x' },
    'youtube.reply_to_comment': { comment_id: 'abcd', text: 'x' },
    'youtube.delete_comment': { id: 'abcd' },
    'youtube.moderate_comment': { id: 'abcd', status: 'rejected' },
    'instagram.create_post': { image_url: 'https://x.test/a.jpg' },
    'instagram.reply_to_comment': { comment_id: '1', message: 'x' },
    'instagram.hide_comment': { comment_id: '1', hide: true },
    'instagram.delete_comment': { comment_id: '1' },
  };
  const connections = {
    resolve: async () => ({ ok: true, connectionId: 'c1', accessToken: 't' }),
  };
  const writes = [
    ...catalog.filter((tool) => tool.access === 'write'),
    ...tools.filter((tool) => tool.access === 'write'),
  ];
  assert.ok(writes.length > 0);
  for (const tool of writes) {
    assert.ok(
      tool.id in inputs,
      `write tool ${tool.id} needs an entry in inputs`,
    );
    const fetcher = counting(() => {
      throw new Error('network down');
    });
    const result = await runTool(
      base({
        toolId: tool.id,
        input: inputs[tool.id],
        idempotencyKey: `once-${tool.id}`,
        fetcher,
        connections,
      }),
    );
    assert.equal(fetcher.calls, 1, tool.id);
    assert.equal(result.providerAttempts, 1, tool.id);
  }
});
