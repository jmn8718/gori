import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStaticHandler } from '../src/static.js';
import { createHandler } from '../src/handler.js';

const base = mkdtempSync(join(tmpdir(), 'gori-static-'));
const root = join(base, 'public');
test.before(() => {
  mkdirSync(join(root, 'sub'), { recursive: true });
  mkdirSync(join(root, 'member'), { recursive: true });
  writeFileSync(join(root, 'member', 'index.html'), '<title>member</title>');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(root, 'app.js'), 'export {};');
  writeFileSync(join(root, 'style.css'), 'body{}');
  writeFileSync(join(root, 'icons.svg'), '<svg/>');
  writeFileSync(join(root, 'data.json'), '{}');
  writeFileSync(join(root, 'sub', 'page.html'), '<p>page</p>');
  writeFileSync(join(root, 'sub', 'index.html'), '<p>sub index</p>');
  writeFileSync(join(base, 'secret.txt'), 'top secret');
  symlinkSync(join(base, 'secret.txt'), join(root, 'leak.txt'));
  symlinkSync(join(root, 'app.js'), join(root, 'alias.js'));
});
test.after(() => rmSync(base, { recursive: true, force: true }));

const handler = createStaticHandler({ root });
const get = (path, init = {}) =>
  handler(new Request(`https://gori.test${path}`, init));
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const secure = (response) => {
  assert.equal(response.headers.get('content-security-policy'), CSP);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
};

test('files are served with the right content type and the security headers', async () => {
  const types = {
    '/admin/app.js': 'text/javascript; charset=utf-8',
    '/admin/style.css': 'text/css; charset=utf-8',
    '/admin/icons.svg': 'image/svg+xml',
    '/admin/data.json': 'application/json; charset=utf-8',
    '/admin/sub/page.html': 'text/html; charset=utf-8',
  };
  for (const [path, type] of Object.entries(types)) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), type, path);
    secure(response);
  }
});

test('/admin redirects to /admin/, and directories serve index.html', async () => {
  const redirect = await get('/admin');
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/admin/');
  secure(redirect);
  const index = await get('/admin/');
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<title>x<\/title>/);
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  secure(index);
  assert.match(await (await get('/admin/sub/')).text(), /sub index/);
});

test('assets have an ETag, revalidate, and answer 304 to a matching If-None-Match', async () => {
  const first = await get('/admin/app.js');
  const etag = first.headers.get('etag');
  assert.match(etag, /^"[a-f0-9]{64}"$/);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const again = await get('/admin/app.js', {
    headers: { 'if-none-match': etag },
  });
  assert.equal(again.status, 304);
  secure(again);
  assert.equal(
    (await get('/admin/app.js', { headers: { 'if-none-match': '"other"' } }))
      .status,
    200,
  );
});

