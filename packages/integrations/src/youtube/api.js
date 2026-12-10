import { googleCall } from '../google.js';

// YouTube tools (#34, writes #65) on a workspace's connected Google account (reads: youtube.readonly; writes and comment reads: youtube.force-ssl). The access token comes from a
// resolved connection; nothing here stores or logs it. Provider bodies are never forwarded: failures become stable error codes.
const API = 'https://www.googleapis.com/youtube/v3';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{2,64}$/;
// Handles may use any script (한국어, …): anything but spaces and URL-significant characters, 3 to 30 characters.
const HANDLE = /^@?[^\s@/?#&]{3,30}$/u;
const REGION = /^[A-Za-z]{2}$/;
// Playlist-item and comment ids are longer and may contain dots.
const ITEM_ID = /^[A-Za-z0-9_.-]{2,128}$/;
const PRIVACY = ['private', 'unlisted', 'public'];
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const limit = (value, max) =>
  value === undefined
    ? 10
    : Number.isInteger(value) && value >= 1 && value <= max
      ? value
      : null;

// Exactly one of the named keys must be present: `mine` only as true, the others matching their pattern. Returns that one entry or null.
function oneOf(rest, patterns) {
  const given = Object.keys(patterns).filter((key) => rest[key] !== undefined);
  if (given.length !== 1) return null;
  const [key] = given;
  const value = rest[key];
  const ok =
    key === 'mine'
      ? value === true
      : typeof value === 'string' && patterns[key].test(value);
  return ok ? { [key]: value } : null;
}

const id = (pattern) => (value) =>
  typeof value === 'string' && pattern.test(value);
const str =
  (max, min = 1) =>
  (value) =>
    typeof value === 'string' && value.length >= min && value.length <= max;
const oneOfValues = (values) => (value) => values.includes(value);
// Keys of `shape` are the fields: each must pass its check (a `required` one must be present). Extra keys, or none of `atLeastOne`, fail.
function fields(shape, required, atLeastOne = false) {
  return (rest) => {
    if (
      Object.keys(rest).some((key) => !Object.hasOwn(shape, key)) ||
      required.some((key) => rest[key] === undefined)
    )
      return null;
    if (
      !Object.entries(shape).every(
        ([key, check]) => rest[key] === undefined || check(rest[key]),
      )
    )
      return null;
    return atLeastOne && Object.keys(rest).length === required.length
      ? null
      : { ...rest };
  };
}
const tags = (value) =>
  Array.isArray(value) &&
  value.length <= 30 &&
  value.every(
    (tag) => typeof tag === 'string' && tag.length >= 1 && tag.length <= 500,
  );
const privacy = oneOfValues(PRIVACY);

// Each tool's input: rest is the input without `connection`. Returns the provider input or null when invalid.
const PARSERS = {
  'youtube.search_videos': ({ query, max_results, ...extra }) => {
    const max = limit(max_results, 25);
    if (
      Object.keys(extra).length ||
      typeof query !== 'string' ||
      !query.trim() ||
      query.length > 200 ||
      max === null
    )
      return null;
    return { query: query.trim(), max_results: max };
  },
  'youtube.get_video': ({ ids, ...extra }) =>
    !Object.keys(extra).length &&
    Array.isArray(ids) &&
    ids.length >= 1 &&
    ids.length <= 50 &&
    ids.every((id) => typeof id === 'string' && VIDEO_ID.test(id))
      ? { ids }
      : null,
  'youtube.list_my_videos': ({ max_results, ...extra }) => {
    const max = limit(max_results, 50);
    return Object.keys(extra).length || max === null
      ? null
      : { max_results: max };
  },
  'youtube.get_channel': (rest) => {
    const { id, handle, mine, ...extra } = rest;
    return Object.keys(extra).length
      ? null
      : oneOf(
          { id, handle, mine },
          { id: CHANNEL_ID, handle: HANDLE, mine: null },
        );
  },
  'youtube.list_channel_videos': ({ channel_id, max_results, ...extra }) => {
    const max = limit(max_results, 50);
    return Object.keys(extra).length ||
      typeof channel_id !== 'string' ||
      !CHANNEL_ID.test(channel_id) ||
      max === null
      ? null
      : { channel_id, max_results: max };
  },
  'youtube.list_playlists': ({ channel_id, mine, max_results, ...extra }) => {
    const max = limit(max_results, 50);
    const owner = oneOf(
      { channel_id, mine },
      { channel_id: CHANNEL_ID, mine: null },
    );
    return Object.keys(extra).length || !owner || max === null
      ? null
      : { ...owner, max_results: max };
  },
  'youtube.list_playlist_items': ({ playlist_id, max_results, ...extra }) => {
    const max = limit(max_results, 50);
    return Object.keys(extra).length ||
      typeof playlist_id !== 'string' ||
      !PLAYLIST_ID.test(playlist_id) ||
      max === null
      ? null
      : { playlist_id, max_results: max };
  },
  'youtube.list_subscriptions': ({ max_results, ...extra }) => {
    const max = limit(max_results, 50);
    return Object.keys(extra).length || max === null
      ? null
      : { max_results: max };
  },
  'youtube.create_playlist': ({ privacy: p = 'private', ...rest }) =>
    fields({ title: str(150), description: str(5000, 0), privacy }, ['title'])({
      ...rest,
      privacy: p,
    }),
  'youtube.update_playlist': fields(
    {
      id: id(PLAYLIST_ID),
      title: str(150),
      description: str(5000, 0),
      privacy,
    },
    ['id'],
    true,
  ),
  'youtube.delete_playlist': fields({ id: id(PLAYLIST_ID) }, ['id']),
  'youtube.add_playlist_item': fields(
    {
      playlist_id: id(PLAYLIST_ID),
      video_id: id(VIDEO_ID),
      position: (value) => Number.isInteger(value) && value >= 0,
    },
    ['playlist_id', 'video_id'],
  ),
  'youtube.delete_playlist_item': fields({ id: id(ITEM_ID) }, ['id']),
  'youtube.update_video': fields(
    {
      id: id(VIDEO_ID),
      title: str(100),
      description: str(5000, 0),
      tags,
      category_id: id(/^\d{1,4}$/),
      privacy,
    },
    ['id'],
    true,
  ),
  'youtube.delete_video': fields({ id: id(VIDEO_ID) }, ['id']),
  'youtube.rate_video': fields(
    { id: id(VIDEO_ID), rating: oneOfValues(['like', 'dislike', 'none']) },
    ['id', 'rating'],
  ),
  'youtube.list_comment_threads': ({
    max_results = 20,
    order = 'time',
    ...rest
  }) =>
    fields(
      {
        video_id: id(VIDEO_ID),
        max_results: (value) =>
          Number.isInteger(value) && value >= 1 && value <= 100,
        order: oneOfValues(['time', 'relevance']),
      },
      ['video_id'],
    )({ ...rest, max_results, order }),
  'youtube.post_comment': fields({ video_id: id(VIDEO_ID), text: str(10000) }, [
    'video_id',
    'text',
  ]),
  'youtube.reply_to_comment': fields(
    { comment_id: id(ITEM_ID), text: str(10000) },
    ['comment_id', 'text'],
  ),
  'youtube.delete_comment': fields({ id: id(ITEM_ID) }, ['id']),
  'youtube.moderate_comment': fields(
    {
      id: id(ITEM_ID),
      status: oneOfValues(['heldForReview', 'published', 'rejected']),
    },
    ['id', 'status'],
  ),
  'youtube.list_categories': ({ region_code = 'KR', ...extra }) =>
    !Object.keys(extra).length &&
    typeof region_code === 'string' &&
    REGION.test(region_code)
      ? { region_code: region_code.toUpperCase() }
      : null,
};

// Validates a YouTube tool call's input. Returns { input, connection } (input without the `connection` name) or null when invalid.
export function parseYoutubeInput(toolId, input) {
  if (!isObject(input) || !Object.hasOwn(PARSERS, toolId)) return null;
  const { connection, ...rest } = input;
  if (
    connection !== undefined &&
    (typeof connection !== 'string' ||
      !connection.trim() ||
      connection.length > 100)
  )
    return null;
  const parsed = PARSERS[toolId](rest);
  return parsed
    ? {
        input: parsed,
        connection: connection === undefined ? undefined : connection.trim(),
      }
    : null;
}

const url = (path, params) => {
  const target = new URL(`${API}/${path}`);
  for (const [name, value] of Object.entries(params))
    target.searchParams.set(name, String(value));
  return target;
};
const items = (body) =>
  Array.isArray(body?.items) ? body.items.filter(isObject) : [];
const count = (value) =>
  value === undefined ||
  value === null ||
  value === '' ||
  !Number.isFinite(Number(value))
    ? null
    : Number(value);
const text = (value) => (typeof value === 'string' ? value : '');
const videoOf = (id, snippet = {}) => ({
  id,
  title: text(snippet.title),
  channel_id: text(snippet.channelId),
  channel_title: text(snippet.channelTitle),
  published_at: text(snippet.publishedAt),
  description: text(snippet.description),
});
const ok = (data) => ({ status: 200, providerAttempts: 1, data });
const noData = { status: 404, error: 'no_data', providerAttempts: 1 };

// A channel's uploads playlist, then its newest videos. `channel` is { mine: true } or { id }; missing is what a channel that is not found returns.
async function uploads(channel, max, token, fetcher, missing) {
  const found = await googleCall(
    url('channels', { part: 'contentDetails', ...channel }),
    token,
    fetcher,
  );
  if (found.failure) return found.failure;
  const playlist = items(found.body)[0]?.contentDetails?.relatedPlaylists
    ?.uploads;
  if (typeof playlist !== 'string' || !playlist) return missing;
  // A channel that never uploaded may have no uploads playlist yet: that is an empty list, not a missing channel.
  const listed = await playlistVideos(playlist, max, token, fetcher);
  return listed.error === 'no_data' ? ok({ videos: [] }) : listed;
}

async function playlistVideos(playlistId, max, token, fetcher) {
  const { body, failure } = await googleCall(
    url('playlistItems', { part: 'snippet', playlistId, maxResults: max }),
    token,
    fetcher,
    { notFound: true },
  );
  if (failure) return failure;
  return ok({
    videos: items(body).map((item) =>
      videoOf(text(item.snippet?.resourceId?.videoId), item.snippet),
    ),
  });
}

const RUNNERS = {
  async 'youtube.search_videos'(input, token, fetcher) {
    const { body, failure } = await googleCall(
      url('search', {
        part: 'snippet',
        type: 'video',
        q: input.query,
        maxResults: input.max_results,
      }),
      token,
      fetcher,
    );
    if (failure) return failure;
    return ok({
      videos: items(body).map((item) =>
        videoOf(text(item.id?.videoId), item.snippet),
      ),
    });
  },
  async 'youtube.get_video'(input, token, fetcher) {
    const { body, failure } = await googleCall(
      url('videos', {
        part: 'snippet,contentDetails,statistics',
        id: input.ids.join(','),
      }),
      token,
      fetcher,
    );
    if (failure) return failure;
    const found = items(body);
    if (!found.length) return noData;
    return ok({
      videos: found.map((item) => ({
        ...videoOf(text(item.id), item.snippet),
        duration: text(item.contentDetails?.duration),
        view_count: count(item.statistics?.viewCount),
        like_count: count(item.statistics?.likeCount),
        comment_count: count(item.statistics?.commentCount),
      })),
    });
  },
  'youtube.list_my_videos': (input, token, fetcher) =>
    uploads(
      { mine: true },
      input.max_results,
      token,
      fetcher,
      ok({ videos: [] }),
    ),
  'youtube.list_channel_videos': (input, token, fetcher) =>
    uploads(
      { id: input.channel_id },
      input.max_results,
      token,
      fetcher,
      noData,
    ),
  async 'youtube.get_channel'(input, token, fetcher) {
    const lookup = input.mine
      ? { mine: true }
      : input.id
        ? { id: input.id }
        : { forHandle: input.handle };
    const { body, failure } = await googleCall(
      url('channels', { part: 'snippet,statistics,contentDetails', ...lookup }),
      token,
      fetcher,
    );
    if (failure) return failure;
    const channel = items(body)[0];
    if (!channel) return noData;
    const { snippet = {}, statistics = {} } = channel;
    return ok({
      id: text(channel.id),
      title: text(snippet.title),
      description: text(snippet.description),
      handle: text(snippet.customUrl),
      published_at: text(snippet.publishedAt),
      subscriber_count: statistics.hiddenSubscriberCount
        ? null
        : count(statistics.subscriberCount),
      video_count: count(statistics.videoCount),
      view_count: count(statistics.viewCount),
      uploads_playlist_id: text(
        channel.contentDetails?.relatedPlaylists?.uploads,
      ),
    });
  },
  async 'youtube.list_playlists'(input, token, fetcher) {
    const owner = input.mine ? { mine: true } : { channelId: input.channel_id };
    const { body, failure } = await googleCall(
      url('playlists', {
        part: 'snippet,contentDetails',
        ...owner,
        maxResults: input.max_results,
      }),
      token,
      fetcher,
    );
    if (failure) return failure;
    return ok({
      playlists: items(body).map((item) => ({
        id: text(item.id),
        title: text(item.snippet?.title),
        description: text(item.snippet?.description),
        published_at: text(item.snippet?.publishedAt),
        item_count: count(item.contentDetails?.itemCount),
      })),
    });
  },
  'youtube.list_playlist_items': (input, token, fetcher) =>
    playlistVideos(input.playlist_id, input.max_results, token, fetcher),
  async 'youtube.list_subscriptions'(input, token, fetcher) {
    const { body, failure } = await googleCall(
      url('subscriptions', {
        part: 'snippet',
        mine: true,
        maxResults: input.max_results,
      }),
      token,
      fetcher,
    );
    if (failure) return failure;
    return ok({
      channels: items(body).map((item) => ({
        id: text(item.snippet?.resourceId?.channelId),
        title: text(item.snippet?.title),
        description: text(item.snippet?.description),
      })),
    });
  },
  async 'youtube.list_categories'(input, token, fetcher) {
    const { body, failure } = await googleCall(
      url('videoCategories', {
        part: 'snippet',
        regionCode: input.region_code,
      }),
      token,
      fetcher,
    );
    if (failure) return failure;
    return ok({
      categories: items(body).map((item) => ({
        id: text(item.id),
        title: text(item.snippet?.title),
      })),
    });
  },
};

// Writes cost 50 quota units each. Failures map a quota refusal to provider_rate_limited; a missing target is no_data.
const write = (path, params, token, fetcher, json, method = 'POST') =>
  googleCall(url(path, params), token, fetcher, {
    method,
    json,
    notFound: true,
    limitError: 'provider_rate_limited',
  });
const done = (data, providerAttempts = 1) => ({
  status: 200,
  providerAttempts,
  data,
});
const drop = (path) => async (input, token, fetcher) =>
  (await write(path, { id: input.id }, token, fetcher, undefined, 'DELETE'))
    .failure ?? done({ deleted: true });
const created = async (path, params, json, token, fetcher) => {
  const { body, failure } = await write(path, params, token, fetcher, json);
  return failure ?? done({ id: text(body.id) });
};

// Read-modify-write: the update endpoints replace whole parts, so the current resource is fetched and merged first. Two requests are sent.
async function update(resource, input, token, fetcher, merge, withStatus) {
  const parts = withStatus ? 'snippet,status' : 'snippet';
  const current = await googleCall(
    url(resource, { part: 'snippet,status', id: input.id }),
    token,
    fetcher,
    { notFound: true, limitError: 'provider_rate_limited' },
  );
  if (current.failure) return current.failure;
  const existing = items(current.body)[0];
  if (!existing) return noData;
  const { body, failure } = await write(
    resource,
    { part: parts },
    token,
    fetcher,
    merge(existing),
    'PUT',
  );
  return failure
    ? { ...failure, providerAttempts: 2 }
    : done({ id: text(body.id) || input.id }, 2);
}
const pick = (value, ...keys) =>
  Object.fromEntries(
    keys
      .filter((key) => value?.[key] !== undefined)
      .map((key) => [key, value[key]]),
  );

RUNNERS['youtube.create_playlist'] = (input, token, fetcher) =>
  created(
    'playlists',
    { part: 'snippet,status' },
    {
      snippet: {
        title: input.title,
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
      },
      status: { privacyStatus: input.privacy },
    },
    token,
    fetcher,
  );
RUNNERS['youtube.update_playlist'] = (input, token, fetcher) =>
  update(
    'playlists',
    input,
    token,
    fetcher,
    (existing) => ({
      id: input.id,
      snippet: {
        ...pick(existing.snippet, 'defaultLanguage'),
        title: input.title ?? text(existing.snippet?.title),
        description: input.description ?? text(existing.snippet?.description),
      },
      ...(input.privacy ? { status: { privacyStatus: input.privacy } } : {}),
    }),
    Boolean(input.privacy),
  );
RUNNERS['youtube.delete_playlist'] = drop('playlists');
RUNNERS['youtube.add_playlist_item'] = (input, token, fetcher) =>
  created(
    'playlistItems',
    { part: 'snippet' },
    {
      snippet: {
        playlistId: input.playlist_id,
        resourceId: { kind: 'youtube#video', videoId: input.video_id },
        ...(input.position === undefined ? {} : { position: input.position }),
      },
    },
    token,
    fetcher,
  );
RUNNERS['youtube.delete_playlist_item'] = drop('playlistItems');
RUNNERS['youtube.update_video'] = (input, token, fetcher) =>
  update(
    'videos',
    input,
    token,
    fetcher,
    (existing) => {
      const old = existing.snippet ?? {};
      const snippet = {
        ...pick(old, 'defaultLanguage', 'defaultAudioLanguage'),
        title: input.title ?? text(old.title),
        description: input.description ?? text(old.description),
        categoryId: input.category_id ?? text(old.categoryId),
        ...((input.tags ?? old.tags) ? { tags: input.tags ?? old.tags } : {}),
      };
      // Writable status fields only (a part is replaced whole), so the rest of the status is kept as it was.
      const status = {
        ...pick(
          existing.status,
          'embeddable',
          'license',
          'publicStatsViewable',
          'selfDeclaredMadeForKids',
          'containsSyntheticMedia',
          'publishAt',
        ),
        privacyStatus: input.privacy,
      };
      return { id: input.id, snippet, ...(input.privacy ? { status } : {}) };
    },
    Boolean(input.privacy),
  );
RUNNERS['youtube.delete_video'] = drop('videos');
RUNNERS['youtube.rate_video'] = async (input, token, fetcher) =>
  (
    await write(
      'videos/rate',
      { id: input.id, rating: input.rating },
      token,
      fetcher,
    )
  ).failure ?? done({ id: input.id, rating: input.rating });
RUNNERS['youtube.list_comment_threads'] = async (input, token, fetcher) => {
  const { body, failure } = await googleCall(
    url('commentThreads', {
      part: 'snippet',
      videoId: input.video_id,
      maxResults: input.max_results,
      order: input.order,
      textFormat: 'plainText',
    }),
    token,
    fetcher,
    { notFound: true },
  );
  if (failure) return failure;
  return ok({
    threads: items(body).map((item) => {
      const top = item.snippet?.topLevelComment;
      const s = top?.snippet ?? {};
      return {
        id: text(item.id),
        comment_id: text(top?.id),
        author: text(s.authorDisplayName),
        text: text(s.textDisplay),
        like_count: count(s.likeCount),
        reply_count: count(item.snippet?.totalReplyCount),
        published_at: text(s.publishedAt),
      };
    }),
  });
};
RUNNERS['youtube.post_comment'] = (input, token, fetcher) =>
  created(
    'commentThreads',
    { part: 'snippet' },
    {
      snippet: {
        videoId: input.video_id,
        topLevelComment: { snippet: { textOriginal: input.text } },
      },
    },
    token,
    fetcher,
  );
RUNNERS['youtube.reply_to_comment'] = (input, token, fetcher) =>
  created(
    'comments',
    { part: 'snippet' },
    { snippet: { parentId: input.comment_id, textOriginal: input.text } },
    token,
    fetcher,
  );
RUNNERS['youtube.delete_comment'] = drop('comments');
RUNNERS['youtube.moderate_comment'] = async (input, token, fetcher) =>
  (
    await write(
      'comments/setModerationStatus',
      { id: input.id, moderationStatus: input.status },
      token,
      fetcher,
    )
  ).failure ?? done({ id: input.id, status: input.status });

// `input` is already validated by parseYoutubeInput. Result: { status, data | error, providerAttempts }.
export function runYoutube(toolId, input, accessToken, fetcher = fetch) {
  return RUNNERS[toolId](input, accessToken, fetcher);
}
