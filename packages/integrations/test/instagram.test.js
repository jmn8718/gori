import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInstagramInput, runInstagram } from '../src/instagram/api.js';
import { tools } from '@gorihq/core/tools';
import {
  scriptedFetcher,
  jsonResponse,
  assertMatchesSchema,
} from './helpers.js';

const API = 'https://graph.instagram.com/v27.0';
const parse = (id, input) => parseInstagramInput(`instagram.${id}`, input);
const run = (id, input, fetcher) =>
  runInstagram(`instagram.${id}`, input, 'ig-token', fetcher);
const urlOf = (fetcher) => new URL(fetcher.calls[0].url);
const schemaOf = (id) =>
  tools.find((tool) => tool.id === `instagram.${id}`).outputSchema;
const MEDIA_FIELDS =
  'id,media_type,caption,permalink,media_url,thumbnail_url,timestamp,like_count,comments_count';
const mediaRow = {
  id: '17895695668004550',
  media_type: 'IMAGE',
  caption: '새 메뉴',
  permalink: 'https://www.instagram.com/p/abc/',
  media_url: 'https://cdn.example/a.jpg',
  timestamp: '2026-12-01T09:00:00+0000',
  like_count: 12,
  comments_count: 3,
};
const media = {
  id: '17895695668004550',
  media_type: 'IMAGE',
  caption: '새 메뉴',
  permalink: 'https://www.instagram.com/p/abc/',
  media_url: 'https://cdn.example/a.jpg',
  thumbnail_url: null,
  timestamp: '2026-12-01T09:00:00+0000',
  like_count: 12,
  comments_count: 3,
};
const bare = {
  id: '1',
  media_type: null,
  caption: null,
  permalink: null,
  media_url: null,
  thumbnail_url: null,
  timestamp: null,
  like_count: null,
  comments_count: null,
};
const unix = (date) =>
  String(
    Date.UTC(
      ...date
        .split('-')
        .map((part, index) => Number(part) - (index === 1 ? 1 : 0)),
    ) / 1000,
  );

test("parse accepts each tool's input and rejects extras and out-of-range values", () => {
  assert.deepEqual(parse('get_profile', {}), {
    input: {},
  });
  assert.equal(parse('get_profile', { extra: 1 }), null);
  assert.deepEqual(parse('list_media', {}), {
    input: { max_results: 10 },
  });
  assert.deepEqual(
    parse('list_media', {
      max_results: 50,
      since: '2026-11-01',
      until: '2026-11-30',
    }).input,
    { max_results: 50, since: '2026-11-01', until: '2026-11-30' },
  );
  for (const bad of [
    { max_results: 51 },
    { max_results: 0 },
    { since: '2026-13-01' },
    { until: '2026-02-30' },
    { since: '2026-11-30', until: '2026-11-01' },
  ])
    assert.equal(parse('list_media', bad), null, JSON.stringify(bad));
  assert.deepEqual(parse('get_media', { id: '1789' }).input, { id: '1789' });
  for (const bad of [
    { id: 'abc' },
    { id: '' },
    {},
    { id: 1789 },
    { id: '1'.repeat(31) },
  ])
    assert.equal(parse('get_media', bad), null);
  assert.deepEqual(parse('list_media_children', { id: '1789' }).input, {
    id: '1789',
  });
  assert.deepEqual(parse('list_comments', { media_id: '1789' }).input, {
    media_id: '1789',
    max_results: 20,
  });
  assert.deepEqual(
    parse('list_comment_replies', { comment_id: '1790', max_results: 5 }).input,
    { comment_id: '1790', max_results: 5 },
  );
  assert.deepEqual(
    parse('get_media_insights', { id: '1789', metrics: ['reach', 'likes'] })
      .input,
    { id: '1789', metrics: ['reach', 'likes'] },
  );
  for (const metrics of [[], ['impressions'], Array(11).fill('reach'), 'reach'])
    assert.equal(parse('get_media_insights', { id: '1789', metrics }), null);
  assert.deepEqual(
    parse('get_account_insights', {
      metrics: ['reach'],
      since: '2026-11-01',
      until: '2026-11-30',
    }).input,
    { metrics: ['reach'], since: '2026-11-01', until: '2026-11-30' },
  );
  for (const bad of [
    { metrics: ['reach'], since: '2026-10-01', until: '2026-11-30' },
    { metrics: ['reach'], since: '2026-11-30', until: '2026-11-01' },
    { metrics: ['reach'] },
    { metrics: ['saved'], since: '2026-11-01', until: '2026-11-02' },
  ]) {
    assert.equal(parse('get_account_insights', bad), null, JSON.stringify(bad));
  }
  assert.equal(parse('get_media', { id: '1789', connection: 'shop' }), null);
  assert.equal(parseInstagramInput('instagram.nope', {}), null);
  assert.equal(parse('get_profile', null), null);
});

