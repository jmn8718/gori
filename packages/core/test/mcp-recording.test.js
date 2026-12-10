import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app.js';
import { operatorStore } from './integration-helpers.js';

const env = {
  GORI_API_KEY: 'op',
  KAKAO_REST_API_KEY: 'r',
  OPENDART_API_KEY: 'd',
};
const rpc = (method, params, id = 1) =>
  new Request('https://gori.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer op' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    duplex: 'half',
  });
function setup(
  fetcher = async () => Response.json({ documents: [] }),
  recorderThrows = false,
) {
  const events = [];
  const logs = [];
  const recordExecution = async (event) => {
    if (recorderThrows) throw new Error('db down');
    events.push(event);
  };
  return {
    events,
    logs,
    send: (request) =>
      handleRequest(request, env, {
        store: operatorStore({
          kakao_search: { restApiKey: 'r' },
          dart: { apiKey: 'd' },
        }),
        fetcher,
        recordExecution,
        log: (line) => logs.push(line),
      }),
  };
}

test('an MCP call is recorded with channel mcp and the operator principal', async () => {
  const { events, send } = setup();
  const payload = await (
    await send(
      rpc('tools/call', {
        name: 'kakao_search_search_places',
        arguments: { query: '서울' },
      }),
    )
  ).json();
  assert.equal(payload.result.isError, undefined);
  assert.equal(events.length, 1);
  assert.deepEqual(
    [
      events[0].channel,
      events[0].principal,
      events[0].toolId,
      events[0].outcome,
      events[0].httpStatus,
    ],
    ['mcp', 'operator', 'kakao_search.search_places', 'success', 200],
  );
  assert.ok(
    !JSON.stringify(events[0]).includes('서울'),
    'the query is never recorded',
  );
});
test('an HTTP execution is still recorded with channel http', async () => {
  const { events, send } = setup();
  await send(
    new Request(
      'https://gori.test/v1/tools/kakao_search.search_places/execute',
      {
        method: 'POST',
        headers: { authorization: 'Bearer op' },
        body: '{"query":"서울"}',
        duplex: 'half',
      },
    ),
  );
  assert.equal(events[0].channel, 'http');
});
test('the User-Agent is recorded as the client on MCP and HTTP, trimmed, capped at 200 characters, null when missing', async () => {
  const { events, send } = setup();
  const call = rpc('tools/call', {
    name: 'kakao_search_search_places',
    arguments: { query: '서울' },
  });
  call.headers.set('user-agent', '  claude-code/2.1.0  ');
  await send(call);
  await send(
    new Request(
      'https://gori.test/v1/tools/kakao_search.search_places/execute',
      {
        method: 'POST',
        headers: { authorization: 'Bearer op', 'user-agent': 'y'.repeat(300) },
        body: '{"query":"서울"}',
        duplex: 'half',
      },
    ),
  );
  const bare = rpc('tools/call', {
    name: 'kakao_search_search_places',
    arguments: { query: '서울' },
  });
  bare.headers.delete('user-agent');
  await send(bare);
  assert.deepEqual(
    events.map((event) => event.client),
    ['claude-code/2.1.0', 'y'.repeat(200), null],
  );
});
test('unknown tools and invalid input are recorded, with an unknown tool under a fixed id', async () => {
  const { events, send } = setup();
  await send(rpc('tools/call', { name: 'evil_tool', arguments: {} }));
  await send(
    rpc('tools/call', { name: 'kakao_search_search_places', arguments: {} }),
  );
  assert.deepEqual(
    events.map((event) => [event.toolId, event.errorCode, event.channel]),
    [
      ['unknown', 'unknown_tool', 'mcp'],
      ['kakao_search.search_places', 'invalid_input', 'mcp'],
    ],
  );
});
test('protocol calls, notifications, transport errors and auth failures record nothing', async () => {
  const { events, send } = setup();
  await send(rpc('initialize', { protocolVersion: '2025-11-25' }));
  await send(rpc('ping'));
  await send(rpc('tools/list'));
  await send(
    new Request('https://gori.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer op' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
      duplex: 'half',
    }),
  );
  await send(
    new Request('https://gori.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer op' },
      body: '{nope',
      duplex: 'half',
    }),
  );
  await send(
    new Request('https://gori.test/mcp', {
      method: 'POST',
      body: '{}',
      duplex: 'half',
    }),
  );
  assert.deepEqual(events, []);
});
test('a provider failure is a tool error and the provider body never reaches the client', async () => {
  const { events, send } = setup(
    async () => new Response('SECRET-PROVIDER-BODY', { status: 500 }),
  );
  const response = await send(
    rpc('tools/call', {
      name: 'kakao_search_search_places',
      arguments: { query: 'x' },
    }),
  );
  const text = await response.text();
  assert.equal(JSON.parse(text).result.isError, true);
  assert.ok(!text.includes('SECRET-PROVIDER-BODY'));
  assert.deepEqual(
    [events[0].outcome, events[0].errorCode, events[0].providerAttempts],
    ['error', 'provider_error', 1],
  );
});
test('a throwing recorder leaves the MCP response unchanged but for the execution id, and logs once', async () => {
  const healthy = setup();
  const broken = setup(undefined, true);
  const params = {
    name: 'kakao_search_search_places',
    arguments: { query: 'x' },
  };
  const expected = await (await healthy.send(rpc('tools/call', params))).json();
  const actual = await (await broken.send(rpc('tools/call', params))).json();
  // Without a record there is no id to hand out.
  assert.ok(expected.result._meta['gori/execution_id']);
  delete expected.result._meta;
  assert.deepEqual(actual, expected);
  assert.deepEqual(broken.logs, [
    'usage_record_failed tool=kakao_search.search_places',
  ]);
});
