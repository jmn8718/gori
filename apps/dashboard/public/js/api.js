// A small client for /v1/admin (or /v1/dashboard for members, whose session is a same-origin cookie and who send no key). Resolves parsed JSON; rejects with ApiError(code, status, message).
// The key goes only into the Authorization header: it is never part of a URL, an error message or a log line.
export class ApiError extends Error {
  constructor(code, status, message) {
    super(message ?? code);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

export function createApi({
  fetch,
  base = '/v1/admin/',
  getKey,
  onUnauthorized,
}) {
  async function request(method, path, { query = {}, body, signal } = {}) {
    const search = new URLSearchParams(
      Object.entries(query).filter(
        ([, value]) => value !== undefined && value !== null && value !== '',
      ),
    ).toString();
    const headers = { Accept: 'application/json' };
    const key = getKey();
    if (key) headers.Authorization = `Bearer ${key}`;
    // Every write is JSON, body or not: the member API refuses other writes (CSRF), and the admin API does not mind.
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetch(`${base}${path}${search ? `?${search}` : ''}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new ApiError('network_error', 0);
    }
    const text = await response.text();
    // A 204, or any success with no body (sign-out), has nothing to parse.
    if (response.ok && !text) return null;
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (response.status === 401) {
      onUnauthorized?.();
      throw new ApiError(data?.error ?? 'unauthorized', 401);
    }
    if (!response.ok)
      throw new ApiError(
        data?.error ?? 'bad_response',
        response.status,
        data?.message,
      );
    if (data === null) throw new ApiError('bad_response', response.status);
    return data;
  }
  return {
    get: (path, options) => request('GET', path, options),
    post: (path, body, options) => request('POST', path, { ...options, body }),
    put: (path, body, options) => request('PUT', path, { ...options, body }),
    patch: (path, body, options) =>
      request('PATCH', path, { ...options, body }),
    delete: (path, options) => request('DELETE', path, options),
  };
}