test('get_profile reads the connected account', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      id: '9001',
      user_id: '17841400000000001',
      username: 'gori.shop',
      name: 'Gori Shop',
      account_type: 'Business',
      followers_count: 120,
      follows_count: 5,
      media_count: 40,
    }),
  );
  const result = await run('get_profile', {}, fetcher);
  assert.equal(urlOf(fetcher).origin + urlOf(fetcher).pathname, `${API}/me`);
  assert.equal(
    urlOf(fetcher).searchParams.get('fields'),
    'user_id,username,name,account_type,biography,website,profile_picture_url,followers_count,follows_count,media_count',
  );
  assert.equal(fetcher.calls[0].init.headers.Authorization, 'Bearer ig-token');
  assert.equal(fetcher.calls[0].init.redirect, 'error');
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: {
      id: '17841400000000001',
      username: 'gori.shop',
      name: 'Gori Shop',
      account_type: 'Business',
      biography: null,
      website: null,
      profile_picture_url: null,
      followers_count: 120,
      follows_count: 5,
      media_count: 40,
    },
  });
  assertMatchesSchema(schemaOf('get_profile'), result.data);
});

test('list_media asks for the fields in one request, with dates as Unix seconds', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ data: [mediaRow, { id: '1' }], paging: { cursors: {} } }),
  );
  const result = await run(
    'list_media',
    { max_results: 2, since: '2026-11-01', until: '2026-11-30' },
    fetcher,
  );
  const url = urlOf(fetcher);
  assert.equal(url.origin + url.pathname, `${API}/me/media`);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    fields: MEDIA_FIELDS,
    limit: '2',
    since: unix('2026-11-01'),
    until: String(Number(unix('2026-11-30')) + 86400),
  });
  assert.deepEqual(result.data, { media: [media, bare] });
  assertMatchesSchema(schemaOf('list_media'), result.data);
  const plain = scriptedFetcher(() => jsonResponse({}));
  assert.deepEqual((await run('list_media', { max_results: 10 }, plain)).data, {
    media: [],
  });
  assert.equal(urlOf(plain).searchParams.has('since'), false);
});

test('get_media and list_media_children map one item or the carousel items', async () => {
  const one = scriptedFetcher(() => jsonResponse(mediaRow));
  const got = await run('get_media', { id: '17895695668004550' }, one);
  assert.equal(urlOf(one).pathname, '/v27.0/17895695668004550');
  assert.equal(urlOf(one).searchParams.get('fields'), MEDIA_FIELDS);
  assert.deepEqual(got.data, media);
  assertMatchesSchema(schemaOf('get_media'), got.data);
  const children = scriptedFetcher(() =>
    jsonResponse({
      data: [
        {
          id: '2',
          media_type: 'VIDEO',
          thumbnail_url: 'https://cdn.example/t.jpg',
        },
      ],
    }),
  );
  const kids = await run('list_media_children', { id: '1789' }, children);
  assert.equal(urlOf(children).pathname, '/v27.0/1789/children');
  assert.deepEqual(kids.data, {
    media: [
      {
        ...bare,
        id: '2',
        media_type: 'VIDEO',
        thumbnail_url: 'https://cdn.example/t.jpg',
      },
    ],
  });
  assertMatchesSchema(schemaOf('list_media_children'), kids.data);
});