test('HEAD returns the headers without a body, other methods get 405 with Allow', async () => {
  const head = await get('/admin/app.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('content-length'), '10');
  const post = await get('/admin/app.js', { method: 'POST', body: 'x' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
  secure(post);
});

test('unknown files are 404 with the security headers', async () => {
  for (const path of ['/admin/nope.js', '/admin/sub', '/admin/sub/missing/']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    secure(response);
  }
});

test('every path trick is a 404 and never reads outside the root', async () => {
  const tricks = [
    '/admin/../secret.txt',
    '/admin/%2e%2e/secret.txt',
    '/admin/%2E%2E/secret.txt',
    '/admin/..%2fsecret.txt',
    '/admin/%2e%2e%2fsecret.txt',
    '/admin/%252e%252e/secret.txt',
    '/admin/sub/..%2f..%2fsecret.txt',
    '/admin/a%00b',
    '/admin/app.js%00.png',
    '/admin/a\\b',
    '/admin/..\\secret.txt',
    '/admin//etc/passwd',
    '/admin/%2fetc/passwd',
    '/admin/sub//page.html',
    '/admin/%E0%A4%A',
    '/admin/leak.txt',
  ];
  for (const path of tricks) {
    const response = await get(path);
    // The URL parser already collapses `..` and `%2e%2e` into a path outside /admin, which the handler leaves alone (null).
    // Everything that survives parsing must be answered with 404.
    if (response === null) continue;
    assert.equal(response.status, 404, path);
    assert.ok(!(await response.text()).includes('top secret'), path);
  }
});

test('a symlink inside the root to a file inside the root is fine; one pointing outside is not', async () => {
  assert.equal((await get('/admin/alias.js')).status, 200);
  assert.equal((await get('/admin/leak.txt')).status, 404);
});

test('paths other than /admin return null so other handlers can run', async () => {
  for (const path of [
    '/v1/tools',
    '/health',
    '/adminx',
    '/admin-old/app.js',
    '/',
  ])
    assert.equal(await get(path), null, path);
});

test('a missing public directory is a 404, not a crash', async () => {
  const missing = createStaticHandler({ root: join(base, 'does-not-exist') });
  assert.equal(
    (await missing(new Request('https://gori.test/admin/'))).status,
    404,
  );
});

// Wiring inside createHandler.
const env = { GORI_ADMIN_KEY: 'a'.repeat(40), GORI_API_KEY: 't'.repeat(40) };
const request = (path) => new Request(`https://gori.test${path}`);

test('createHandler serves the dashboard when the admin API is enabled', async () => {
  const handle = createHandler(env, { store: {}, publicDir: root });
  assert.equal((await handle(request('/admin/'))).status, 200);
  assert.equal((await handle(request('/admin/app.js'))).status, 200);
  assert.equal((await handle(request('/health'))).status, 200);
});

test('createHandler returns 404 for the dashboard when the admin key or storage is missing', async () => {
  assert.equal(
    (
      await createHandler(
        { ...env, GORI_ADMIN_KEY: undefined },
        { store: {}, publicDir: root },
      )(request('/admin/'))
    ).status,
    404,
  );
  assert.equal(
    (await createHandler(env, { publicDir: root })(request('/admin/'))).status,
    404,
  );
});

test('the dashboard does not shadow the API', async () => {
  const handle = createHandler(env, { store: {}, publicDir: root });
  assert.equal((await handle(request('/v1/admin/me'))).status, 401);
  assert.equal((await handle(request('/v1/tools'))).status, 401);
});

// The member dashboard: same root, mounted at /dashboard/ with member/index.html as its entry.
const member = createStaticHandler({
  root,
  prefix: '/dashboard',
  entry: 'member/',
});
const getMember = (path) => member(new Request(`https://gori.test${path}`));

test('the member handler serves its own index, the shared files, and redirects /dashboard', async () => {
  assert.match(
    await (await getMember('/dashboard/')).text(),
    /<title>member<\/title>/,
  );
  assert.equal((await getMember('/dashboard/app.js')).status, 200);
  const redirect = await getMember('/dashboard');
  assert.deepEqual(
    [redirect.status, redirect.headers.get('location')],
    [308, '/dashboard/'],
  );
  assert.equal(await getMember('/admin/'), null);
  assert.equal(await get('/dashboard/'), null);
});

test('member paths with traversal tricks are 404', async () => {
  for (const path of [
    '/dashboard/member/../x',
    '/dashboard/%2e%2e/secret.txt',
    '/dashboard/..%2fsecret.txt',
    '/dashboard/%252e%252e/secret.txt',
    '/dashboard/a\\b',
    '/dashboard//etc/passwd',
    '/dashboard/leak.txt',
  ]) {
    const response = await getMember(path);
    if (response === null) continue;
    assert.equal(response.status, 404, path);
  }
});

const publicEnv = {
  GORI_API_KEY: 't'.repeat(40),
  GORI_PUBLIC_URL: 'https://gori.test',
};
test('createHandler serves the member dashboard with a store and a public URL, with no admin key', async () => {
  const handle = createHandler(publicEnv, { store: {}, publicDir: root });
  assert.match(await (await handle(request('/dashboard/'))).text(), /member/);
  assert.equal((await handle(request('/dashboard/app.js'))).status, 200);
  assert.equal((await handle(request('/admin/'))).status, 404);
  assert.equal(
    (await (await handle(request('/dashboard/config.json'))).json()).name,
    'Gori',
  );
});

test('createHandler answers 404 for the member dashboard without a public URL or storage', async () => {
  for (const handle of [
    createHandler(
      { GORI_API_KEY: 't'.repeat(40) },
      { store: {}, publicDir: root },
    ),
    createHandler(publicEnv, { publicDir: root }),
  ]) {
    const response = await handle(request('/dashboard/'));
    assert.deepEqual(
      [response.status, await response.json()],
      [404, { error: 'not_found' }],
    );
  }
});
