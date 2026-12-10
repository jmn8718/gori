import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../src/run.js';
import { catalogOf } from '../src/custom-mcp.js';
const ALL = new Set([
  'kakao_search',
  'dart',
  'gmail',
  'youtube',
  'instagram',
  'kakao',
  'naver',
]);
const principal = {
  kind: 'workspace',
  workspaceId: 'w1',
  apiKeyId: 'k1',
  integrations: ALL,
  credentials: {
    get: async () => ({ secrets: { restApiKey: 'r' } }),
    missing: { status: 403, error: 'provider_not_connected' },
  },
};
const ok = async () => Response.json({ documents: [] });
const base = (over) => ({
  principal,
  toolId: 'kakao_search.search_places',
  input: { query: '서울' },
  channel: 'mcp',
  fetcher: ok,
  log: () => {},
  ...over,
});

test('a successful run records the channel, principal, status and a numeric duration', async () => {
  const events = [];
  const result = await runTool(
    base({
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { documents: [] });
  assert.equal(events.length, 1);
  assert.deepEqual(
    {
      ...events[0],
      id: typeof events[0].id,
      durationMs: typeof events[0].durationMs,
      startedAt: typeof events[0].startedAt,
    },
    {
      id: 'string',
      principal: 'workspace',
      workspaceId: 'w1',
      apiKeyId: 'k1',
      toolId: 'kakao_search.search_places',
      outcome: 'success',
      errorCode: null,
      httpStatus: 200,
      providerAttempts: 1,
      durationMs: 'number',
      startedAt: 'string',
      channel: 'mcp',
      client: null,
    },
  );
});
test('an unknown tool is recorded as unknown', async () => {
  const events = [];
  const result = await runTool(
    base({
      toolId: 'evil.<script>',
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.deepEqual([result.status, result.error], [404, 'unknown_tool']);
  assert.deepEqual(
    [events[0].toolId, events[0].errorCode],
    ['unknown', 'unknown_tool'],
  );
});
test('invalid input is recorded with its error code', async () => {
  const events = [];
  await runTool(
    base({
      input: {},
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.deepEqual(
    [events[0].outcome, events[0].errorCode, events[0].httpStatus],
    ['error', 'invalid_input', 400],
  );
});
test('a pre-failed request skips execution but is still recorded', async () => {
  const events = [];
  let called = false;
  const result = await runTool(
    base({
      failure: { status: 413, error: 'payload_too_large' },
      fetcher: async () => {
        called = true;
      },
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.equal(called, false);
  assert.deepEqual([result.status, result.error], [413, 'payload_too_large']);
  assert.deepEqual(
    [events[0].errorCode, events[0].httpStatus, events[0].providerAttempts],
    ['payload_too_large', 413, 0],
  );
});
test('a throwing recorder logs once without detail and does not change the result', async () => {
  const logs = [];
  const result = await runTool(
    base({
      log: (line) => logs.push(line),
      recordExecution: async () => {
        throw new Error('db password=hunter2');
      },
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(logs, [
    'usage_record_failed tool=kakao_search.search_places',
  ]);
});

const fakeQuota = ({
  limit = 2,
  allow = true,
  used = 1,
  failReserve = false,
  failRelease = false,
} = {}) => {
  const calls = { reserve: [], release: [] };
  return {
    calls,
    limit,
    reserve: async (period, max) => {
      calls.reserve.push([period, max]);
      if (failReserve) throw new Error('store down');
      return { allowed: allow, used };
    },
    release: async (period) => {
      calls.release.push(period);
      if (failRelease) throw new Error('db password=hunter2');
    },
  };
};
test('quota: a successful call keeps its unit and reports usage', async () => {
  const quota = fakeQuota({ limit: 5, used: 2 });
  const result = await runTool(base({ quota }));
  assert.equal(result.status, 200);
  assert.equal(quota.calls.reserve.length, 1);
  assert.match(quota.calls.reserve[0][0], /^\d{4}-\d{2}$/);
  assert.equal(quota.calls.reserve[0][1], 5);
  assert.equal(quota.calls.release.length, 0);
  assert.deepEqual(
    { ...result.quota, resetsAt: typeof result.quota.resetsAt },
    { limit: 5, used: 2, remaining: 3, resetsAt: 'string' },
  );
  assert.match(result.quota.resetsAt, /^\d{4}-\d{2}-01T00:00:00\.000Z$/);
});
test('quota: a failed call gives its unit back (invalid input, provider error, missing credentials)', async () => {
  const cases = [
    base({ input: {} }),
    base({ fetcher: async () => new Response('no', { status: 500 }) }),
    base({
      principal: {
        ...principal,
        credentials: {
          get: async () => null,
          missing: { status: 403, error: 'provider_not_connected' },
        },
      },
    }),
  ];
  for (const options of cases) {
    const quota = fakeQuota({ used: 1 });
    const result = await runTool({ ...options, quota });
    assert.notEqual(result.status, 200);
    assert.equal(quota.calls.release.length, 1);
    assert.deepEqual([result.quota.used, result.quota.remaining], [0, 2]);
  }
});
test('quota: a refused call executes nothing, is recorded as 429 quota_exceeded, and has nothing left', async () => {
  const events = [];
  let called = false;
  const quota = fakeQuota({ allow: false, limit: 2, used: 2 });
  const result = await runTool(
    base({
      quota,
      fetcher: async () => {
        called = true;
        return ok();
      },
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.equal(called, false);
  assert.deepEqual(
    [result.status, result.error, result.providerAttempts],
    [429, 'quota_exceeded', 0],
  );
  assert.deepEqual(
    {
      limit: result.quota.limit,
      used: result.quota.used,
      remaining: result.quota.remaining,
    },
    { limit: 2, used: 2, remaining: 0 },
  );
  assert.equal(quota.calls.release.length, 0);
  assert.deepEqual(
    [
      events.length,
      events[0].outcome,
      events[0].errorCode,
      events[0].httpStatus,
      events[0].providerAttempts,
      events[0].toolId,
    ],
    [1, 'error', 'quota_exceeded', 429, 0, 'kakao_search.search_places'],
  );
});
test('quota: unknown tools and pre-failed bodies never reserve', async () => {
  for (const options of [
    { toolId: 'evil.tool' },
    { failure: { status: 413, error: 'payload_too_large' } },
  ]) {
    const quota = fakeQuota();
    const result = await runTool(base({ ...options, quota }));
    assert.equal(quota.calls.reserve.length, 0);
    assert.equal(result.quota, undefined);
  }
});
test('quota: without a quota the result has no quota field', async () => {
  assert.equal('quota' in (await runTool(base())), false);
});
test('quota: a reserve failure fails closed and executes nothing', async () => {
  let called = false;
  await assert.rejects(
    () =>
      runTool(
        base({
          quota: fakeQuota({ failReserve: true }),
          fetcher: async () => {
            called = true;
            return ok();
          },
        }),
      ),
    /store down/,
  );
  assert.equal(called, false);
});
test('quota: a release failure is logged without detail and does not change the result', async () => {
  const logs = [];
  const result = await runTool(
    base({
      input: {},
      quota: fakeQuota({ failRelease: true }),
      log: (line) => logs.push(line),
    }),
  );
  assert.equal(result.status, 400);
  assert.deepEqual(logs, ['quota_release_failed workspace=w1']);
  assert.ok(!JSON.stringify(logs).includes('hunter2'));
});

test('quota: a call that throws before returning (credential store error) gives its unit back and rethrows', async () => {
  const quota = fakeQuota();
  const broken = {
    ...principal,
    credentials: {
      get: async () => {
        throw new Error('db down');
      },
      missing: principal.credentials.missing,
    },
  };
  await assert.rejects(
    () => runTool(base({ principal: broken, quota })),
    /db down/,
  );
  assert.equal(quota.calls.release.length, 1);
});
test("quota: the literal tool name 'unknown' (what MCP sends for unknown names) never reserves", async () => {
  const quota = fakeQuota({ allow: false });
  const result = await runTool(base({ toolId: 'unknown', input: {}, quota }));
  assert.equal(quota.calls.reserve.length, 0);
  assert.deepEqual([result.status, result.error], [404, 'unknown_tool']);
});

// ---- connection-backed tools ---------------------------------------------------------------------------------------------------------
const gmailBase = (over) => ({
  principal,
  toolId: 'gmail.search_messages',
  input: { query: 'is:unread', connection: 'work' },
  channel: 'http',
  log: () => {},
  ...over,
});
const gmailFetcher = (status = 200) => {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(String(url));
    return status === 200
      ? Response.json(
          String(url).includes('?q=') || String(url).includes('&q=')
            ? { messages: [] }
            : {},
        )
      : new Response('x', { status });
  };
  fetcher.calls = calls;
  return fetcher;
};
const quotaSpy = () => {
  const spy = {
    reserved: 0,
    released: 0,
    limit: 5,
    reserve: async () => {
      spy.reserved += 1;
      return { allowed: true, used: 1 };
    },
    release: async () => {
      spy.released += 1;
    },
  };
  return spy;
};
const resolving = (answer, seen = []) => ({
  resolve: async (request) => {
    seen.push(request);
    return answer;
  },
});

test('a missing connection never reserves quota and is recorded without a connection id', async () => {
  const quota = quotaSpy();
  const events = [];
  const fetcher = gmailFetcher();
  const result = await runTool(
    gmailBase({
      quota,
      fetcher,
      recordExecution: async (event) => {
        events.push(event);
      },
      connections: resolving({
        ok: false,
        status: 409,
        error: 'connection_required',
        connections: ['home', 'work'],
      }),
    }),
  );
  assert.deepEqual(
    [result.status, result.error, result.connections],
    [409, 'connection_required', ['home', 'work']],
  );
  assert.equal(quota.reserved, 0);
  assert.equal(fetcher.calls.length, 0);
  assert.deepEqual(
    [
      events[0].outcome,
      events[0].errorCode,
      events[0].httpStatus,
      'connectionId' in events[0],
    ],
    ['error', 'connection_required', 409, false],
  );
  assert.equal(result.quota, undefined);
});

test('a successful connection call reserves once, records the connection id and hides the connection name from the tool', async () => {
  const quota = quotaSpy();
  const events = [];
  const seen = [];
  const fetcher = gmailFetcher();
  const result = await runTool(
    gmailBase({
      quota,
      fetcher,
      recordExecution: async (event) => {
        events.push(event);
      },
      connections: resolving(
        { ok: true, connectionId: 'c1', accessToken: 'tok' },
        seen,
      ),
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(seen, [
    {
      provider: 'google',
      integration: 'gmail',
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
      name: 'work',
    },
  ]);
  assert.equal(quota.reserved, 1);
  assert.equal(quota.released, 0);
  assert.equal(events[0].connectionId, 'c1');
  assert.equal(result.connectionId, 'c1');
  assert.ok(
    fetcher.calls.length >= 1 &&
      fetcher.calls.every(
        (url) => !url.includes('connection') && !url.includes('work'),
      ),
  );
});

test('a provider failure on a connection call gives the quota unit back', async () => {
  const quota = quotaSpy();
  const result = await runTool(
    gmailBase({
      quota,
      fetcher: gmailFetcher(500),
      connections: resolving({
        ok: true,
        connectionId: 'c1',
        accessToken: 'tok',
      }),
    }),
  );
  assert.equal(result.status, 502);
  assert.deepEqual([quota.reserved, quota.released], [1, 1]);
});

test('invalid input is refused before any connection is resolved', async () => {
  const seen = [];
  const quota = quotaSpy();
  const result = await runTool(
    gmailBase({
      quota,
      input: { query: '' },
      connections: resolving(
        { ok: true, connectionId: 'c1', accessToken: 't' },
        seen,
      ),
    }),
  );
  assert.deepEqual([result.status, result.error], [400, 'invalid_input']);
  assert.deepEqual([seen.length, quota.reserved], [0, 0]);
});

test('a principal without connections (the operator) cannot use connection tools', async () => {
  const quota = quotaSpy();
  const result = await runTool(
    gmailBase({
      quota,
      principal: {
        kind: 'operator',
        workspaceId: null,
        apiKeyId: null,
        integrations: ALL,
        credentials: principal.credentials,
      },
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [403, 'provider_not_connected'],
  );
  assert.equal(quota.reserved, 0);
});

test('a throw while resolving the connection propagates and reserves nothing', async () => {
  const quota = quotaSpy();
  await assert.rejects(
    () =>
      runTool(
        gmailBase({
          quota,
          connections: {
            resolve: async () => {
              throw new Error('boom');
            },
          },
        }),
      ),
    /boom/,
  );
  assert.equal(quota.reserved, 0);
});

test('a recorded call returns its execution id, the one it recorded', async () => {
  const events = [];
  const result = await runTool(
    base({
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.match(result.executionId, /^[0-9a-f-]{36}$/);
  assert.equal(result.executionId, events[0].id);
  const failed = await runTool(
    base({
      input: {},
      recordExecution: async (event) => {
        events.push(event);
      },
    }),
  );
  assert.equal(failed.executionId, events[1].id);
});

test('a call whose recording fails, or is not recorded, returns no execution id', async () => {
  const result = await runTool(
    base({
      recordExecution: async () => {
        throw new Error('db down');
      },
    }),
  );
  assert.equal(result.status, 200);
  assert.equal('executionId' in result, false);
  assert.equal('executionId' in (await runTool(base())), false);
});

test('a YouTube tool on an account without the YouTube scope is connection_scope_missing and calls no provider', async () => {
  const seen = [];
  const fetcher = gmailFetcher();
  const result = await runTool(
    gmailBase({
      toolId: 'youtube.search_videos',
      input: { query: 'cats' },
      fetcher,
      connections: resolving(
        { ok: false, status: 409, error: 'connection_scope_missing' },
        seen,
      ),
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_scope_missing'],
  );
  assert.deepEqual(seen, [
    {
      provider: 'google',
      integration: 'youtube',
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
      name: undefined,
    },
  ]);
  assert.equal(fetcher.calls.length, 0);
});

test('a YouTube tool runs on the resolved Google token', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push([String(url), init.headers.Authorization]);
    return Response.json({ items: [] });
  };
  const result = await runTool(
    gmailBase({
      toolId: 'youtube.search_videos',
      input: { query: 'cats', connection: 'work' },
      fetcher,
      connections: resolving({
        ok: true,
        connectionId: 'c1',
        accessToken: 'yt-token',
      }),
    }),
  );
  assert.deepEqual([result.status, result.data], [200, { videos: [] }]);
  assert.ok(
    calls[0][0].startsWith('https://www.googleapis.com/youtube/v3/search?'),
  );
  assert.equal(calls[0][1], 'Bearer yt-token');
});

test('a Gmail call answered 401 marks its connection for reconnection', async () => {
  const marked = [];
  const connections = {
    ...resolving({ ok: true, connectionId: 'c1', accessToken: 'tok' }),
    markRejected: async (id, token) => {
      marked.push([id, token]);
    },
  };
  const result = await runTool(
    gmailBase({ fetcher: gmailFetcher(401), connections }),
  );
  assert.deepEqual([result.status, result.error], [409, 'connection_expired']);
  assert.deepEqual(
    marked,
    [['c1', 'tok']],
    'the rejected token goes along, so a connection refreshed meanwhile is left alone',
  );
});

test('a provider error that is not a rejected token marks nothing', async () => {
  const marked = [];
  const connections = {
    ...resolving({ ok: true, connectionId: 'c1', accessToken: 'tok' }),
    markRejected: async (id) => {
      marked.push(id);
    },
  };
  const result = await runTool(
    gmailBase({ fetcher: gmailFetcher(500), connections }),
  );
  assert.deepEqual([result.status, result.error], [502, 'provider_error']);
  assert.deepEqual(marked, []);
  const refused = await runTool(
    gmailBase({
      fetcher: gmailFetcher(),
      connections: {
        ...resolving({ ok: false, status: 409, error: 'connection_expired' }),
        markRejected: async (id) => {
          marked.push(id);
        },
      },
    }),
  );
  assert.equal(refused.error, 'connection_expired');
  assert.deepEqual(
    marked,
    [],
    'a connection already refused by the resolver is not marked again',
  );
});

test('a markRejected that rejects still returns 409 connection_expired', async () => {
  const connections = {
    ...resolving({ ok: true, connectionId: 'c1', accessToken: 'tok' }),
    markRejected: async () => {
      throw new Error('down');
    },
  };
  const result = await runTool(
    gmailBase({ fetcher: gmailFetcher(401), connections }),
  );
  assert.deepEqual([result.status, result.error], [409, 'connection_expired']);
});

test('an Instagram tool runs on the resolved Instagram token', async () => {
  const calls = [];
  const seen = [];
  const fetcher = async (url, init) => {
    calls.push([String(url), init.headers.Authorization]);
    return Response.json({ id: '9', user_id: '1789', username: 'shop' });
  };
  const result = await runTool(
    gmailBase({
      toolId: 'instagram.get_profile',
      input: {},
      fetcher,
      connections: resolving(
        { ok: true, connectionId: 'c1', accessToken: 'ig-token' },
        seen,
      ),
    }),
  );
  assert.equal(result.status, 200);
  assert.equal(result.data.username, 'shop');
  assert.deepEqual(seen, [
    {
      provider: 'instagram',
      integration: 'instagram',
      scope: 'instagram_business_basic',
      name: undefined,
    },
  ]);
  assert.ok(calls[0][0].startsWith('https://graph.instagram.com/v27.0/me?'));
  assert.equal(calls[0][1], 'Bearer ig-token');
});

test('an Instagram insights tool on an account without the insights scope is connection_scope_missing and calls no provider', async () => {
  const seen = [];
  const fetcher = gmailFetcher();
  const result = await runTool(
    gmailBase({
      toolId: 'instagram.get_media_insights',
      input: { id: '1789', metrics: ['reach'] },
      fetcher,
      connections: resolving(
        { ok: false, status: 409, error: 'connection_scope_missing' },
        seen,
      ),
    }),
  );
  assert.deepEqual(
    [result.status, result.error],
    [409, 'connection_scope_missing'],
  );
  assert.deepEqual(seen, [
    {
      provider: 'instagram',
      integration: 'instagram',
      scope: 'instagram_business_manage_insights',
      name: undefined,
    },
  ]);
  assert.equal(fetcher.calls.length, 0);
});

test('a Kakao calendar tool runs on the resolved Kakao token and asks for its scope', async () => {
  const calls = [];
  const seen = [];
  const fetcher = async (url, init) => {
    calls.push([String(url), init.headers.Authorization]);
    return Response.json({ calendars: [{ id: 'primary' }] });
  };
  const result = await runTool(
    gmailBase({
      toolId: 'kakao.list_calendars',
      input: {},
      fetcher,
      connections: resolving(
        { ok: true, connectionId: 'c1', accessToken: 'kk-token' },
        seen,
      ),
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(seen, [
    {
      provider: 'kakao',
      integration: 'kakao',
      scope: 'talk_calendar',
      name: undefined,
    },
  ]);
  assert.ok(
    calls[0][0].startsWith('https://kapi.kakao.com/v2/api/calendar/calendars?'),
  );
  assert.equal(calls[0][1], 'Bearer kk-token');
});

test('the Naver profile tool runs on the resolved Naver token and asks for no scope', async () => {
  const calls = [];
  const seen = [];
  const fetcher = async (url, init) => {
    calls.push([String(url), init.headers.Authorization]);
    return Response.json({ resultcode: '00', response: { id: 'n1' } });
  };
  const result = await runTool(
    gmailBase({
      toolId: 'naver.get_profile',
      input: {},
      fetcher,
      connections: resolving(
        { ok: true, connectionId: 'c1', accessToken: 'nv-token' },
        seen,
      ),
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(seen, [
    {
      provider: 'naver',
      integration: 'naver',
      scope: undefined,
      name: undefined,
    },
  ]);
  assert.deepEqual(calls[0], [
    'https://openapi.naver.com/v1/nid/me',
    'Bearer nv-token',
  ]);
});

test('a custom MCP server tool resolves its connection as the mcp integration', async () => {
  const seen = [];
  const sent = [];
  const [tool] = catalogOf([
    {
      id: 's1',
      slug: 'acme',
      name: 'Acme',
      auth: 'dcr_oauth',
      tools: [
        {
          name: 'look',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
      ],
    },
  ]);
  const custom = {
    tools: [tool],
    call: async (called, input, token) => {
      sent.push(token);
      return { status: 200, data: {}, providerAttempts: 1 };
    },
  };
  const result = await runTool(
    gmailBase({
      principal: { ...principal, integrations: new Set(['mcp']) },
      toolId: tool.id,
      input: { connection: 'mine' },
      custom,
      connections: resolving(
        { ok: true, connectionId: 'c1', accessToken: 'mcp-token' },
        seen,
      ),
    }),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(seen, [
    { provider: 'mcp:s1', integration: 'mcp', scope: undefined, name: 'mine' },
  ]);
  assert.deepEqual(sent, ['mcp-token']);
});
