import { AdminError } from './errors.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const invalid = () => new AdminError('invalid_input', 'Invalid cursor');

// An opaque page token: base64url of { k, t, id }: the list it belongs to and the sort timestamp and id of the last item returned.
// The kind stops a cursor from one list being applied to another.
export function encodeCursor({ t, id }, kind) {
  let binary = '';
  for (const byte of encoder.encode(JSON.stringify({ k: kind, t, id })))
    binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

// Control characters never occur in real ids or timestamps, and a NUL byte makes PostgreSQL fail the query.
const CONTROL = /\p{Cc}/u;

export function decodeCursor(value, kind) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw invalid();
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
    const parsed = JSON.parse(
      decoder.decode(
        Uint8Array.from(binary, (character) => character.charCodeAt(0)),
      ),
    );
    if (
      parsed?.k !== kind ||
      typeof parsed.t !== 'string' ||
      typeof parsed.id !== 'string' ||
      CONTROL.test(parsed.t) ||
      CONTROL.test(parsed.id)
    )
      throw invalid();
    return { t: parsed.t, id: parsed.id };
  } catch {
    throw invalid();
  }
}
