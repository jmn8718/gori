// Kakao account tools on a connected Kakao Login account: profile, friends and KakaoTalk calendar reads; message and calendar writes.
// The access token comes from a resolved connection; nothing here stores or logs it. Kakao bodies are never forwarded: failures become stable codes.
const API = 'https://kapi.kakao.com';
const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_SPAN_MS = 31 * 86400000;

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const extra = (rest) => Object.keys(rest).length > 0;
const stamp = (value) =>
  typeof value === 'string' && RFC3339.test(value) ? Date.parse(value) : NaN;

const text = (value, max) =>
  typeof value === 'string' && value.length >= 1 && value.length <= max;
const optional = (value, max) => value === undefined || text(value, max);
const httpsUrl = (value) =>
  value === undefined ||
  (text(value, 500) && value.startsWith('https://') && URL.canParse(value));
const RECUR = ['ALL', 'THIS', 'THIS_AND_FOLLOWING'];
const keep = (source, names) =>
  Object.fromEntries(
    names
      .filter((name) => source[name] !== undefined)
      .map((name) => [name, source[name]]),
  );
const message = ({ text: body, link_url, button_title, ...rest }) =>
  extra(rest) ||
  !text(body, 200) ||
  !httpsUrl(link_url) ||
  !optional(button_title, 14)
    ? null
    : keep({ text: body, link_url, button_title }, [
        'text',
        'link_url',
        'button_title',
      ]);
// Both ends or neither, RFC 3339, end after start.
const span = ({ start_at, end_at }) =>
  (start_at === undefined && end_at === undefined) ||
  stamp(end_at) > stamp(start_at);

const PARSERS = {
  'kakao.get_profile': (rest) => (extra(rest) ? null : {}),
  'kakao.list_calendars': (rest) => (extra(rest) ? null : {}),
  'kakao.list_calendar_events': ({
    calendar_id,
    from,
    to,
    max_results,
    ...rest
  }) => {
    const start = stamp(from);
    const end = stamp(to);
    const max = max_results === undefined ? 50 : max_results;
    if (
      extra(rest) ||
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      end <= start ||
      end - start > MAX_SPAN_MS
    )
      return null;
    if (!Number.isInteger(max) || max < 1 || max > 100) return null;
    if (
      calendar_id !== undefined &&
      (typeof calendar_id !== 'string' ||
        !calendar_id ||
        calendar_id.length > 100)
    )
      return null;
    return {
      ...(calendar_id === undefined ? {} : { calendar_id }),
      from,
      to,
      max_results: max,
    };
  },
  'kakao.send_to_me': message,
  'kakao.send_to_friends': ({ receiver_uuids, ...rest }) => {
    const body = message(rest);
    if (
      !body ||
      !Array.isArray(receiver_uuids) ||
      receiver_uuids.length < 1 ||
      receiver_uuids.length > 5 ||
      !receiver_uuids.every((uuid) => text(uuid, 200))
    )
      return null;
    return { receiver_uuids, ...body };
  },
  'kakao.list_friends': ({ max_results = 100, offset = 0, ...rest }) =>
    extra(rest) ||
    !Number.isInteger(max_results) ||
    max_results < 1 ||
    max_results > 100 ||
    !Number.isInteger(offset) ||
    offset < 0
      ? null
      : { max_results, offset },
  'kakao.create_calendar_event': ({
    calendar_id = 'primary',
    title,
    start_at,
    end_at,
    all_day = false,
    description,
    location,
    ...rest
  }) => {
    if (
      extra(rest) ||
      !text(calendar_id, 100) ||
      !text(title, 50) ||
      !(stamp(end_at) > stamp(start_at)) ||
      typeof all_day !== 'boolean' ||
      !optional(description, 5000) ||
      !optional(location, 100)
    )
      return null;
    return {
      calendar_id,
      title,
      start_at,
      end_at,
      all_day,
      ...keep({ description, location }, ['description', 'location']),
    };
  },
  'kakao.update_calendar_event': ({ event_id, recur_update_type, ...rest }) => {
    const { title, start_at, end_at, description, location, ...unknown } = rest;
    // Kakao's time object needs both ends, so a time change sends both.
    if (extra(unknown) || !text(event_id, 100) || !span(rest)) return null;
    if (
      !optional(title, 50) ||
      !optional(description, 5000) ||
      !optional(location, 100) ||
      (recur_update_type !== undefined && !RECUR.includes(recur_update_type))
    )
      return null;
    const change = keep(rest, [
      'title',
      'start_at',
      'end_at',
      'description',
      'location',
    ]);
    return extra(change)
      ? {
          event_id,
          ...change,
          ...keep({ recur_update_type }, ['recur_update_type']),
        }
      : null;
  },
  'kakao.delete_calendar_event': ({ event_id, recur_update_type, ...rest }) =>
    extra(rest) ||
    !text(event_id, 100) ||
    (recur_update_type !== undefined && !RECUR.includes(recur_update_type))
      ? null
      : { event_id, ...keep({ recur_update_type }, ['recur_update_type']) },
};

