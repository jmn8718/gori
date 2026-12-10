// Reads the request body as text capped at `maxBytes`: { text }, or { status: 413, error } when oversized. Throws on a broken stream.
async function readText(request, maxBytes) {
  let text = '';
  let size = 0;
  const decoder = new TextDecoder();
  const reader = request.body?.getReader();
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          // Cancellation must not delay the response on an untrusted stream.
          void reader.cancel().catch(() => {});
          return { status: 413, error: 'payload_too_large' };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  return { text };
}

// Reads the request body capped at `maxBytes` and parses it as JSON:
// { input } on success, or { status, error } for an oversized (413) or invalid (400) body.
export async function readJsonBody(request, maxBytes) {
  try {
    const read = await readText(request, maxBytes);
    return read.error ? read : { input: JSON.parse(read.text) };
  } catch {
    return { status: 400, error: 'invalid_json' };
  }
}

// Reads an application/x-www-form-urlencoded body capped at `maxBytes`: URLSearchParams, or null when oversized or unreadable.
// (request.formData() cannot be capped before it buffers the whole body.)
export async function readFormBody(request, maxBytes) {
  try {
    const read = await readText(request, maxBytes);
    return read.error ? null : new URLSearchParams(read.text);
  } catch {
    return null;
  }
}