test('list_comments and list_comment_replies map comments', async () => {
  const row = {
    id: '1790',
    text: '맛있어요',
    username: 'fan',
    timestamp: '2026-12-02T10:00:00+0000',
    like_count: 2,
  };
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ data: [row, { id: '1791' }] }),
  );
  const result = await run(
    'list_comments',
    { media_id: '1789', max_results: 20 },
    fetcher,
  );
  assert.equal(urlOf(fetcher).pathname, '/v27.0/1789/comments');
  assert.deepEqual(Object.fromEntries(urlOf(fetcher).searchParams), {
    fields: 'id,text,username,timestamp,like_count',
    limit: '20',
  });
  assert.deepEqual(result.data, {
    comments: [
      row,
      {
        id: '1791',
        text: null,
        username: null,
        timestamp: null,
        like_count: null,
      },
    ],
  });
  assertMatchesSchema(schemaOf('list_comments'), result.data);
  const replies = scriptedFetcher(() => jsonResponse({ data: [row] }));
  const answered = await run(
    'list_comment_replies',
    { comment_id: '1790', max_results: 5 },
    replies,
  );
  assert.equal(urlOf(replies).pathname, '/v27.0/1790/replies');
  assert.equal(urlOf(replies).searchParams.get('limit'), '5');
  assert.deepEqual(answered.data, { comments: [row] });
  assertMatchesSchema(schemaOf('list_comment_replies'), answered.data);
});

test('get_media_insights and get_account_insights ask for the metrics and map their values', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      data: [
        { name: 'reach', period: 'lifetime', values: [{ value: 300 }] },
        { name: 'likes', total_value: { value: 12 } },
        { name: 'views' },
      ],
    }),
  );
  const result = await run(
    'get_media_insights',
    { id: '1789', metrics: ['reach', 'likes', 'views'] },
    fetcher,
  );
  assert.equal(urlOf(fetcher).pathname, '/v27.0/1789/insights');
  assert.equal(urlOf(fetcher).searchParams.get('metric'), 'reach,likes,views');
  assert.deepEqual(result.data, {
    metrics: [
      { name: 'reach', value: 300 },
      { name: 'likes', value: 12 },
      { name: 'views', value: null },
    ],
  });
  assertMatchesSchema(schemaOf('get_media_insights'), result.data);
  const account = scriptedFetcher(() =>
    jsonResponse({
      data: [
        { name: 'reach', period: 'day', total_value: { value: 4500 } },
        { name: 'views', total_value: {} },
      ],
    }),
  );
  const totals = await run(
    'get_account_insights',
    { metrics: ['reach', 'views'], since: '2026-11-01', until: '2026-11-30' },
    account,
  );
  const url = urlOf(account);
  assert.equal(url.pathname, '/v27.0/me/insights');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    metric: 'reach,views',
    period: 'day',
    metric_type: 'total_value',
    since: unix('2026-11-01'),
    until: String(Number(unix('2026-11-30')) + 86400),
  });
  assert.deepEqual(totals.data, {
    metrics: [
      { name: 'reach', total: 4500 },
      { name: 'views', total: null },
    ],
  });
  assertMatchesSchema(schemaOf('get_account_insights'), totals.data);
});

test('errors become stable codes and never carry the Meta body', async () => {
  const meta =
    (code, status = 400, extra = {}) =>
    () =>
      jsonResponse(
        {
          error: {
            message: 'SECRET-BODY',
            type: 'OAuthException',
            code,
            fbtrace_id: 'trace',
            ...extra,
          },
        },
        status,
      );
  const cases = [
    [meta(190), 409, 'connection_expired'],
    [() => jsonResponse({}, 401), 409, 'connection_expired'],
    [meta(4), 429, 'provider_rate_limited'],
    [meta(17, 403), 429, 'provider_rate_limited'],
    [meta(32), 429, 'provider_rate_limited'],
    [meta(613), 429, 'provider_rate_limited'],
    [meta(80002, 403), 429, 'provider_rate_limited'],
    [() => jsonResponse({}, 429), 429, 'provider_rate_limited'],
    [meta(100, 400, { error_subcode: 33 }), 404, 'no_data'],
    [meta(100), 502, 'provider_error'],
    [() => jsonResponse({}, 500), 502, 'provider_error'],
    [() => new Response('not json', { status: 200 }), 502, 'provider_error'],
    [() => new Error('network'), 502, 'provider_unavailable'],
  ];
  for (const [handler, status, error] of cases) {
    const result = await run(
      'get_media',
      { id: '1789' },
      scriptedFetcher(handler),
    );
    assert.deepEqual(
      result,
      { status, error, providerAttempts: 1 },
      `${status} ${error}`,
    );
    assert.ok(!JSON.stringify(result).includes('SECRET-BODY'));
  }
});

