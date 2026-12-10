import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYoutubeInput, runYoutube } from '../src/youtube/api.js';
import { tools } from '@gorihq/core/tools';
import {
  scriptedFetcher,
  jsonResponse,
  assertMatchesSchema,
} from './helpers.js';

const VID = 'dQw4w9WgXcQ';
const CHANNEL = 'UC' + 'a'.repeat(22);
const snippet = (over = {}) => ({
  title: 'T',
  channelId: CHANNEL,
  channelTitle: 'Chan',
  publishedAt: '2026-01-01T00:00:00Z',
  description: 'D',
  ...over,
});
const video = {
  id: VID,
  title: 'T',
  channel_id: CHANNEL,
  channel_title: 'Chan',
  published_at: '2026-01-01T00:00:00Z',
  description: 'D',
};
const url = (fetcher, index = 0) => new URL(fetcher.calls[index].url);
const run = (toolId, input, ...handlers) => {
  const fetcher = scriptedFetcher(...handlers);
  return runYoutube(toolId, input, 'tok', fetcher).then((result) => ({
    result,
    fetcher,
  }));
};
const schemaOf = (id) => tools.find((tool) => tool.id === id).outputSchema;

test("parse accepts each tool's input and rejects extras and out-of-range values", () => {
  const parse = parseYoutubeInput;
  assert.deepEqual(
    parse('youtube.search_videos', { query: ' cats ', connection: 'work' }),
    { input: { query: 'cats', max_results: 10 }, connection: 'work' },
  );
  assert.equal(
    parse('youtube.search_videos', { query: 'x', max_results: 26 }),
    null,
  );
  assert.equal(parse('youtube.search_videos', { query: '' }), null);
  assert.equal(parse('youtube.search_videos', { query: 'x', extra: 1 }), null);
  assert.deepEqual(parse('youtube.get_video', { ids: [VID] }), {
    input: { ids: [VID] },
    connection: undefined,
  });
  for (const ids of [[], Array(51).fill(VID), ['short'], VID])
    assert.equal(parse('youtube.get_video', { ids }), null);
  assert.deepEqual(parse('youtube.list_my_videos', {}), {
    input: { max_results: 10 },
    connection: undefined,
  });
  assert.equal(parse('youtube.list_my_videos', { max_results: 51 }), null);
  assert.deepEqual(parse('youtube.get_channel', { handle: '@gori' }), {
    input: { handle: '@gori' },
    connection: undefined,
  });
  assert.deepEqual(parse('youtube.get_channel', { mine: true }), {
    input: { mine: true },
    connection: undefined,
  });
  for (const input of [
    {},
    { id: CHANNEL, mine: true },
    { mine: false },
    { id: 'nope' },
    { handle: 'a b' },
  ])
    assert.equal(parse('youtube.get_channel', input), null);
  assert.deepEqual(
    parse('youtube.list_channel_videos', { channel_id: CHANNEL }),
    { input: { channel_id: CHANNEL, max_results: 10 }, connection: undefined },
  );
  assert.equal(parse('youtube.list_channel_videos', {}), null);
  assert.deepEqual(
    parse('youtube.list_playlists', { mine: true, max_results: 50 }),
    { input: { mine: true, max_results: 50 }, connection: undefined },
  );
  assert.equal(
    parse('youtube.list_playlists', { channel_id: CHANNEL, mine: true }),
    null,
  );
  assert.deepEqual(
    parse('youtube.list_playlist_items', { playlist_id: 'PL123' }),
    { input: { playlist_id: 'PL123', max_results: 10 }, connection: undefined },
  );
  assert.equal(
    parse('youtube.list_playlist_items', { playlist_id: 'a/b' }),
    null,
  );
  assert.deepEqual(parse('youtube.list_subscriptions', {}), {
    input: { max_results: 10 },
    connection: undefined,
  });
  assert.deepEqual(parse('youtube.list_categories', {}), {
    input: { region_code: 'KR' },
    connection: undefined,
  });
  assert.deepEqual(parse('youtube.list_categories', { region_code: 'us' }), {
    input: { region_code: 'US' },
    connection: undefined,
  });
  assert.equal(parse('youtube.list_categories', { region_code: 'kor' }), null);
  assert.equal(parse('youtube.search_videos', null), null);
  assert.equal(
    parse('youtube.search_videos', { query: 'x', connection: ' ' }),
    null,
  );
});

