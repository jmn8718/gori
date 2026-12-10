// Naver tools on a connected Naver account: the Login profile (read) and a Calendar event create (write).
// The access token comes from a resolved connection; nothing here stores or logs it. Naver bodies are never forwarded: failures become stable codes.
const PROFILE_URL = 'https://openapi.naver.com/v1/nid/me';
const CALENDAR_URL = 'https://openapi.naver.com/calendar/createSchedule.json';
const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const FIELDS = [
  'id',
  'nickname',
  'name',
  'email',
  'gender',
  'age',
  'birthday',
  'birthyear',
  'profile_image',
  'mobile',
];

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value) => (typeof value === 'string' && value ? value : null);

// Validates a Naver tool call's input. Returns { input, connection } (input without the `connection` name) or null when invalid.
export function parseNaverInput(toolId, input) {
  if (
    !isObject(input) ||
    (toolId !== 'naver.get_profile' && toolId !== 'naver.create_calendar_event')
  )
    return null;
  const { connection, ...rest } = input;
  if (
    connection !== undefined &&
    (typeof connection !== 'string' ||
      !connection.trim() ||
      connection.length > 100)
  )
    return null;
  const parsed =
    toolId === 'naver.get_profile'
      ? Object.keys(rest).length > 0
        ? null
        : {}
      : parseEvent(rest);
  return parsed
    ? {
        input: parsed,
        connection: connection === undefined ? undefined : connection.trim(),
      }
    : null;
}

const text = (value, max) =>
  typeof value === 'string' && value.length >= 1 && value.length <= max;
const stamp = (value) =>
  typeof value === 'string' && RFC3339.test(value) ? Date.parse(value) : NaN;
function parseEvent({
  title,
  start_at,
  end_at,
  description,
  location,
  ...rest
}) {
  if (
    Object.keys(rest).length > 0 ||
    !text(title, 100) ||
    !(stamp(end_at) > stamp(start_at))
  )
    return null;
  if (
    (description !== undefined && !text(description, 5000)) ||
    (location !== undefined && !text(location, 100))
  )
    return null;
  return {
    title,
    start_at,
    end_at,
    ...(description === undefined ? {} : { description }),
    ...(location === undefined ? {} : { location }),
  };
}

// RFC 5545 TEXT escapes.
const escapeText = (value) =>
  value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
const utcStamp = (value) =>
  new Date(value).toISOString().replace(/[-:]|\.\d{3}/g, '');
const icalOf = ({ title, start_at, end_at, description, location }) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Gori//Naver Calendar//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${crypto.randomUUID()}`,
    `DTSTAMP:${utcStamp(new Date())}`,
    `DTSTART:${utcStamp(start_at)}`,
    `DTEND:${utcStamp(end_at)}`,
    `SUMMARY:${escapeText(title)}`,
    ...(description === undefined
      ? []
      : [`DESCRIPTION:${escapeText(description)}`]),
    ...(location === undefined ? [] : [`LOCATION:${escapeText(location)}`]),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');

// `input` is already validated by parseNaverInput. Result: { status, data | error, providerAttempts }.
export async function runNaver(toolId, input, accessToken, fetcher = fetch) {
  const fail = (status, error) => ({ status, error, providerAttempts: 1 });
  const create = toolId === 'naver.create_calendar_event';
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    accept: 'application/json',
    ...(create
      ? { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' }
      : {}),
  };
  let response;
  try {
    response = await fetcher(create ? CALENDAR_URL : PROFILE_URL, {
      ...(create
        ? {
            method: 'POST',
            body: new URLSearchParams({
              calendarId: 'defaultCalendarId',
              scheduleIcalString: icalOf(input),
            }).toString(),
          }
        : {}),
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return fail(502, 'provider_unavailable');
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    /* not JSON */
  }
  if (response.status === 401) return fail(409, 'connection_expired');
  if (response.status === 429) return fail(429, 'provider_rate_limited');
  if (create)
    return response.ok && body?.result === 'success'
      ? { status: 200, providerAttempts: 1, data: { created: true } }
      : fail(502, 'provider_error');
  if (
    !response.ok ||
    !isObject(body) ||
    body.resultcode !== '00' ||
    !isObject(body.response)
  )
    return fail(502, 'provider_error');
  return {
    status: 200,
    providerAttempts: 1,
    data: Object.fromEntries(
      FIELDS.map((field) => [field, str(body.response[field])]),
    ),
  };
}
