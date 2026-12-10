import test from 'node:test';
import assert from 'node:assert/strict';
import { DASHBOARD_HEADERS } from '@gorihq/core/dashboard';
import { generateKey } from '@gorihq/storage/crypto';
import worker from '../src/index.js';
import { createAssetsDashboard } from '../src/dashboard.js';
import { d1Binding } from '../../../packages/storage/test/d1-double.js';

function fakeAssets(
  respond = () =>
    new Response('x', { headers: { 'content-type': 'text/html' } }),
) {
  const seen = [];
  return {
    seen,
    fetch: async (request) => {
      seen.push(new URL(request.url).pathname);
      return respond(request);
    },
  };
}
const get = (path, init) => new Request(`https://gori.test${path}`, init);

test('the dashboard maps /admin/* onto the assets root with the security headers', async () => {
  const assets = fakeAssets();
  const dashboard = createAssetsDashboard(assets);
  const index = await dashboard(get('/admin/'));
  assert.equal(index.status, 200);
  for (const [name, value] of Object.entries(DASHBOARD_HEADERS))
    assert.equal(index.headers.get(name), value, name);
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  await dashboard(get('/admin/js/main.js'));
  assert.deepEqual(assets.seen, ['/', '/js/main.js']);
});

test('ambiguous or escaping dashboard paths are refused before reaching the assets', async () => {
  const assets = fakeAssets();
  const dashboard = createAssetsDashboard(assets);
  for (const path of [
    '/admin/a%2Fb',
    '/admin/%252e%252e/x',
    '/admin/a%5Cb',
    '/admin//x',
  ]) {
    assert.equal((await dashboard(get(path))).status, 404, path);
  }
  assert.deepEqual(assets.seen, []);
});

test('/admin redirects, other methods are refused, other paths fall through', async () => {
  const dashboard = createAssetsDashboard(fakeAssets());
  const redirect = await dashboard(get('/admin'));
  assert.deepEqual(
    [redirect.status, redirect.headers.get('location')],
    [308, '/admin/'],
  );
  assert.equal(
    (await dashboard(get('/admin/', { method: 'POST' }))).status,
    405,
  );
  assert.equal(await dashboard(get('/v1/tools')), null);
  assert.equal(
    await dashboard(get('/dashboard/')),
    null,
    'the admin mount leaves /dashboard alone',
  );
});

test('an assets redirect keeps the /admin prefix', async () => {
  const dashboard = createAssetsDashboard(
    fakeAssets(
      () => new Response(null, { status: 307, headers: { location: '/' } }),
    ),
  );
  const response = await dashboard(get('/admin/index.html'));
  assert.deepEqual(
    [response.status, response.headers.get('location')],
    [307, '/admin/'],
  );
});

test('the worker serves the dashboard only with storage and an admin key, and dot segments never reach the assets', async () => {
  const assets = fakeAssets();
  const full = {
    DB: d1Binding(),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    GORI_ADMIN_KEY: 'a'.repeat(40),
    ASSETS: assets,
  };
  assert.equal((await worker.fetch(get('/admin/'), full)).status, 200);
  for (const path of [
    '/admin/../wrangler.jsonc',
    '/admin/%2e%2e/wrangler.jsonc',
  ]) {
    assert.notEqual((await worker.fetch(get(path), full)).status, 200, path); // normalised to /wrangler.jsonc by the URL parser, outside the dashboard
  }
  assert.deepEqual(assets.seen, ['/']);
  const noAdmin = await worker.fetch(get('/admin/'), {
    ...full,
    GORI_ADMIN_KEY: undefined,
  });
  assert.deepEqual(
    [noAdmin.status, await noAdmin.json()],
    [404, { error: 'not_found' }],
  );
  const noStore = await worker.fetch(get('/admin/'), {
    GORI_ADMIN_KEY: 'a'.repeat(40),
    ASSETS: assets,
  });
  assert.equal(noStore.status, 503, 'without DB nothing is served');
});

test('the member dashboard maps /dashboard/ onto member/ and the rest onto the assets root', async () => {
  const assets = fakeAssets();
  const member = createAssetsDashboard(assets, {
    prefix: '/dashboard',
    entry: 'member/',
  });
  assert.equal((await member(get('/dashboard/'))).status, 200);
  await member(get('/dashboard/js/app.js'));
  assert.deepEqual(assets.seen, ['/member/', '/js/app.js']);
  const redirect = await member(get('/dashboard'));
  assert.deepEqual(
    [redirect.status, redirect.headers.get('location')],
    [308, '/dashboard/'],
  );
  assert.equal(await member(get('/admin/')), null);
  for (const path of [
    '/dashboard/member/..%2fx',
    '/dashboard/a%2Fb',
    '/dashboard/%252e%252e/x',
    '/dashboard//x',
  ]) {
    const response = await member(get(path));
    assert.equal(response.status, 404, path);
  }
  assert.equal(assets.seen.length, 2);
});

test('the worker serves the member dashboard with storage and a public URL, without an admin key', async () => {
  const assets = fakeAssets();
  const env = {
    DB: d1Binding(),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    GORI_PUBLIC_URL: 'https://gori.test',
    ASSETS: assets,
  };
  assert.equal((await worker.fetch(get('/dashboard/'), env)).status, 200);
  assert.deepEqual(assets.seen, ['/member/']);
  assert.equal((await worker.fetch(get('/admin/'), env)).status, 404);
  const config = await worker.fetch(get('/dashboard/config.json'), env);
  assert.equal((await config.json()).name, 'Gori');
  const noUrl = await worker.fetch(get('/dashboard/'), {
    ...env,
    GORI_PUBLIC_URL: undefined,
  });
  assert.deepEqual(
    [noUrl.status, await noUrl.json()],
    [404, { error: 'not_found' }],
  );
});