test('search maps items to videos and asks only for videos', async () => {
  const { result, fetcher } = await run(
    'youtube.search_videos',
    { query: 'cats', max_results: 5 },
    () =>
      jsonResponse({ items: [{ id: { videoId: VID }, snippet: snippet() }] }),
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { videos: [video] },
  });
  const sent = url(fetcher);
  assert.equal(
    sent.origin + sent.pathname,
    'https://www.googleapis.com/youtube/v3/search',
  );
  assert.deepEqual(Object.fromEntries(sent.searchParams), {
    part: 'snippet',
    type: 'video',
    q: 'cats',
    maxResults: '5',
  });
  assert.equal(fetcher.calls[0].init.headers.Authorization, 'Bearer tok');
  assertMatchesSchema(schemaOf('youtube.search_videos'), result.data);
});

test('get_video asks for all ids at once, returns numbers, null for hidden counts, and no_data when nothing is found', async () => {
  const item = {
    id: VID,
    snippet: snippet(),
    contentDetails: { duration: 'PT3M33S' },
    statistics: { viewCount: '12' },
  };
  const { result, fetcher } = await run(
    'youtube.get_video',
    { ids: [VID, 'abcdefghijk'] },
    () => jsonResponse({ items: [item] }),
  );
  assert.deepEqual(result.data, {
    videos: [
      {
        ...video,
        duration: 'PT3M33S',
        view_count: 12,
        like_count: null,
        comment_count: null,
      },
    ],
  });
  assert.deepEqual(
    [
      url(fetcher).pathname,
      url(fetcher).searchParams.get('id'),
      url(fetcher).searchParams.get('part'),
    ],
    [
      '/youtube/v3/videos',
      `${VID},abcdefghijk`,
      'snippet,contentDetails,statistics',
    ],
  );
  assertMatchesSchema(schemaOf('youtube.get_video'), result.data);
  assert.deepEqual(
    (
      await run('youtube.get_video', { ids: [VID] }, () =>
        jsonResponse({ items: [] }),
      )
    ).result,
    { status: 404, error: 'no_data', providerAttempts: 1 },
  );
});

test('list_my_videos reads the uploads playlist, and a Google account without a channel gets an empty list', async () => {
  const { result, fetcher } = await run(
    'youtube.list_my_videos',
    { max_results: 3 },
    () =>
      jsonResponse({
        items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }],
      }),
    () =>
      jsonResponse({
        items: [{ snippet: snippet({ resourceId: { videoId: VID } }) }],
      }),
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { videos: [video] },
  });
  assert.deepEqual(Object.fromEntries(url(fetcher, 0).searchParams), {
    part: 'contentDetails',
    mine: 'true',
  });
  assert.deepEqual(
    [
      url(fetcher, 1).pathname,
      ...['part', 'playlistId', 'maxResults'].map((name) =>
        url(fetcher, 1).searchParams.get(name),
      ),
    ],
    ['/youtube/v3/playlistItems', 'snippet', 'UU1', '3'],
  );
  assertMatchesSchema(schemaOf('youtube.list_my_videos'), result.data);
  const none = await run('youtube.list_my_videos', { max_results: 10 }, () =>
    jsonResponse({ items: [] }),
  );
  assert.deepEqual(none.result, {
    status: 200,
    providerAttempts: 1,
    data: { videos: [] },
  });
  assert.equal(none.fetcher.calls.length, 1);
});