test('every Instagram tool is in the catalog with its scope, a Korean description and an output schema', () => {
  const instagram = tools.filter((tool) => tool.provider === 'instagram');
  const scopes = Object.fromEntries(
    instagram.map((tool) => [tool.id, tool.connection.scope]),
  );
  assert.deepEqual(scopes, {
    'instagram.get_profile': 'instagram_business_basic',
    'instagram.list_media': 'instagram_business_basic',
    'instagram.get_media': 'instagram_business_basic',
    'instagram.list_media_children': 'instagram_business_basic',
    'instagram.list_comments': 'instagram_business_manage_comments',
    'instagram.list_comment_replies': 'instagram_business_manage_comments',
    'instagram.get_media_insights': 'instagram_business_manage_insights',
    'instagram.get_account_insights': 'instagram_business_manage_insights',
    'instagram.get_publishing_limit': 'instagram_business_basic',
    'instagram.create_post': 'instagram_business_content_publish',
    'instagram.reply_to_comment': 'instagram_business_manage_comments',
    'instagram.hide_comment': 'instagram_business_manage_comments',
    'instagram.delete_comment': 'instagram_business_manage_comments',
  });
  const writes = Object.fromEntries(
    instagram
      .filter((tool) => tool.access === 'write')
      .map((tool) => [tool.id, [tool.approval, tool.destructive]]),
  );
  assert.deepEqual(writes, {
    'instagram.create_post': ['none', false],
    'instagram.reply_to_comment': ['none', false],
    'instagram.hide_comment': ['none', undefined],
    'instagram.delete_comment': ['none', undefined],
  });
  for (const tool of instagram) {
    assert.equal(tool.connection.provider, 'instagram');
    assert.match(tool.description, /인스타그램/);
    assert.equal(tool.outputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.properties.connection, {
      type: 'string',
      minLength: 1,
      maxLength: 100,
    });
  }
});

// Write tools: publishing and comment moderation.
const noSleep = () => {
  noSleep.calls += 1;
  return Promise.resolve();
};
noSleep.calls = 0;
const runW = (id, input, fetcher) =>
  runInstagram(`instagram.${id}`, input, 'ig-token', fetcher, noSleep);
const status = (code) => () => jsonResponse({ id: 'c1', status_code: code });
const paths = (fetcher) =>
  fetcher.calls.map(
    (call) =>
      `${call.init.method ?? 'GET'} ${new URL(call.url).pathname.replace('/v27.0', '')}`,
  );
// A POST carries its parameters in a form body, a GET in the query.
const param = (call, name) =>
  (call.init.method === 'POST'
    ? new URLSearchParams(call.init.body)
    : new URL(call.url).searchParams
  ).get(name);

test('create_post parses exactly one source, https URLs and a bounded caption', () => {
  const ok = (input) => parse('create_post', input)?.input;
  assert.deepEqual(ok({ image_url: 'https://x.test/a.jpg', caption: 'hi' }), {
    image_url: 'https://x.test/a.jpg',
    caption: 'hi',
  });
  assert.deepEqual(ok({ video_url: 'https://x.test/a.mp4' }), {
    video_url: 'https://x.test/a.mp4',
  });
  assert.deepEqual(ok({ container_id: '1789' }), { container_id: '1789' });
  assert.equal(
    ok({
      items: [
        { image_url: 'https://x.test/a.jpg' },
        { video_url: 'https://x.test/b.mp4' },
      ],
    }).items.length,
    2,
  );
  const img = { image_url: 'https://x.test/a.jpg' };
  for (const bad of [
    { image_url: 'http://x.test/a.jpg' },
    { image_url: 'not a url' },
    {},
    { ...img, video_url: 'https://x.test/a.mp4' },
    { ...img, items: [img, img] },
    { ...img, container_id: '1' },
    { container_id: '1', caption: 'x' },
    { ...img, caption: 'x'.repeat(2201) },
    { ...img, caption: 1 },
    { items: [img] },
    { items: Array(11).fill(img) },
    { items: [img, { ...img, video_url: 'https://x.test/a.mp4' }] },
    { items: [img, { image_url: 'http://x.test/b.jpg' }] },
    { container_id: 'abc' },
    { ...img, extra: 1 },
  ])
    assert.equal(ok(bad), undefined, JSON.stringify(bad));
});

