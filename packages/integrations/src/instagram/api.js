// Instagram tools (#35): reads, publishing and comment moderation on a connected Instagram Business or Creator account (Instagram API with Instagram Login).
// The access token comes from a resolved connection; nothing here stores or logs it. Meta bodies are never forwarded: failures become stable codes.
const API = 'https://graph.instagram.com/v27.0';
const ID = /^[0-9]{1,30}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_SECONDS = 86400;
const MEDIA_FIELDS = [
  'id',
  'media_type',
  'caption',
  'permalink',
  'media_url',
  'thumbnail_url',
  'timestamp',
  'like_count',
  'comments_count',
];
const COMMENT_FIELDS = ['id', 'text', 'username', 'timestamp', 'like_count'];
const PROFILE_FIELDS = [
  'user_id',
  'username',
  'name',
  'account_type',
  'biography',
  'website',
  'profile_picture_url',
  'followers_count',
  'follows_count',
  'media_count',
];
export const MEDIA_METRICS = [
  'reach',
  'likes',
  'comments',
  'saved',
  'shares',
  'total_interactions',
  'views',
];
export const ACCOUNT_METRICS = [
  'reach',
  'views',
  'accounts_engaged',
  'total_interactions',
  'likes',
  'comments',
  'saves',
  'shares',
  'follows_and_unfollows',
  'profile_links_taps',
];
// Meta's rate-limit codes: app, user, page, custom, and Instagram business use case.
const RATE_CODES = new Set([4, 17, 32, 613, 80002]);
const ACCOUNT_INSIGHTS_MAX_DAYS = 30;
const POLLS = 5;
const POLL_MS = 2000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const limit = (value, fallback) =>
  value === undefined
    ? fallback
    : Number.isInteger(value) && value >= 1 && value <= 50
      ? value
      : null;
const id = (value) =>
  typeof value === 'string' && ID.test(value) ? value : null;
// A real calendar date as UTC midnight in Unix seconds, or null.
function dayOf(value) {
  const match = typeof value === 'string' ? DATE.exec(value) : null;
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const time = Date.UTC(year, month - 1, day);
  const back = new Date(time);
  return back.getUTCFullYear() === year &&
    back.getUTCMonth() === month - 1 &&
    back.getUTCDate() === day
    ? time / 1000
    : null;
}
// since/until dates (either may be absent unless required): null when invalid or since is after until.
function range({ since, until }, required) {
  if (required && (since === undefined || until === undefined)) return null;
  const from = since === undefined ? undefined : dayOf(since);
  const to = until === undefined ? undefined : dayOf(until);
  if (
    from === null ||
    to === null ||
    (from !== undefined && to !== undefined && from > to)
  )
    return null;
  return { from, to };
}
const metricsOf = (metrics, allowed) =>
  Array.isArray(metrics) &&
  metrics.length >= 1 &&
  metrics.length <= 10 &&
  metrics.every((metric) => allowed.includes(metric))
    ? metrics
    : null;
// An https: media URL, as Meta fetches it itself.
const mediaUrl = (value) => {
  try {
    return (
      typeof value === 'string' &&
      value.length <= 2000 &&
      new URL(value).protocol === 'https:'
    );
  } catch {
    return false;
  }
};
// One carousel item or post source: exactly one of image_url / video_url.
const source = (item) =>
  isObject(item) &&
  Object.keys(item).length === 1 &&
  (mediaUrl(item.image_url) || mediaUrl(item.video_url))
    ? item
    : null;
const text = (value, max) =>
  typeof value === 'string' && value.length >= 1 && value.length <= max
    ? value
    : null;
const extra = (rest) => Object.keys(rest).length > 0;

