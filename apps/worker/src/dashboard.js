// Serves the dashboard from Workers Static Assets (the assets directory is apps/dashboard/public, mapped to /admin/).
// Same rules as the Node static handler: GET and HEAD only, the shared path check, security headers on every response.
import {
  ADMIN_PATH,
  DASHBOARD_HEADERS,
  safeRelative,
} from '@gorihq/core/dashboard';

function withHeaders(response, prefix) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries({
    ...DASHBOARD_HEADERS,
    'cache-control': 'no-cache',
  }))
    headers.set(name, value);
  // Static Assets redirects canonical paths (for example /index.html to /); keep them under the prefix.
  const location = headers.get('location');
  if (location?.startsWith('/') && !location.startsWith('//'))
    headers.set('location', prefix + location);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// `entry` is the assets directory holding the prefix's own index.html (the member app is in member/).
export function createAssetsDashboard(
  assets,
  { prefix = ADMIN_PATH, entry = '' } = {},
) {
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return null;
    if (path === prefix)
      return new Response(null, {
        status: 308,
        headers: { ...DASHBOARD_HEADERS, location: `${prefix}/` },
      });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { ...DASHBOARD_HEADERS, allow: 'GET, HEAD' },
      });
    }
    const raw = path.slice(prefix.length + 1);
    if (safeRelative(raw) === null)
      return new Response('Not found', {
        status: 404,
        headers: {
          ...DASHBOARD_HEADERS,
          'content-type': 'text/plain; charset=utf-8',
        },
      });
    const target = new URL(`/${raw === '' ? entry : raw}`, url.origin);
    return withHeaders(
      await assets.fetch(
        new Request(target, {
          method: request.method,
          headers: request.headers,
        }),
      ),
      prefix,
    );
  };
}