test('create_post publishes a single image: container, status poll, then media_publish in order', async () => {
  const fetcher = scriptedFetcher(
    () => jsonResponse({ id: '555' }),
    status('FINISHED'),
    () => jsonResponse({ id: '777' }),
  );
  const result = await runW(
    'create_post',
    { image_url: 'https://x.test/a.jpg', caption: '새 메뉴' },
    fetcher,
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { status: 'published', media_id: '777' },
  });
  assert.deepEqual(paths(fetcher), [
    'POST /me/media',
    'GET /555',
    'POST /me/media_publish',
  ]);
  assert.equal(param(fetcher.calls[0], 'image_url'), 'https://x.test/a.jpg');
  assert.equal(param(fetcher.calls[0], 'caption'), '새 메뉴');
  assert.equal(param(fetcher.calls[1], 'fields'), 'status_code');
  assert.equal(param(fetcher.calls[2], 'creation_id'), '555');
  for (const post of [0, 2].map((n) => fetcher.calls[n])) {
    assert.equal(new URL(post.url).search, '', 'a POST has no query string');
    assert.equal(
      post.init.headers['content-type'],
      'application/x-www-form-urlencoded',
    );
  }
  assert.equal(fetcher.calls[1].init.body, undefined);
  assertMatchesSchema(schemaOf('create_post'), result.data);
});

test('create_post publishes a video as a Reel', async () => {
  const fetcher = scriptedFetcher(
    () => jsonResponse({ id: '555' }),
    status('FINISHED'),
    () => jsonResponse({ id: '777' }),
  );
  await runW('create_post', { video_url: 'https://x.test/a.mp4' }, fetcher);
  assert.equal(param(fetcher.calls[0], 'media_type'), 'REELS');
  assert.equal(param(fetcher.calls[0], 'video_url'), 'https://x.test/a.mp4');
});

test('create_post builds a carousel: one child container per item, then the parent with their ids', async () => {
  const fetcher = scriptedFetcher(
    () => jsonResponse({ id: '11' }),
    () => jsonResponse({ id: '12' }),
    () => jsonResponse({ id: '13' }),
    status('FINISHED'),
    () => jsonResponse({ id: '777' }),
  );
  const result = await runW(
    'create_post',
    {
      items: [
        { image_url: 'https://x.test/a.jpg' },
        { video_url: 'https://x.test/b.mp4' },
      ],
      caption: 'c',
    },
    fetcher,
  );
  assert.deepEqual(result.data, { status: 'published', media_id: '777' });
  assert.deepEqual(paths(fetcher), [
    'POST /me/media',
    'POST /me/media',
    'POST /me/media',
    'GET /13',
    'POST /me/media_publish',
  ]);
  assert.equal(param(fetcher.calls[0], 'is_carousel_item'), 'true');
  assert.equal(param(fetcher.calls[1], 'media_type'), 'VIDEO');
  assert.equal(param(fetcher.calls[2], 'media_type'), 'CAROUSEL');
  assert.equal(param(fetcher.calls[2], 'children'), '11,12');
  assert.equal(param(fetcher.calls[2], 'caption'), 'c');
});