// Each tool's input without `connection`. Returns the provider input or null when invalid.
const PARSERS = {
  'instagram.get_profile': (rest) => (extra(rest) ? null : {}),
  'instagram.list_media': ({ max_results, since, until, ...rest }) => {
    const max = limit(max_results, 10);
    if (extra(rest) || max === null || !range({ since, until }, false))
      return null;
    return {
      max_results: max,
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
    };
  },
  'instagram.get_media': ({ id: value, ...rest }) =>
    extra(rest) || !id(value) ? null : { id: value },
  'instagram.list_media_children': ({ id: value, ...rest }) =>
    extra(rest) || !id(value) ? null : { id: value },
  'instagram.list_comments': ({ media_id, max_results, ...rest }) => {
    const max = limit(max_results, 20);
    return extra(rest) || !id(media_id) || max === null
      ? null
      : { media_id, max_results: max };
  },
  'instagram.list_comment_replies': ({ comment_id, max_results, ...rest }) => {
    const max = limit(max_results, 20);
    return extra(rest) || !id(comment_id) || max === null
      ? null
      : { comment_id, max_results: max };
  },
  'instagram.get_media_insights': ({ id: value, metrics, ...rest }) =>
    extra(rest) || !id(value) || !metricsOf(metrics, MEDIA_METRICS)
      ? null
      : { id: value, metrics },
  'instagram.get_account_insights': ({ metrics, since, until, ...rest }) => {
    const span = range({ since, until }, true);
    // At most 30 calendar days, both ends included.
    if (
      extra(rest) ||
      !metricsOf(metrics, ACCOUNT_METRICS) ||
      !span ||
      span.to - span.from > (ACCOUNT_INSIGHTS_MAX_DAYS - 1) * DAY_SECONDS
    )
      return null;
    return { metrics, since, until };
  },
  'instagram.get_publishing_limit': (rest) => (extra(rest) ? null : {}),
  'instagram.create_post': ({
    image_url,
    video_url,
    items,
    container_id,
    caption,
    ...rest
  }) => {
    const given = [image_url, video_url, items, container_id].filter(
      (value) => value !== undefined,
    ).length;
    if (
      extra(rest) ||
      given !== 1 ||
      (caption !== undefined &&
        (typeof caption !== 'string' || caption.length > 2200))
    )
      return null;
    const captioned = caption === undefined ? {} : { caption };
    if (container_id !== undefined)
      return id(container_id) && caption === undefined
        ? { container_id }
        : null;
    if (items !== undefined)
      return Array.isArray(items) &&
        items.length >= 2 &&
        items.length <= 10 &&
        items.every(source)
        ? { items: items.map((item) => ({ ...item })), ...captioned }
        : null;
    return source(image_url === undefined ? { video_url } : { image_url })
      ? {
          ...(image_url === undefined ? { video_url } : { image_url }),
          ...captioned,
        }
      : null;
  },
  'instagram.reply_to_comment': ({ comment_id, message, ...rest }) =>
    extra(rest) || !id(comment_id) || !text(message, 2200)
      ? null
      : { comment_id, message },
  'instagram.hide_comment': ({ comment_id, hide, ...rest }) =>
    extra(rest) || !id(comment_id) || typeof hide !== 'boolean'
      ? null
      : { comment_id, hide },
  'instagram.delete_comment': ({ comment_id, ...rest }) =>
    extra(rest) || !id(comment_id) ? null : { comment_id },
};

