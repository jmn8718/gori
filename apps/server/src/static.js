// Serves the dashboards' static files at /admin/ (and /dashboard/ for the member app). Small and strict: GET and HEAD only, one decode of the path,
// no dot segments, no encoded slashes, no symlink escapes, and security headers on every response.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADMIN_PATH,
  DASHBOARD_HEADERS as HEADERS,
  safeRelative,
} from '@gorihq/core/dashboard';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const respond = (body, status, extra = {}) =>
  new Response(body, { status, headers: { ...HEADERS, ...extra } });
const notFound = () =>
  respond('Not found', 404, { 'content-type': 'text/plain; charset=utf-8' });

// `entry` is the directory whose index.html is the prefix's own page; other paths map onto the root as they are.
export function createStaticHandler({ root, prefix = ADMIN_PATH, entry = '' }) {
  const rootPath = typeof root === 'string' ? root : fileURLToPath(root);
  return async function handle(request) {
    const path = new URL(request.url).pathname;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return null;
    if (path === prefix) return respond(null, 308, { location: `${prefix}/` });
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return respond('Method not allowed', 405, { allow: 'GET, HEAD' });

    const relative = safeRelative(path.slice(prefix.length + 1));
    if (relative === null) return notFound();
    try {
      const realRoot = realpathSync(rootPath);
      const target = realpathSync(
        join(
          realRoot,
          relative === ''
            ? `${entry}index.html`
            : relative.endsWith('/')
              ? `${relative}index.html`
              : relative,
        ),
      );
      if (target !== realRoot && !target.startsWith(realRoot + sep))
        return notFound();
      if (!statSync(target).isFile()) return notFound();
      const body = readFileSync(target);
      const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
      const headers = {
        etag,
        'cache-control': 'no-cache',
        'content-type': TYPES[extname(target)] ?? 'application/octet-stream',
      };
      const match = request.headers.get('if-none-match');
      if (match && match.split(',').some((value) => value.trim() === etag))
        return respond(null, 304, { etag, 'cache-control': 'no-cache' });
      return respond(request.method === 'HEAD' ? null : body, 200, {
        ...headers,
        'content-length': String(body.length),
      });
    } catch {
      return notFound();
    }
  };
}