test('create_post still processing after five polls returns in_progress and publishes nothing', async () => {
  noSleep.calls = 0;
  const fetcher = scriptedFetcher(
    () => jsonResponse({ id: '555' }),
    status('IN_PROGRESS'),
  );
  const result = await runW(
    'create_post',
    { video_url: 'https://x.test/a.mp4' },
    fetcher,
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { status: 'in_progress', container_id: '555' },
  });
  assert.deepEqual(paths(fetcher), [
    'POST /me/media',
    ...Array(5).fill('GET /555'),
  ]);
  assert.equal(noSleep.calls, 4);
  assertMatchesSchema(schemaOf('create_post'), result.data);
});

test('create_post with a container_id publishes that container', async () => {
  const fetcher = scriptedFetcher(status('FINISHED'), () =>
    jsonResponse({ id: '777' }),
  );
  const result = await runW('create_post', { container_id: '555' }, fetcher);
  assert.deepEqual(result.data, { status: 'published', media_id: '777' });
  assert.deepEqual(paths(fetcher), ['GET /555', 'POST /me/media_publish']);
  assert.equal(param(fetcher.calls[1], 'creation_id'), '555');
});

test('create_post maps a failed container to 422 media_failed and publishes nothing', async () => {
  for (const code of ['ERROR', 'EXPIRED']) {
    const fetcher = scriptedFetcher(
      () => jsonResponse({ id: '555' }),
      status(code),
    );
    assert.deepEqual(
      await runW('create_post', { image_url: 'https://x.test/a.jpg' }, fetcher),
      {
        status: 422,
        error: 'media_failed',
        providerAttempts: 1,
        container_id: '555',
      },
    );
    assert.deepEqual(paths(fetcher), ['POST /me/media', 'GET /555']);
  }
});

test('create_post whose media_publish fails after the container is FINISHED returns the container_id', async () => {
  const fetcher = scriptedFetcher(
    () => jsonResponse({ id: '555' }),
    status('FINISHED'),
    () => new DOMException('timed out', 'TimeoutError'),
  );
  assert.deepEqual(
    await runW('create_post', { image_url: 'https://x.test/a.jpg' }, fetcher),
    {
      status: 502,
      error: 'provider_unavailable',
      providerAttempts: 1,
      container_id: '555',
    },
  );
});

test('the publishing limit is 429 provider_rate_limited and provider text is never forwarded', async () => {
  const limited = scriptedFetcher(() =>
    jsonResponse(
      {
        error: {
          message: 'SECRET-BODY',
          type: 'OAuthException',
          code: 9,
          error_subcode: 2207042,
        },
      },
      400,
    ),
  );
  const result = await runW(
    'create_post',
    { image_url: 'https://x.test/a.jpg' },
    limited,
  );
  assert.deepEqual(result, {
    status: 429,
    error: 'provider_rate_limited',
    providerAttempts: 1,
  });
  const nobody = await runW(
    'create_post',
    { image_url: 'https://x.test/a.jpg' },
    scriptedFetcher(() =>
      jsonResponse({ error: { message: 'SECRET-BODY', code: 100 } }, 400),
    ),
  );
  assert.deepEqual(nobody, {
    status: 502,
    error: 'provider_error',
    providerAttempts: 1,
  });
  const noId = await runW(
    'create_post',
    { image_url: 'https://x.test/a.jpg' },
    scriptedFetcher(() => jsonResponse({})),
  );
  assert.equal(noId.error, 'provider_error');
});

test('get_publishing_limit returns the quota usage and total', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      data: [
        { quota_usage: 4, config: { quota_total: 100, quota_duration: 86400 } },
      ],
    }),
  );
  const result = await runW('get_publishing_limit', {}, fetcher);
  assert.deepEqual(result.data, { quota_usage: 4, quota_total: 100 });
  assert.equal(urlOf(fetcher).pathname, '/v27.0/me/content_publishing_limit');
  assert.equal(urlOf(fetcher).searchParams.get('fields'), 'quota_usage,config');
  assertMatchesSchema(schemaOf('get_publishing_limit'), result.data);
  assert.deepEqual(parse('get_publishing_limit', {}), {
    input: {},
  });
});

