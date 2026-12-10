// Whether a tool only reads. Built-ins declare `access`; a custom tool is a read only when its server says readOnlyHint: true.
export const accessOf = (tool) =>
  tool.server
    ? tool.annotations?.readOnlyHint === true
      ? 'read'
      : 'write'
    : tool.access;

// MCP tool annotations: derived for built-ins, as stored for custom tools (the server's own hints).
export function annotationsOf(tool) {
  if (tool.server) return tool.annotations ?? {};
  if (accessOf(tool) === 'read')
    return { readOnlyHint: true, openWorldHint: true };
  return {
    readOnlyHint: false,
    destructiveHint: tool.destructive !== false,
    idempotentHint: false,
    openWorldHint: true,
  };
}

// Built-in writes need an Idempotency-Key; custom tools never do.
export const requiresKey = (tool) => accessOf(tool) === 'write' && !tool.server;

// A key is 1 to 255 visible ASCII characters; absent means no key was sent.
export function parseIdempotencyKey(value) {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string' && /^[\x21-\x7e]{1,255}$/.test(value))
    return { key: value };
  return { error: 'invalid_input' };
}

// Sorts object keys recursively; drops only a top-level idempotency_key so retries with and without it match.
const canonical = (value, top = false) => {
  if (Array.isArray(value)) return value.map((item) => canonical(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => !(top && key === 'idempotency_key'))
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
};

// SHA-256 hex of the tool and its canonical input; the only request data a key stores.
export async function fingerprintOf(toolId, input) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([toolId, canonical(input, true)]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
