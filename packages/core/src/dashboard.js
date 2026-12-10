// Where the admin (operator) dashboard is served, and where the workspace members' dashboard is.
export const ADMIN_PATH = '/admin';
export const DASHBOARD_PATH = '/dashboard';

// Security headers on every dashboard response, from the Node static handler and the Worker alike.
export const DASHBOARD_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

// Returns the decoded relative path, or null when it could escape the root or is ambiguous.
export function safeRelative(raw) {
  if (/%2f/i.test(raw)) return null; // an encoded slash is never part of a file name here
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (/[\0\\]/.test(decoded) || /%[0-9a-f]{2}/i.test(decoded)) return null; // NUL, backslash, or double encoding
  const segments = decoded.split('/');
  const last = segments.length - 1;
  if (
    segments.some(
      (segment, index) =>
        (segment === '' && index !== last) ||
        segment === '.' ||
        segment === '..',
    )
  )
    return null;
  return decoded;
}
