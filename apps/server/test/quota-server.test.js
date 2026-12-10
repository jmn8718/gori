import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { createHandler } from '../src/handler.js';
// Integrations start off on a fresh database; these tests switch them all on, as an admin would.

const dir = mkdtempSync(join(tmpdir(), 'gori-quota-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const env = (file, extra = {}) => ({
  GORI_STORAGE: 'sqlite',
  GORI_SQLITE_PATH: join(dir, file),
  GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  GORI_API_KEY: 'tool-key',
  ...extra,
});

test('real store and handler: the allowance is enforced over HTTP and MCP, recorded, and refused calls reach no provider', async () => {
  const settings = env('quota.sqlite');
  const store = await openStore(settings);
  let providerCalls = 0;
  const handler = createHandler(settings, {
    store,
    fetcher: async () => {
      providerCalls += 1;
      return Response.json({ documents: [] });
    },
  });
  try {
    const ws = await store.createWorkspace('Acme');
    const { token } = await store.createApiKey(ws.id, 'agent');
    await store.addProviderCredentials(ws.id, 'kakao_search', 'Main', {
      restApiKey: 'kk',
    });
    await store.setMonthlyCallLimit(ws.id, 2);
    const headers = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
    const http = () =>
      handler(
        new Request(
          'https://gori.test/v1/tools/kakao_search.search_places/execute',
          { method: 'POST', headers, body: JSON.stringify({ query: 'x' }) },
        ),
      );
    const mcp = () =>
      handler(
        new Request('https://gori.test/mcp', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'kakao_search_search_places',
              arguments: { query: 'x' },
            },
          }),
        }),
      );

    const first = await http();
    assert.deepEqual(
      [first.status, first.headers.get('x-gori-quota-remaining')],
      [200, '1'],
    );
    assert.equal((await mcp()).status, 200);
    const refusedHttp = await http();
    const refusedBody = await refusedHttp.json();
    assert.deepEqual(
      [
        refusedHttp.status,
        { ...refusedBody, execution_id: typeof refusedBody.execution_id },
      ],
      [429, { error: 'quota_exceeded', execution_id: 'string' }],
    );
    const refusedMcp = (await (await mcp()).json()).result;
    assert.deepEqual(
      [
        refusedMcp.isError,
        refusedMcp.content[0].text.startsWith('quota_exceeded: '),
      ],
      [true, true],
    );
    assert.equal(providerCalls, 2);

    const executions = await store.listExecutions({ workspaceId: ws.id });
    assert.deepEqual(
      executions.map((e) => `${e.channel}:${e.error_code}`).sort(),
      ['http:null', 'http:quota_exceeded', 'mcp:null', 'mcp:quota_exceeded'],
    );
    // The counter is the same one both channels used; after a month rollover a new row would start at zero.
    const month = new Date().toISOString().slice(0, 7);
    assert.equal(await store.getCallUsage(ws.id, month), 2);
  } finally {
    await store.close();
  }
});

test('the Node entry point refuses to start with an invalid GORI_DEFAULT_MONTHLY_CALLS and does not print its value', () => {
  const result = spawnSync(
    process.execPath,
    [new URL('../src/index.js', import.meta.url).pathname],
    {
      env: {
        PATH: process.env.PATH,
        GORI_API_KEY: 'k'.repeat(40),
        GORI_DEFAULT_MONTHLY_CALLS: 'lots-of-calls',
      },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /GORI_DEFAULT_MONTHLY_CALLS must be an integer from 0 to 2147483647/,
  );
  assert.ok(!result.stderr.includes('lots-of-calls'));
});

test('the Node entry point refuses to start with an invalid GORI_RATE_LIMITS and does not print its value', () => {
  const result = spawnSync(
    process.execPath,
    [new URL('../src/index.js', import.meta.url).pathname],
    {
      env: {
        PATH: process.env.PATH,
        GORI_API_KEY: 'k'.repeat(40),
        GORI_RATE_LIMITS: 'lots-of-limits:9',
      },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /GORI_RATE_LIMITS must be a comma-separated list of provider:limit/,
  );
  assert.ok(!result.stderr.includes('lots-of-limits'));
});

test('real store: the call over the limit is rate_limited and the quota is untouched by it', async () => {
  const settings = env('rate.sqlite', { GORI_RATE_LIMITS: 'kakao_search:2' });
  const store = await openStore(settings);
  const handler = createHandler(settings, {
    store,
    fetcher: async () => Response.json({ documents: [] }),
  });
  try {
    const ws = await store.createWorkspace('Acme');
    const { token } = await store.createApiKey(ws.id, 'agent');
    await store.addProviderCredentials(ws.id, 'kakao_search', 'Main', {
      restApiKey: 'kk',
    });
    await store.setMonthlyCallLimit(ws.id, 100);
    const call = () =>
      handler(
        new Request(
          'https://gori.test/v1/tools/kakao_search.search_places/execute',
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: '{"query":"x"}',
          },
        ),
      );
    assert.deepEqual(
      [(await call()).status, (await call()).status],
      [200, 200],
    );
    const refused = await call();
    assert.equal(refused.status, 429);
    const limited = await refused.json();
    assert.deepEqual(
      { ...limited, execution_id: typeof limited.execution_id },
      { error: 'rate_limited', execution_id: 'string' },
    );
    assert.equal(
      await store.getCallUsage(ws.id, new Date().toISOString().slice(0, 7)),
      2,
    );
    const executions = await store.listExecutions({ workspaceId: ws.id });
    assert.equal(
      executions.filter((e) => e.error_code === 'rate_limited').length,
      1,
    );
  } finally {
    await store.close();
  }
});
