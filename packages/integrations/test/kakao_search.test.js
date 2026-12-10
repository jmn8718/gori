import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool, tools } from '@gorihq/core/tools';
import {
  scriptedFetcher,
  jsonResponse,
  assertMatchesSchema,
} from './helpers.js';

const ADDRESS = 'kakao_search.search_address';
const withKey = {
  get: async () => ({ secrets: { restApiKey: 'kk-rest' } }),
  missing: { status: 503, error: 'provider_not_configured' },
};
const noKey = {
  get: async () => null,
  missing: { status: 503, error: 'provider_not_configured' },
};

test("search_address returns coordinates from Kakao's address search", async () => {
  const body = {
    meta: { total_count: 1, pageable_count: 1, is_end: true },
    documents: [
      {
        address_name: '서울 중구 세종대로 110',
        address_type: 'ROAD_ADDR',
        x: '126.9779',
        y: '37.5663',
      },
    ],
  };
  const fetcher = scriptedFetcher(() => jsonResponse(body));
  const result = await executeTool(
    ADDRESS,
    { query: ' 세종대로 110 ' },
    withKey,
    fetcher,
  );
  const url = new URL(fetcher.calls[0].url);
  assert.equal(
    url.origin + url.pathname,
    'https://dapi.kakao.com/v2/local/search/address.json',
  );
  assert.equal(url.searchParams.get('query'), '세종대로 110');
  assert.equal(fetcher.calls[0].init.headers.Authorization, 'KakaoAK kk-rest');
  assert.equal(fetcher.calls[0].init.redirect, 'error');
  assert.deepEqual(result, { status: 200, data: body, providerAttempts: 1 });
  assertMatchesSchema(
    tools.find((tool) => tool.id === ADDRESS).outputSchema,
    result.data,
  );
});

test('search_address rejects invalid input before calling Kakao', async () => {
  const fetcher = scriptedFetcher(() => jsonResponse({}));
  for (const bad of [
    {},
    { query: '' },
    { query: '  ' },
    { query: 'x'.repeat(201) },
    { query: 1 },
    { query: 'x', page: 2 },
  ]) {
    assert.equal(
      (await executeTool(ADDRESS, bad, withKey, fetcher)).status,
      400,
      JSON.stringify(bad),
    );
  }
  assert.equal(fetcher.calls.length, 0);
});

test("search_address without a key answers the resolver's missing response", async () => {
  assert.deepEqual(
    await executeTool(
      ADDRESS,
      { query: '세종대로 110' },
      noKey,
      scriptedFetcher(() => jsonResponse({})),
    ),
    { status: 503, error: 'provider_not_configured', providerAttempts: 0 },
  );
});

test("search_address hides Kakao's errors behind stable codes", async () => {
  const failed = await executeTool(
    ADDRESS,
    { query: 'x' },
    withKey,
    scriptedFetcher(() => new Response('secret detail', { status: 401 })),
  );
  assert.deepEqual(failed, {
    status: 502,
    error: 'provider_error',
    providerAttempts: 1,
  });
  assert.deepEqual(
    await executeTool(
      ADDRESS,
      { query: 'x' },
      withKey,
      scriptedFetcher(() => new Response('', { status: 429 })),
    ),
    { status: 429, error: 'provider_rate_limited', providerAttempts: 1 },
  );
  for (const body of ['<html>not json</html>', '[]', 'null', '"text"'])
    assert.deepEqual(
      await executeTool(
        ADDRESS,
        { query: 'x' },
        withKey,
        scriptedFetcher(() => new Response(body, { status: 200 })),
      ),
      { status: 502, error: 'provider_error', providerAttempts: 1 },
      body,
    );
  assert.deepEqual(
    await executeTool(
      ADDRESS,
      { query: 'x' },
      withKey,
      scriptedFetcher(() => new Error('down')),
    ),
    { status: 502, error: 'provider_unavailable', providerAttempts: 1 },
  );
});
