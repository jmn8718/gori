import { AdminError } from './errors.js';

const invalid = (message) => new AdminError('invalid_input', message);

// Integer 1..max. Missing means the fallback; above max is clamped; anything else is invalid.
export function parseLimit(value, { fallback = 50, max = 200 } = {}) {
  if (value === undefined) return fallback;
  const number =
    typeof value === 'number'
      ? value
      : /^\d+$/.test(String(value))
        ? Number(value)
        : Number.NaN;
  if (!Number.isInteger(number) || number < 1)
    throw invalid('limit must be a positive integer');
  return Math.min(number, max);
}

// `<n>d` / `<n>h` count back from now; a bare date is UTC midnight; a date with a time needs a zone (Z or +hh:mm).
// Date.parse alone is not enough: it accepts strings such as "1" or "Nov 8" as dates decades ago.
const DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
export function parseTime(value, now = new Date()) {
  if (value === undefined) return undefined;
  const bad = () =>
    invalid(
      'Invalid date: use <n>d, <n>h, a date like 2026-11-08, or a time with a zone like 2026-11-08T10:00:00Z',
    );
  if (typeof value !== 'string') throw bad();
  const relative = /^(\d+)([dh])$/.exec(value);
  if (relative) {
    const time = new Date(
      now.getTime() -
        Number(relative[1]) * (relative[2] === 'd' ? 86400000 : 3600000),
    );
    // A count too large for a Date (200000000d) is a bad value, not a crash.
    if (Number.isNaN(time.getTime())) throw bad();
    return time.toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const time = new Date(`${value}T00:00:00.000Z`);
    // Round-tripping rejects impossible dates such as 2026-02-30, which Date would roll over.
    if (
      Number.isNaN(time.getTime()) ||
      time.toISOString().slice(0, 10) !== value
    )
      throw bad();
    return time.toISOString();
  }
  if (DATETIME.test(value) && !Number.isNaN(Date.parse(value)))
    return new Date(value).toISOString();
  throw bad();
}

const GROUPS = ['day', 'tool', 'outcome', 'workspace', 'client'];
export function parseGroupBy(value) {
  if (value === undefined) return 'day';
  if (!GROUPS.includes(value))
    throw invalid(`groupBy must be one of: ${GROUPS.join(', ')}`);
  return value;
}

// Control characters (including NUL, which PostgreSQL text cannot hold) are never valid in names or ids.
const CONTROL = /\p{Cc}/u;

// An optional expiry: an ISO-8601 timestamp strictly after `now`, normalised to UTC. Missing or null means never.
const EXPIRY =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
const MAX_EXPIRY = Date.parse('9999-12-31T23:59:59.999Z');

export function parseExpiry(value, now = new Date()) {
  if (value === undefined || value === null) return null;
  // A date, or a date-time with Z or an offset: without one Date.parse uses the server's time zone.
  const iso = typeof value === 'string' && EXPIRY.test(value);
  const time = iso ? Date.parse(value) : Number.NaN;
  // Past year 9999 toISOString gives "+010000-...", which sorts before every real timestamp in SQL.
  if (!Number.isFinite(time) || time <= now.getTime() || time > MAX_EXPIRY)
    throw invalid('expires_at must be a future ISO-8601 timestamp');
  return new Date(time).toISOString();
}

// Trimmed and lowercased, as the store keeps every email. Control characters are refused before trimming, which would drop a trailing newline.
export function parseEmail(value) {
  const email =
    typeof value === 'string' && !CONTROL.test(value)
      ? value.trim().toLowerCase()
      : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email))
    throw invalid('email must be an email address');
  return email;
}

export function parseName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 100 || CONTROL.test(name))
    throw invalid(
      'Name must contain 1–100 characters and no control characters',
    );
  return name;
}

// A person's optional display name: trimmed, at most 100 characters. Null or an empty string means none; undefined is invalid
// unless `optional`. Control characters are refused before trimming, as in parseEmail.
export function parseUserName(value, { optional = false } = {}) {
  if (value === undefined && optional) return null;
  if (value === null) return null;
  const name =
    typeof value === 'string' && !CONTROL.test(value)
      ? value.trim()
      : undefined;
  if (name === undefined || [...name].length > 100)
    throw invalid(
      'name must be a string of at most 100 characters with no control characters',
    );
  return name || null;
}

export function parseId(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 128 ||
    CONTROL.test(value)
  )
    throw invalid('Invalid id');
  return value;
}