// Validates an Instagram tool call's input. Returns { input, connection } (input without the `connection` name) or null when invalid.
export function parseInstagramInput(toolId, input) {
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

// One Graph API request. Returns { body } or { failure }, a finished tool result.
async function call(path, params, token, fetcher, method = 'GET') {
  const url = new URL(`${API}/${path}`);
  // POST parameters travel in a form body, so a long caption does not make a long URL.
  const form =
    method === 'POST'
      ? new URLSearchParams(
          Object.entries(params).map(([name, value]) => [name, String(value)]),
        )
      : null;
  if (!form)
    for (const [name, value] of Object.entries(params))
      url.searchParams.set(name, String(value));
  let response;
  try {
    response = await fetcher(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(form
          ? { 'content-type': 'application/x-www-form-urlencoded' }
          : {}),
      },
      ...(form ? { body: form.toString() } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return {
      failure: {
        status: 502,
        error: 'provider_unavailable',
        providerAttempts: 1,
      },
    };
  }
  let body = null;
  let text = '';
  try {
    text = await response.text();
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const fail = (status, error) => ({
    failure: { status, error, providerAttempts: 1 },
  });
  const code = body?.error?.code;
  if (response.status === 401 || code === 190)
    return fail(409, 'connection_expired');
  // Meta's content publishing limit (code 9, subcode 2207042), and the rate limits of a write.
  if (
    (code === 9 && body.error.error_subcode === 2207042) ||
    response.status === 429 ||
    RATE_CODES.has(code)
  )
    return fail(429, 'provider_rate_limited');
  if (code === 100 && body.error.error_subcode === 33)
    return fail(404, 'no_data');
  if (!response.ok || !isObject(body)) return fail(502, 'provider_error');
  return { body, text };
}

const str = (value) => (typeof value === 'string' && value ? value : null);
const num = (value) => (Number.isInteger(value) ? value : null);
const rows = (body) =>
  Array.isArray(body?.data) ? body.data.filter(isObject) : [];
const mediaOf = (item) => ({
  id: str(item.id) ?? '',
  media_type: str(item.media_type),
  caption: str(item.caption),
  permalink: str(item.permalink),
  media_url: str(item.media_url),
  thumbnail_url: str(item.thumbnail_url),
  timestamp: str(item.timestamp),
  like_count: num(item.like_count),
  comments_count: num(item.comments_count),
});
const commentOf = (item) => ({
  id: str(item.id) ?? '',
  text: str(item.text),
  username: str(item.username),
  timestamp: str(item.timestamp),
  like_count: num(item.like_count),
});
const ok = (data) => ({ status: 200, providerAttempts: 1, data });
// Meta's until is a timestamp: the day after `until` at midnight, so that whole day is included.
const window = (input) => ({
  ...(input.since === undefined ? {} : { since: dayOf(input.since) }),
  ...(input.until === undefined
    ? {}
    : { until: dayOf(input.until) + DAY_SECONDS }),
});

// Publishes a media container once Instagram has processed it: polls up to POLLS times, POLL_MS apart.
async function publish(container, token, fetcher, sleep) {
  for (let poll = 0; poll < POLLS; poll += 1) {
    if (poll > 0) await sleep(POLL_MS);
    const { body, failure } = await call(
      container,
      { fields: 'status_code' },
      token,
      fetcher,
    );
    if (failure) return failure;
    if (body.status_code === 'ERROR' || body.status_code === 'EXPIRED')
      return { status: 422, error: 'media_failed', providerAttempts: 1 };
    // Already published (an earlier media_publish landed but its answer was lost): final, never publish twice.
    if (body.status_code === 'PUBLISHED')
      return ok({ status: 'published', container_id: container });
    if (body.status_code !== 'FINISHED') continue;
    const published = await call(
      'me/media_publish',
      { creation_id: container },
      token,
      fetcher,
      'POST',
    );
    return (
      published.failure ??
      (str(published.body.id)
        ? ok({ status: 'published', media_id: published.body.id })
        : { status: 502, error: 'provider_error', providerAttempts: 1 })
    );
  }
  return ok({ status: 'in_progress', container_id: container });
}
// Creates a media container: { id } or { failure }.
async function container(params, token, fetcher) {
  const { body, failure } = await call(
    'me/media',
    params,
    token,
    fetcher,
    'POST',
  );
  if (failure) return { failure };
  return str(body.id)
    ? { id: body.id }
    : {
        failure: { status: 502, error: 'provider_error', providerAttempts: 1 },
      };
}
const kind = (item) =>
  item.image_url === undefined
    ? { video_url: item.video_url, media_type: 'VIDEO' }
    : { image_url: item.image_url };

async function list(path, params, mapper, key, token, fetcher) {
  const { body, failure } = await call(path, params, token, fetcher);
  return failure ?? ok({ [key]: rows(body).map(mapper) });
}

const RUNNERS = {
  async 'instagram.get_profile'(input, token, fetcher) {
    const { body, text, failure } = await call(
      'me',
      { fields: PROFILE_FIELDS.join(',') },
      token,
      fetcher,
    );
    if (failure) return failure;
    // Instagram ids exceed 2^53: the digits come from the text, never through a JS number (as in oauth/flow.js).
    return ok({
      id: /"user_id"\s*:\s*"?(\d{1,30})"?/.exec(text)?.[1] ?? '',
      username: str(body.username),
      name: str(body.name),
      account_type: str(body.account_type),
      biography: str(body.biography),
      website: str(body.website),
      profile_picture_url: str(body.profile_picture_url),
      followers_count: num(body.followers_count),
      follows_count: num(body.follows_count),
      media_count: num(body.media_count),
    });
  },
  'instagram.list_media': (input, token, fetcher) =>
    list(
      'me/media',
      {
        fields: MEDIA_FIELDS.join(','),
        limit: input.max_results,
        ...window(input),
      },
      mediaOf,
      'media',
      token,
      fetcher,
    ),
  async 'instagram.get_media'(input, token, fetcher) {
    const { body, failure } = await call(
      input.id,
      { fields: MEDIA_FIELDS.join(',') },
      token,
      fetcher,
    );
    return failure ?? ok(mediaOf(body));
  },
  'instagram.list_media_children': (input, token, fetcher) =>
    list(
      `${input.id}/children`,
      { fields: MEDIA_FIELDS.join(',') },
      mediaOf,
      'media',
      token,
      fetcher,
    ),
  'instagram.list_comments': (input, token, fetcher) =>
    list(
      `${input.media_id}/comments`,
      { fields: COMMENT_FIELDS.join(','), limit: input.max_results },
      commentOf,
      'comments',
      token,
      fetcher,
    ),
  'instagram.list_comment_replies': (input, token, fetcher) =>
    list(
      `${input.comment_id}/replies`,
      { fields: COMMENT_FIELDS.join(','), limit: input.max_results },
      commentOf,
      'comments',
      token,
      fetcher,
    ),
  'instagram.get_media_insights': (input, token, fetcher) =>
    list(
      `${input.id}/insights`,
      { metric: input.metrics.join(',') },
      (item) => ({
        name: str(item.name) ?? '',
        value: num(item.values?.[0]?.value) ?? num(item.total_value?.value),
      }),
      'metrics',
      token,
      fetcher,
    ),
  'instagram.get_account_insights': (input, token, fetcher) =>
    list(
      'me/insights',
      {
        metric: input.metrics.join(','),
        period: 'day',
        metric_type: 'total_value',
        ...window(input),
      },
      (item) => ({
        name: str(item.name) ?? '',
        total: num(item.total_value?.value),
      }),
      'metrics',
      token,
      fetcher,
    ),
  'instagram.get_publishing_limit': async (input, token, fetcher) => {
    const { body, failure } = await call(
      'me/content_publishing_limit',
      { fields: 'quota_usage,config' },
      token,
      fetcher,
    );
    const row = rows(body)[0];
    return (
      failure ??
      ok({
        quota_usage: num(row?.quota_usage),
        quota_total: num(row?.config?.quota_total),
      })
    );
  },
  async 'instagram.create_post'(input, token, fetcher, sleep) {
    if (input.container_id)
      return publish(input.container_id, token, fetcher, sleep);
    const caption =
      input.caption === undefined ? {} : { caption: input.caption };
    let made;
    if (input.items) {
      const children = [];
      for (const item of input.items) {
        made = await container(
          { ...kind(item), is_carousel_item: true },
          token,
          fetcher,
        );
        if (made.failure) return made.failure;
        children.push(made.id);
      }
      made = await container(
        { media_type: 'CAROUSEL', children: children.join(','), ...caption },
        token,
        fetcher,
      );
    } else {
      made = await container(
        {
          ...(input.video_url
            ? { video_url: input.video_url, media_type: 'REELS' }
            : { image_url: input.image_url }),
          ...caption,
        },
        token,
        fetcher,
      );
    }
    return made.failure ?? publish(made.id, token, fetcher, sleep);
  },
  async 'instagram.reply_to_comment'(input, token, fetcher) {
    const { body, failure } = await call(
      `${input.comment_id}/replies`,
      { message: input.message },
      token,
      fetcher,
      'POST',
    );
    return (
      failure ??
      (str(body.id)
        ? ok({ id: body.id })
        : { status: 502, error: 'provider_error', providerAttempts: 1 })
    );
  },
  async 'instagram.hide_comment'(input, token, fetcher) {
    const { failure } = await call(
      input.comment_id,
      { hide: input.hide },
      token,
      fetcher,
      'POST',
    );
    return failure ?? ok({ hidden: input.hide });
  },
  async 'instagram.delete_comment'(input, token, fetcher) {
    const { failure } = await call(
      input.comment_id,
      {},
      token,
      fetcher,
      'DELETE',
    );
    return failure ?? ok({ deleted: true });
  },
};

// `input` is already validated by parseInstagramInput. Result: { status, data | error, providerAttempts }.
// `sleep` is injectable so tests need not wait between status polls.
export function runInstagram(
  toolId,
  input,
  accessToken,
  fetcher = fetch,
  sleep = defaultSleep,
) {
  return RUNNERS[toolId](input, accessToken, fetcher, sleep);
}