test("list_channel_videos reads that channel's uploads; an unknown channel is no_data", async () => {
  const { result, fetcher } = await run(
    'youtube.list_channel_videos',
    { channel_id: CHANNEL, max_results: 10 },
    () =>
      jsonResponse({
        items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU2' } } }],
      }),
    () =>
      jsonResponse({
        items: [{ snippet: snippet({ resourceId: { videoId: VID } }) }],
      }),
  );
  assert.deepEqual(result.data, { videos: [video] });
  assert.deepEqual(Object.fromEntries(url(fetcher, 0).searchParams), {
    part: 'contentDetails',
    id: CHANNEL,
  });
  assert.equal(url(fetcher, 1).searchParams.get('playlistId'), 'UU2');
  assert.deepEqual(
    (
      await run(
        'youtube.list_channel_videos',
        { channel_id: CHANNEL, max_results: 10 },
        () => jsonResponse({ items: [] }),
      )
    ).result,
    { status: 404, error: 'no_data', providerAttempts: 1 },
  );
});

test('get_channel looks up by id, handle or mine and maps counts; hidden subscribers are null', async () => {
  const item = {
    id: CHANNEL,
    snippet: {
      title: 'Chan',
      description: 'D',
      customUrl: '@chan',
      publishedAt: '2020-01-01T00:00:00Z',
    },
    statistics: {
      viewCount: '100',
      subscriberCount: '7',
      hiddenSubscriberCount: true,
      videoCount: '3',
    },
    contentDetails: { relatedPlaylists: { uploads: 'UU9' } },
  };
  const { result, fetcher } = await run(
    'youtube.get_channel',
    { handle: '@chan' },
    () => jsonResponse({ items: [item] }),
  );
  assert.deepEqual(result.data, {
    id: CHANNEL,
    title: 'Chan',
    description: 'D',
    handle: '@chan',
    published_at: '2020-01-01T00:00:00Z',
    subscriber_count: null,
    video_count: 3,
    view_count: 100,
    uploads_playlist_id: 'UU9',
  });
  assert.deepEqual(Object.fromEntries(url(fetcher).searchParams), {
    part: 'snippet,statistics,contentDetails',
    forHandle: '@chan',
  });
  assertMatchesSchema(schemaOf('youtube.get_channel'), result.data);
  assert.equal(
    url(
      (
        await run('youtube.get_channel', { mine: true }, () =>
          jsonResponse({ items: [item] }),
        )
      ).fetcher,
    ).searchParams.get('mine'),
    'true',
  );
  assert.equal(
    url(
      (
        await run('youtube.get_channel', { id: CHANNEL }, () =>
          jsonResponse({ items: [item] }),
        )
      ).fetcher,
    ).searchParams.get('id'),
    CHANNEL,
  );
  assert.deepEqual(
    (await run('youtube.get_channel', { id: CHANNEL }, () => jsonResponse({})))
      .result,
    { status: 404, error: 'no_data', providerAttempts: 1 },
  );
});

test('list_playlists, list_playlist_items, list_subscriptions and list_categories map their items', async () => {
  const playlists = await run(
    'youtube.list_playlists',
    { channel_id: CHANNEL, max_results: 10 },
    () =>
      jsonResponse({
        items: [
          { id: 'PL1', snippet: snippet(), contentDetails: { itemCount: 4 } },
        ],
      }),
  );
  assert.deepEqual(playlists.result.data, {
    playlists: [
      {
        id: 'PL1',
        title: 'T',
        description: 'D',
        published_at: '2026-01-01T00:00:00Z',
        item_count: 4,
      },
    ],
  });
  assert.deepEqual(Object.fromEntries(url(playlists.fetcher).searchParams), {
    part: 'snippet,contentDetails',
    channelId: CHANNEL,
    maxResults: '10',
  });
  assertMatchesSchema(
    schemaOf('youtube.list_playlists'),
    playlists.result.data,
  );

  const items = await run(
    'youtube.list_playlist_items',
    { playlist_id: 'PL1', max_results: 10 },
    () =>
      jsonResponse({
        items: [{ snippet: snippet({ resourceId: { videoId: VID } }) }],
      }),
  );
  assert.deepEqual(items.result.data, { videos: [video] });

  const subscriptions = await run(
    'youtube.list_subscriptions',
    { max_results: 10 },
    () =>
      jsonResponse({
        items: [
          {
            snippet: {
              title: 'Other',
              description: 'O',
              resourceId: { channelId: CHANNEL },
            },
          },
        ],
      }),
  );
  assert.deepEqual(subscriptions.result.data, {
    channels: [{ id: CHANNEL, title: 'Other', description: 'O' }],
  });
  assert.deepEqual(
    Object.fromEntries(url(subscriptions.fetcher).searchParams),
    { part: 'snippet', mine: 'true', maxResults: '10' },
  );
  assertMatchesSchema(
    schemaOf('youtube.list_subscriptions'),
    subscriptions.result.data,
  );

  const categories = await run(
    'youtube.list_categories',
    { region_code: 'KR' },
    () => jsonResponse({ items: [{ id: '10', snippet: { title: 'Music' } }] }),
  );
  assert.deepEqual(categories.result.data, {
    categories: [{ id: '10', title: 'Music' }],
  });
  assert.deepEqual(Object.fromEntries(url(categories.fetcher).searchParams), {
    part: 'snippet',
    regionCode: 'KR',
  });
  assertMatchesSchema(
    schemaOf('youtube.list_categories'),
    categories.result.data,
  );
});