// Validates a Kakao tool call's input. Returns { input, connection } (input without the `connection` name) or null when invalid.
export function parseKakaoInput(toolId, input) {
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

// One Kakao API request: GET (or DELETE) with query `params`, or a POST when `form` fields are given. Returns { body, text } or { failure }, a finished tool result.
async function call(
  path,
  params,
  token,
  fetcher,
  { method = 'GET', form } = {},
) {
  const url = new URL(`${API}${path}`);
  for (const [name, value] of Object.entries(params))
    url.searchParams.set(name, String(value));
  const headers = {
    Authorization: `Bearer ${token}`,
    accept: 'application/json',
  };
  if (form)
    headers['content-type'] = 'application/x-www-form-urlencoded;charset=utf-8';
  let response;
  try {
    response = await fetcher(url, {
      method: form ? 'POST' : method,
      headers,
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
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
  const code = body?.code;
  if (code === -532 || code === -10 || response.status === 429)
    return fail(429, 'provider_rate_limited');
  if (response.status === 401 || code === -401)
    return fail(409, 'connection_expired');
  if (response.status === 403 || code === -402)
    return fail(409, 'connection_scope_missing');
  if (code === -501) return fail(404, 'no_data');
  if (!response.ok || !isObject(body)) return fail(502, 'provider_error');
  return { body, text };
}

const str = (value) => (typeof value === 'string' && value ? value : null);
const rows = (value) => (Array.isArray(value) ? value.filter(isObject) : []);
const calendarOf = (item) => ({
  id: str(item.id) ?? '',
  name: str(item.name),
  color: str(item.color),
});
const ok = (data) => ({ status: 200, providerAttempts: 1, data });
// Calendar ids can be numbers or strings in practice; keep them as text.
const idOf = (value) =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : null;

const RUNNERS = {
  async 'kakao.get_profile'(input, token, fetcher) {
    const { body, text, failure } = await call(
      '/v2/user/me',
      {},
      token,
      fetcher,
    );
    if (failure) return failure;
    const scopes = await call('/v2/user/scopes', {}, token, fetcher);
    const profile = body.kakao_account?.profile;
    // Kakao ids are Longs that can exceed 2^53: the digits come from the text, never through a JS number (as in oauth/flow.js).
    return ok({
      id: /"id"\s*:\s*"?(\d{1,30})"?/.exec(text)?.[1] ?? '',
      nickname: str(profile?.nickname),
      profile_image_url: str(profile?.profile_image_url),
      scopes: scopes.failure
        ? []
        : rows(scopes.body.scopes)
            .filter((scope) => scope.agreed === true)
            .map((scope) => str(scope.id))
            .filter(Boolean),
    });
  },
  async 'kakao.list_calendars'(input, token, fetcher) {
    const { body, failure } = await call(
      '/v2/api/calendar/calendars',
      { filter: 'ALL' },
      token,
      fetcher,
    );
    return (
      failure ??
      ok({
        calendars: rows(body.calendars).map(calendarOf),
        subscribed: rows(body.subscribe_calendars).map(calendarOf),
      })
    );
  },
  async 'kakao.list_calendar_events'(input, token, fetcher) {
    // The list response carries no description or location (those need the detail endpoint), so they are null.
    const { body, failure } = await call(
      '/v2/api/calendar/events',
      {
        from: utc(input.from),
        to: utc(input.to),
        limit: input.max_results,
        ...(input.calendar_id === undefined
          ? {}
          : { calendar_id: input.calendar_id }),
      },
      token,
      fetcher,
    );
    return (
      failure ??
      ok({
        events: rows(body.events).map((item) => ({
          id: str(item.id) ?? '',
          calendar_id: idOf(item.calendar_id),
          title: str(item.title),
          start: str(item.time?.start_at),
          end: str(item.time?.end_at),
          all_day:
            typeof item.time?.all_day === 'boolean' ? item.time.all_day : null,
          location: str(item.location?.name ?? item.location),
          description: str(item.description),
        })),
      })
    );
  },
  async 'kakao.send_to_me'(input, token, fetcher) {
    const { failure } = await call(
      '/v2/api/talk/memo/default/send',
      {},
      token,
      fetcher,
      { form: { template_object: template(input) } },
    );
    return failure ?? ok({ sent: true });
  },
  async 'kakao.list_friends'(input, token, fetcher) {
    const { body, failure } = await call(
      '/v1/api/talk/friends',
      { limit: input.max_results, offset: input.offset },
      token,
      fetcher,
    );
    return (
      failure ??
      ok({
        total_count: Number.isInteger(body.total_count) ? body.total_count : 0,
        friends: rows(body.elements).map((item) => ({
          uuid: str(item.uuid) ?? '',
          nickname: str(item.profile_nickname),
          profile_image_url: str(item.profile_thumbnail_image),
        })),
      })
    );
  },
  async 'kakao.send_to_friends'(input, token, fetcher) {
    const { body, failure } = await call(
      '/v1/api/talk/friends/message/default/send',
      {},
      token,
      fetcher,
      {
        form: {
          receiver_uuids: JSON.stringify(input.receiver_uuids),
          template_object: template(input),
        },
      },
    );
    return (
      failure ??
      ok({
        successful_receiver_uuids: Array.isArray(body.successful_receiver_uuids)
          ? body.successful_receiver_uuids.filter(
              (uuid) => typeof uuid === 'string',
            )
          : [],
      })
    );
  },
  async 'kakao.create_calendar_event'(input, token, fetcher) {
    const { body, failure } = await call(
      '/v2/api/calendar/create/event',
      {},
      token,
      fetcher,
      { form: { calendar_id: input.calendar_id, event: eventOf(input) } },
    );
    return failure ?? ok({ event_id: str(body.event_id) ?? '' });
  },
  async 'kakao.update_calendar_event'(input, token, fetcher) {
    const { body, failure } = await call(
      '/v2/api/calendar/update/event/host',
      {},
      token,
      fetcher,
      {
        form: {
          event_id: input.event_id,
          event: eventOf(input),
          ...(input.recur_update_type
            ? { recur_update_type: input.recur_update_type }
            : {}),
        },
      },
    );
    return failure ?? ok({ event_id: str(body.event_id) ?? input.event_id });
  },
  async 'kakao.delete_calendar_event'(input, token, fetcher) {
    const { failure } = await call(
      '/v2/api/calendar/delete/event',
      {
        event_id: input.event_id,
        ...(input.recur_update_type
          ? { recur_update_type: input.recur_update_type }
          : {}),
      },
      token,
      fetcher,
      { method: 'DELETE' },
    );
    return failure ?? ok({ deleted: true });
  },
};

const template = ({ text: body, link_url, button_title }) =>
  JSON.stringify({
    object_type: 'text',
    text: body,
    link: link_url ? { web_url: link_url, mobile_web_url: link_url } : {},
    ...(button_title ? { button_title } : {}),
  });
// Kakao wants UTC RFC 3339; the event keeps its zone in time_zone.
const utc = (value) => new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
const eventOf = ({ title, start_at, end_at, all_day, description, location }) =>
  JSON.stringify({
    ...(title === undefined ? {} : { title }),
    ...(start_at === undefined
      ? {}
      : {
          time: {
            start_at: utc(start_at),
            end_at: utc(end_at),
            time_zone: 'Asia/Seoul',
            ...(all_day === undefined ? {} : { all_day }),
          },
        }),
    ...(description === undefined ? {} : { description }),
    ...(location === undefined ? {} : { location: { name: location } }),
  });

// `input` is already validated by parseKakaoInput. Result: { status, data | error, providerAttempts }.
export function runKakao(toolId, input, accessToken, fetcher = fetch) {
  return RUNNERS[toolId](input, accessToken, fetcher);
}
