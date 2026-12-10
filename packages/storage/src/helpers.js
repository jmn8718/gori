// The built-in store's input and row helpers, exported so a store extension reuses them instead of copying them.
// Web APIs only: the Worker loads this module.
export async function hash(token) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
// Every Unicode control character (C0, DEL, C1); NUL also breaks PostgreSQL text.
const CONTROL = /\p{Cc}/u;
export function nameOf(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 100 || CONTROL.test(name))
    throw new TypeError(
      'Name must contain 1–100 characters and no control characters',
    );
  return name;
}
export const text = (value, label) => {
  if (typeof value !== 'string' || !value)
    throw new TypeError(`${label} must be a non-empty string`);
  return value;
};
export const emailOf = (value) => {
  if (CONTROL.test(text(value, 'email')))
    throw new TypeError('email must have no control characters');
  return value.trim().toLowerCase();
};
// A user's display name: trimmed, 1–100 characters, no control characters. Empty, null or missing means none.
export const userNameOf = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || CONTROL.test(value))
    throw new TypeError('name must be a string with no control characters');
  const name = value.trim();
  if ([...name].length > 100)
    throw new TypeError('name must contain at most 100 characters');
  return name || null;
};
export const base64url = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
// SQLite returns rows with a null prototype.
export const plain = (row) => row && { ...row };
// Adapters report the changed-row count differently: SQLite `changes`, PostgreSQL `rowCount`, D1 `meta.changes`.
export const changed = (result) =>
  Number(result?.changes ?? result?.rowCount ?? result?.meta?.changes ?? 0);
// The user for an email, created when new. Racing creators converge on one row. `name` fills only a missing name.
export const ensureUser = async (adapter, email, name = null) => {
  await adapter.run(
    'INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (email) DO NOTHING',
    [crypto.randomUUID(), email, name, new Date().toISOString()],
  );
  if (name)
    await adapter.run(
      'UPDATE users SET name = ? WHERE email = ? AND name IS NULL',
      [name, email],
    );
  return plain(
    await adapter.first('SELECT id, email, name FROM users WHERE email = ?', [
      email,
    ]),
  );
};