test('quota and errors become stable codes and never carry the provider body', async () => {
  const secret = 'PROVIDER-SECRET-TEXT';
  const cases = [
    [
      () =>
        jsonResponse(
          { error: { message: secret, errors: [{ reason: 'quotaExceeded' }] } },
          403,
        ),
      429,
      'provider_rate_limited',
    ],
    [
      () =>
        jsonResponse(
          {
            error: {
              message: secret,
              errors: [{ reason: 'rateLimitExceeded' }],
            },
          },
          403,
        ),
      429,
      'provider_rate_limited',
    ],
    [
      () => jsonResponse({ error: { message: secret } }, 429),
      429,
      'provider_rate_limited',
    ],
    [
      () =>
        jsonResponse(
          { error: { message: secret, errors: [{ reason: 'forbidden' }] } },
          403,
        ),
      502,
      'provider_error',
    ],
    [() => new Response(secret, { status: 403 }), 502, 'provider_error'],
    [
      () => jsonResponse({ error: { message: secret } }, 401),
      409,
      'connection_expired',
    ],
    [() => new Error(secret), 502, 'provider_unavailable'],
    [() => new Response('not json', { status: 200 }), 502, 'provider_error'],
  ];
  for (const [answer, status, error] of cases) {
    const { result } = await run(
      'youtube.search_videos',
      { query: 'x', max_results: 10 },
      answer,
    );
    assert.deepEqual([result.status, result.error], [status, error]);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  // A missing playlist is no_data; elsewhere a 404 stays a provider error.
  const missing = await run(
    'youtube.list_playlist_items',
    { playlist_id: 'PL1', max_results: 10 },
    () => jsonResponse({ error: { message: secret } }, 404),
  );
  assert.deepEqual(missing.result, {
    status: 404,
    error: 'no_data',
    providerAttempts: 1,
  });
  assert.equal(
    (
      await run('youtube.search_videos', { query: 'x', max_results: 10 }, () =>
        jsonResponse({}, 404),
      )
    ).result.status,
    502,
  );
});

test('every YouTube read tool is in the catalog with the readonly scope, a Korean description and an output schema', () => {
  const youtube = tools.filter(
    (tool) =>
      tool.provider === 'youtube' &&
      tool.access === 'read' &&
      tool.id !== 'youtube.list_comment_threads',
  );
  assert.deepEqual(youtube.map((tool) => tool.id).sort(), [
    'youtube.get_channel',
    'youtube.get_video',
    'youtube.list_categories',
    'youtube.list_channel_videos',
    'youtube.list_my_videos',
    'youtube.list_playlist_items',
    'youtube.list_playlists',
    'youtube.list_subscriptions',
    'youtube.search_videos',
  ]);
  for (const tool of youtube) {
    assert.deepEqual(tool.connection, {
      provider: 'google',
      scope: 'https://www.googleapis.com/auth/youtube.readonly',
    });
    assert.match(tool.description, /유튜브/);
    assert.equal(tool.outputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test('a handle in any script is accepted, and the schema agrees with the parser', () => {
  const pattern = new RegExp(
    tools.find((tool) => tool.id === 'youtube.get_channel').inputSchema
      .properties.handle.pattern,
    'u',
  );
  for (const handle of ['@한국채널', '한국채널', '@café.tv', '@abc']) {
    assert.deepEqual(
      parseYoutubeInput('youtube.get_channel', { handle }),
      { input: { handle }, connection: undefined },
      handle,
    );
    assert.ok(pattern.test(handle), handle);
  }
  for (const handle of ['@a b', '@ab', '@x/y', '@' + 'a'.repeat(31)]) {
    assert.equal(
      parseYoutubeInput('youtube.get_channel', { handle }),
      null,
      handle,
    );
    assert.ok(!pattern.test(handle), handle);
  }
});

test('a channel that exists but never uploaded lists no videos instead of no_data', async () => {
  const { result } = await run(
    'youtube.list_channel_videos',
    { channel_id: CHANNEL, max_results: 10 },
    () =>
      jsonResponse({
        items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU3' } } }],
      }),
    () =>
      jsonResponse(
        { error: { errors: [{ reason: 'playlistNotFound' }] } },
        404,
      ),
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { videos: [] },
  });
});

// --- Write tools (#65) ---
const PL = 'PLabc123';
const ITEM = 'UExhYmMxMjMuMDEyMzQ1Njc4OUFC';
const COMMENT = 'Ugx1234567890abcdef';
const sent = (fetcher, index = 0) => ({
  method: fetcher.calls[index].init.method,
  path: url(fetcher, index).pathname.replace('/youtube/v3/', ''),
  params: Object.fromEntries(url(fetcher, index).searchParams),
  body:
    fetcher.calls[index].init.body === undefined
      ? undefined
      : JSON.parse(fetcher.calls[index].init.body),
});
const empty = () => new Response(null, { status: 204 });

test('write parsers accept valid input, default privacy to private, and reject bad input', () => {
  const parse = (id, input) => parseYoutubeInput(id, input)?.input ?? null;
  assert.deepEqual(parse('youtube.create_playlist', { title: 'T' }), {
    title: 'T',
    privacy: 'private',
  });
  assert.equal(parse('youtube.create_playlist', { title: '' }), null);
  assert.equal(
    parse('youtube.create_playlist', { title: 'x'.repeat(151) }),
    null,
  );
  assert.equal(
    parse('youtube.create_playlist', { title: 'T', privacy: 'secret' }),
    null,
  );
  assert.equal(parse('youtube.update_playlist', { id: PL }), null);
  assert.deepEqual(parse('youtube.update_playlist', { id: PL, title: 'N' }), {
    id: PL,
    title: 'N',
  });
  assert.deepEqual(
    parse('youtube.add_playlist_item', {
      playlist_id: PL,
      video_id: VID,
      position: 0,
    }),
    { playlist_id: PL, video_id: VID, position: 0 },
  );
  assert.equal(
    parse('youtube.add_playlist_item', {
      playlist_id: PL,
      video_id: VID,
      position: -1,
    }),
    null,
  );
  assert.equal(
    parse('youtube.add_playlist_item', { playlist_id: PL, video_id: 'short' }),
    null,
  );
  assert.equal(parse('youtube.update_video', { id: VID }), null);
  assert.equal(
    parse('youtube.update_video', { id: VID, tags: Array(31).fill('a') }),
    null,
  );
  assert.deepEqual(
    parse('youtube.update_video', { id: VID, tags: ['a'], category_id: '22' }),
    { id: VID, tags: ['a'], category_id: '22' },
  );
  assert.deepEqual(parse('youtube.rate_video', { id: VID, rating: 'like' }), {
    id: VID,
    rating: 'like',
  });
  assert.equal(parse('youtube.rate_video', { id: VID, rating: 'love' }), null);
  assert.equal(parse('youtube.rate_video', { id: VID }), null);
  assert.deepEqual(parse('youtube.list_comment_threads', { video_id: VID }), {
    video_id: VID,
    max_results: 20,
    order: 'time',
  });
  assert.equal(
    parse('youtube.list_comment_threads', { video_id: VID, max_results: 101 }),
    null,
  );
  assert.equal(
    parse('youtube.list_comment_threads', { video_id: VID, order: 'top' }),
    null,
  );
  assert.equal(
    parse('youtube.post_comment', { video_id: VID, text: 'x'.repeat(10001) }),
    null,
  );
  assert.equal(
    parse('youtube.reply_to_comment', { comment_id: 'a/b', text: 'x' }),
    null,
  );
  assert.equal(
    parse('youtube.moderate_comment', { id: COMMENT, status: 'spam' }),
    null,
  );
  assert.deepEqual(
    parse('youtube.moderate_comment', { id: COMMENT, status: 'rejected' }),
    { id: COMMENT, status: 'rejected' },
  );
  assert.equal(parse('youtube.delete_video', { id: VID, extra: 1 }), null);
});

test('create and add requests carry the right method, part and body', async () => {
  let r = await run(
    'youtube.create_playlist',
    { title: 'T', description: 'D', privacy: 'unlisted' },
    () => jsonResponse({ id: PL }),
  );
  assert.deepEqual(r.result, {
    status: 200,
    providerAttempts: 1,
    data: { id: PL },
  });
  assert.deepEqual(sent(r.fetcher), {
    method: 'POST',
    path: 'playlists',
    params: { part: 'snippet,status' },
    body: {
      snippet: { title: 'T', description: 'D' },
      status: { privacyStatus: 'unlisted' },
    },
  });
  r = await run(
    'youtube.add_playlist_item',
    { playlist_id: PL, video_id: VID, position: 2 },
    () => jsonResponse({ id: ITEM }),
  );
  assert.deepEqual(sent(r.fetcher), {
    method: 'POST',
    path: 'playlistItems',
    params: { part: 'snippet' },
    body: {
      snippet: {
        playlistId: PL,
        resourceId: { kind: 'youtube#video', videoId: VID },
        position: 2,
      },
    },
  });
  assert.equal(r.result.data.id, ITEM);
  r = await run('youtube.post_comment', { video_id: VID, text: 'hi' }, () =>
    jsonResponse({ id: COMMENT }),
  );
  assert.deepEqual(sent(r.fetcher), {
    method: 'POST',
    path: 'commentThreads',
    params: { part: 'snippet' },
    body: {
      snippet: {
        videoId: VID,
        topLevelComment: { snippet: { textOriginal: 'hi' } },
      },
    },
  });
  r = await run(
    'youtube.reply_to_comment',
    { comment_id: COMMENT, text: 'yo' },
    () => jsonResponse({ id: 'R1' }),
  );
  assert.deepEqual(sent(r.fetcher), {
    method: 'POST',
    path: 'comments',
    params: { part: 'snippet' },
    body: { snippet: { parentId: COMMENT, textOriginal: 'yo' } },
  });
  assertMatchesSchema(schemaOf('youtube.post_comment'), r.result.data);
});

test('deletes, rating and moderation send the right request and handle the empty 204 reply', async () => {
  for (const [tool, input, path, params] of [
    ['youtube.delete_playlist', { id: PL }, 'playlists', { id: PL }],
    [
      'youtube.delete_playlist_item',
      { id: ITEM },
      'playlistItems',
      { id: ITEM },
    ],
    ['youtube.delete_video', { id: VID }, 'videos', { id: VID }],
    ['youtube.delete_comment', { id: COMMENT }, 'comments', { id: COMMENT }],
  ]) {
    const { result, fetcher } = await run(tool, input, empty);
    assert.deepEqual(
      result,
      { status: 200, providerAttempts: 1, data: { deleted: true } },
      tool,
    );
    assert.deepEqual(
      sent(fetcher),
      { method: 'DELETE', path, params, body: undefined },
      tool,
    );
  }
  let r = await run(
    'youtube.rate_video',
    { id: VID, rating: 'dislike' },
    empty,
  );
  assert.deepEqual(r.result.data, { id: VID, rating: 'dislike' });
  assert.deepEqual(sent(r.fetcher), {
    method: 'POST',
    path: 'videos/rate',
    params: { id: VID, rating: 'dislike' },
    body: undefined,
  });
  r = await run(
    'youtube.moderate_comment',
    { id: COMMENT, status: 'heldForReview' },
    empty,
  );
  assert.deepEqual(r.result.data, { id: COMMENT, status: 'heldForReview' });
  assert.deepEqual(sent(r.fetcher), {
    method: 'POST',
    path: 'comments/setModerationStatus',
    params: { id: COMMENT, moderationStatus: 'heldForReview' },
    body: undefined,
  });
});

test('update_video fetches the video and sends the existing title and category back when only privacy changes', async () => {
  const existing = {
    id: VID,
    snippet: snippet({ categoryId: '22', tags: ['a'], defaultLanguage: 'ko' }),
    status: {
      privacyStatus: 'public',
      embeddable: true,
      license: 'youtube',
      containsSyntheticMedia: true,
      uploadStatus: 'processed',
      publishAt: '2027-01-01T00:00:00Z',
    },
  };
  const { result, fetcher } = await run(
    'youtube.update_video',
    { id: VID, privacy: 'unlisted' },
    () => jsonResponse({ items: [existing] }),
    () => jsonResponse({ id: VID }),
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 2,
    data: { id: VID },
  });
  assert.deepEqual(sent(fetcher, 0), {
    method: 'GET',
    path: 'videos',
    params: { part: 'snippet,status', id: VID },
    body: undefined,
  });
  assert.deepEqual(sent(fetcher, 1), {
    method: 'PUT',
    path: 'videos',
    params: { part: 'snippet,status' },
    body: {
      id: VID,
      snippet: {
        defaultLanguage: 'ko',
        title: 'T',
        description: 'D',
        categoryId: '22',
        tags: ['a'],
      },
      status: {
        embeddable: true,
        license: 'youtube',
        containsSyntheticMedia: true,
        publishAt: '2027-01-01T00:00:00Z',
        privacyStatus: 'unlisted',
      },
    },
  });
});

test('update_video with only a title leaves the status part out; a missing video is no_data after one request', async () => {
  const existing = {
    id: VID,
    snippet: snippet({
      categoryId: '22',
      defaultLanguage: 'ko',
      defaultAudioLanguage: 'ko-KR',
    }),
    status: { privacyStatus: 'public' },
  };
  const { fetcher } = await run(
    'youtube.update_video',
    { id: VID, title: 'New' },
    () => jsonResponse({ items: [existing] }),
    () => jsonResponse({ id: VID }),
  );
  assert.deepEqual(sent(fetcher, 1).params, { part: 'snippet' });
  assert.deepEqual(sent(fetcher, 1).body, {
    id: VID,
    snippet: {
      defaultLanguage: 'ko',
      defaultAudioLanguage: 'ko-KR',
      title: 'New',
      description: 'D',
      categoryId: '22',
    },
  });
  const gone = await run('youtube.update_video', { id: VID, title: 'x' }, () =>
    jsonResponse({ items: [] }),
  );
  assert.deepEqual(gone.result, {
    status: 404,
    error: 'no_data',
    providerAttempts: 1,
  });
  assert.equal(gone.fetcher.calls.length, 1);
});

test('update_playlist merges the snippet and reports an attempt for each request sent, even when the update fails', async () => {
  const existing = {
    id: PL,
    snippet: { title: 'Old', description: 'OldD', defaultLanguage: 'ko' },
  };
  const ok = await run(
    'youtube.update_playlist',
    { id: PL, description: 'Fresh' },
    () => jsonResponse({ items: [existing] }),
    () => jsonResponse({ id: PL }),
  );
  assert.deepEqual(sent(ok.fetcher, 1), {
    method: 'PUT',
    path: 'playlists',
    params: { part: 'snippet' },
    body: {
      id: PL,
      snippet: { defaultLanguage: 'ko', title: 'Old', description: 'Fresh' },
    },
  });
  assert.deepEqual(ok.result, {
    status: 200,
    providerAttempts: 2,
    data: { id: PL },
  });
  const bad = await run(
    'youtube.update_playlist',
    { id: PL, title: 'x', privacy: 'public' },
    () => jsonResponse({ items: [existing] }),
    () => new Response('SECRET', { status: 500 }),
  );
  assert.equal(sent(bad.fetcher, 1).params.part, 'snippet,status');
  assert.deepEqual(bad.result, {
    status: 502,
    error: 'provider_error',
    providerAttempts: 2,
  });
});

test('list_comment_threads maps threads', async () => {
  const thread = {
    id: 'T1',
    snippet: {
      totalReplyCount: 2,
      topLevelComment: {
        id: COMMENT,
        snippet: {
          authorDisplayName: 'Ann',
          textDisplay: 'nice',
          likeCount: 3,
          publishedAt: '2026-01-02T00:00:00Z',
        },
      },
    },
  };
  const { result, fetcher } = await run(
    'youtube.list_comment_threads',
    { video_id: VID, max_results: 5, order: 'relevance' },
    () => jsonResponse({ items: [thread] }),
  );
  assert.deepEqual(result.data, {
    threads: [
      {
        id: 'T1',
        comment_id: COMMENT,
        author: 'Ann',
        text: 'nice',
        like_count: 3,
        reply_count: 2,
        published_at: '2026-01-02T00:00:00Z',
      },
    ],
  });
  assert.deepEqual(sent(fetcher).params, {
    part: 'snippet',
    videoId: VID,
    maxResults: '5',
    order: 'relevance',
    textFormat: 'plainText',
  });
  assertMatchesSchema(schemaOf('youtube.list_comment_threads'), result.data);
});

test('write failures: a quota refusal is provider_rate_limited, other errors stay stable codes', async () => {
  const quota = { error: { errors: [{ reason: 'quotaExceeded' }] } };
  assert.deepEqual(
    (
      await run('youtube.post_comment', { video_id: VID, text: 'x' }, () =>
        jsonResponse(quota, 403),
      )
    ).result,
    { status: 429, error: 'provider_rate_limited', providerAttempts: 1 },
  );
  assert.equal(
    (
      await run('youtube.delete_video', { id: VID }, () =>
        jsonResponse(
          { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
          403,
        ),
      )
    ).result.error,
    'provider_rate_limited',
  );
  assert.equal(
    (
      await run('youtube.rate_video', { id: VID, rating: 'like' }, () =>
        jsonResponse({}, 429),
      )
    ).result.error,
    'provider_rate_limited',
  );
  assert.equal(
    (
      await run('youtube.post_comment', { video_id: VID, text: 'x' }, () =>
        jsonResponse({ error: { errors: [{ reason: 'forbidden' }] } }, 403),
      )
    ).result.error,
    'provider_error',
  );
  assert.equal(
    (
      await run('youtube.delete_video', { id: VID }, () =>
        jsonResponse({}, 404),
      )
    ).result.error,
    'no_data',
  );
  assert.equal(
    (
      await run('youtube.delete_video', { id: VID }, () =>
        jsonResponse({}, 401),
      )
    ).result.error,
    'connection_expired',
  );
  assert.equal(
    (await run('youtube.delete_video', { id: VID }, () => new Error('down')))
      .result.error,
    'provider_unavailable',
  );
  // Reads map a quota refusal the same way.
  assert.equal(
    (
      await run('youtube.search_videos', { query: 'x', max_results: 1 }, () =>
        jsonResponse(quota, 403),
      )
    ).result.error,
    'provider_rate_limited',
  );
});

test('only create_playlist advertises a privacy default; on the update tools leaving it out means unchanged', () => {
  const privacy = (id) =>
    tools.find((tool) => tool.id === id).inputSchema.properties.privacy;
  assert.equal(privacy('youtube.create_playlist').default, 'private');
  for (const id of ['youtube.update_playlist', 'youtube.update_video']) {
    assert.deepEqual(
      privacy(id),
      { type: 'string', enum: ['private', 'unlisted', 'public'] },
      id,
    );
  }
});