test('reply_to_comment, hide_comment and delete_comment call the comment endpoints', async () => {
  let fetcher = scriptedFetcher(() => jsonResponse({ id: '9001' }));
  let result = await runW(
    'reply_to_comment',
    { comment_id: '1790', message: 'thanks' },
    fetcher,
  );
  assert.deepEqual(result.data, { id: '9001' });
  assert.deepEqual(paths(fetcher), ['POST /1790/replies']);
  assert.equal(param(fetcher.calls[0], 'message'), 'thanks');
  assertMatchesSchema(schemaOf('reply_to_comment'), result.data);
  fetcher = scriptedFetcher(() => jsonResponse({ success: true }));
  result = await runW(
    'hide_comment',
    { comment_id: '1790', hide: true },
    fetcher,
  );
  assert.deepEqual(result.data, { hidden: true });
  assert.deepEqual(paths(fetcher), ['POST /1790']);
  assert.equal(param(fetcher.calls[0], 'hide'), 'true');
  result = await runW(
    'hide_comment',
    { comment_id: '1790', hide: false },
    scriptedFetcher(() => jsonResponse({ success: true })),
  );
  assert.deepEqual(result.data, { hidden: false });
  assertMatchesSchema(schemaOf('hide_comment'), result.data);
  fetcher = scriptedFetcher(() => jsonResponse({ success: true }));
  result = await runW('delete_comment', { comment_id: '1790' }, fetcher);
  assert.deepEqual(result.data, { deleted: true });
  assert.deepEqual(paths(fetcher), ['DELETE /1790']);
  assertMatchesSchema(schemaOf('delete_comment'), result.data);
});

test('comment write inputs are validated', () => {
  assert.equal(
    parse('reply_to_comment', { comment_id: '1', message: '' }),
    null,
  );
  assert.equal(
    parse('reply_to_comment', { comment_id: '1', message: 'x'.repeat(2201) }),
    null,
  );
  assert.equal(
    parse('reply_to_comment', { comment_id: 'x', message: 'a' }),
    null,
  );
  assert.deepEqual(
    parse('reply_to_comment', { comment_id: '1', message: 'a' }).input,
    { comment_id: '1', message: 'a' },
  );
  assert.equal(parse('hide_comment', { comment_id: '1' }), null);
  assert.equal(parse('hide_comment', { comment_id: '1', hide: 'true' }), null);
  assert.deepEqual(
    parse('hide_comment', { comment_id: '1', hide: false }).input,
    { comment_id: '1', hide: false },
  );
  assert.equal(parse('delete_comment', { comment_id: '1', extra: 1 }), null);
  assert.deepEqual(parse('delete_comment', { comment_id: '1' }).input, {
    comment_id: '1',
  });
});

test('write tools turn an expired token into connection_expired and a rate limit into provider_rate_limited', async () => {
  const inputs = {
    create_post: { image_url: 'https://x.test/a.jpg' },
    reply_to_comment: { comment_id: '1', message: 'a' },
    hide_comment: { comment_id: '1', hide: true },
    delete_comment: { comment_id: '1' },
  };
  for (const [name, input] of Object.entries(inputs)) {
    assert.deepEqual(
      await runW(
        name,
        input,
        scriptedFetcher(() =>
          jsonResponse({ error: { message: 'SECRET-BODY', code: 190 } }, 401),
        ),
      ),
      { status: 409, error: 'connection_expired', providerAttempts: 1 },
      name,
    );
    assert.deepEqual(
      await runW(
        name,
        input,
        scriptedFetcher(() => jsonResponse({}, 429)),
      ),
      { status: 429, error: 'provider_rate_limited', providerAttempts: 1 },
      name,
    );
    assert.equal(
      (
        await runW(
          name,
          input,
          scriptedFetcher(() => new Error('down')),
        )
      ).error,
      'provider_unavailable',
      name,
    );
  }
});

test('create_post with an already PUBLISHED container is final and sends no media_publish', async () => {
  const fetcher = scriptedFetcher(status('PUBLISHED'));
  const result = await runW('create_post', { container_id: '555' }, fetcher);
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { status: 'published', container_id: '555' },
  });
  assert.deepEqual(paths(fetcher), ['GET /555']);
  assertMatchesSchema(schemaOf('create_post'), result.data);
});
