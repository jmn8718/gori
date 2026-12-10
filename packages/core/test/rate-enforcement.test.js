import test from 'node:test';
import { withAccess } from './integration-helpers.js';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.js';
import { handleMcp } from '../src/mcp.js';
import { runTool } from '../src/run.js';

const principal = (scope = null) => ({
  kind: 'workspace',
  workspaceId: 'w1',
  apiKeyId: 'k1',
  scope,
  integrations: new Set(['kakao_search', 'dart', 'google']),
  credentials: {
    get: async () => ({ secrets: { restApiKey: 'r' } }),
    missing: { status: 403, error: 'provider_not_connected' },
  },
});
const limiter = ({
  allowed = true,
  limits = { google: 60, kakao_search: 60, dart: 60 },
} = {}) => {
  const calls = [];
  return {
    calls,
    rateLimit: {
      limits,
      reserve: async (...args) => {
        calls.push(args);
        return { allowed, used: allowed ? 1 : 60 };
      },
    },
  };
};
const run = (over) =>
  runTool({
    principal: principal(),
    toolId: 'kakao_search.search_places',
    input: { query: 'x' },
    channel: 'http',
    log: () => {},
    fetcher: async () => Response.json({ documents: [] }),
    ...over,
  });

test('a rate-limited call is refused before quota, recorded, and never reaches the provider', async () => {
  const events = [];
  let reserved = 0;
  let fetched = 0;
  const { rateLimit, calls } = limiter({ allowed: false });
  const result = await run({
    rateLimit,
    recordExecution: async (event) => {
      events.push(event);
    },
    fetcher: async () => {
      fetched += 1;
      return Response.json({});
    },
    quota: {
      limit: 10,
      reserve: async () => {
        reserved += 1;
        return { allowed: true, used: 1 };
      },
      release: async () => {},
    },
  });
  assert.deepEqual([result.status, result.error], [429, 'rate_limited']);
  assert.ok(result.retryAfter >= 1 && result.retryAfter <= 60);
  assert.deepEqual(calls[0].slice(0, 1).concat(calls[0][2]), [
    'kakao_search',
    60,
  ]);
  assert.match(calls[0][1], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.deepEqual([reserved, fetched], [0, 0]);
  assert.deepEqual(
    [events[0].errorCode, events[0].httpStatus, events[0].providerAttempts],
    ['rate_limited', 429, 0],
  );
});

test('failed provider calls keep their rate unit', async () => {
  const { rateLimit, calls } = limiter();
  const result = await run({
    rateLimit,
    fetcher: async () => new Response('no', { status: 500 }),
  });
  assert.equal(result.status, 502);
  assert.equal(calls.length, 1);
  assert.equal('release' in rateLimit, false);
});

test('refusals before the limit are not counted', async () => {
  const { rateLimit, calls } = limiter();
  await run({ rateLimit, principal: principal(['dart.*']) });
  await run({
    rateLimit,
    toolId: 'gmail.search_messages',
    input: {},
    connections: {
      resolve: async () => ({
        ok: false,
        status: 409,
        error: 'connection_required',
      }),
    },
  });
  await run({
    rateLimit,
    failure: { status: 413, error: 'payload_too_large' },
  });
  assert.equal(calls.length, 0);
});

test('a limit of 0 means no reservation', async () => {
  const { rateLimit, calls } = limiter({
    limits: { google: 60, kakao_search: 0, dart: 60 },
  });
  assert.equal((await run({ rateLimit })).status, 200);
  assert.equal(calls.length, 0);
});

const TOKEN = `gori_${'a'.repeat(64)}`;
function store({ allowed }) {
  const reserved = [];
  return {
    reserved,
    store: withAccess(
      {
        authenticate: async (token) =>
          token === TOKEN
            ? {
                id: 'key1',
                workspace_id: 'A',
                monthly_call_limit: null,
                scope: null,
              }
            : null,
        getProviderCredentials: async () => ({ restApiKey: 'r' }),
        reserveRate: async (...args) => {
          reserved.push(args);
          return { allowed, used: allowed ? 1 : 60 };
        },
        recordExecution: async () => {},
      },
      { platform: { kakao_search: { restApiKey: 'k' } } },
    ),
  };
}
const execute = (key) =>
  new Request('https://gori.test/v1/tools/kakao_search.search_places/execute', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    body: '{"query":"x"}',
    duplex: 'half',
  });

test('rate_limited HTTP response carries Retry-After and only the error code', async () => {
  const { store: s } = store({ allowed: false });
  const response = await handleRequest(
    execute(TOKEN),
    { GORI_RATE_LIMITS: 'kakao_search:5' },
    { store: s, fetcher: async () => Response.json({}) },
  );
  assert.equal(response.status, 429);
  assert.match(response.headers.get('retry-after'), /^[1-9]\d*$/);
  assert.deepEqual(await response.json(), { error: 'rate_limited' });
});

test('the operator key is never rate limited', async () => {
  const { store: s, reserved } = store({ allowed: false });
  const response = await handleRequest(
    execute('op'),
    { GORI_API_KEY: 'op', KAKAO_REST_API_KEY: 'k' },
    { store: s, fetcher: async () => Response.json({ documents: [] }) },
  );
  assert.equal(response.status, 200);
  assert.equal(reserved.length, 0);
});

test('MCP returns rate_limited as a tool error with the wait', async () => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'kakao_search_search_places', arguments: { query: 'x' } },
  });
  const response = await handleMcp(
    new Request('https://gori.test/mcp', {
      method: 'POST',
      body,
      duplex: 'half',
    }),
    {
      principal: principal(),
      env: {},
      runTool: async () => ({
        status: 429,
        error: 'rate_limited',
        retryAfter: 17,
      }),
    },
  );
  const { result } = await response.json();
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0].text,
    'rate_limited: too many calls to kakao_search this minute; retry after 17 seconds.',
  );
});
