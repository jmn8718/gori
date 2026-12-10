import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../src/handler.js';
import { integrationInfo } from '../src/catalog.js';
import { integrationScopes } from '../src/integrations.js';

const ADMIN = 'a'.repeat(40);
const get = (path, key) =>
  new Request(`https://gori.test${path}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });

test('without a dashboard, /admin answers 404 and the tool API still works', async () => {
  const handle = createHandler({ GORI_API_KEY: 'tool-key' });
  const response = await handle(get('/admin/'));
  assert.deepEqual(
    [response.status, await response.json()],
    [404, { error: 'not_found' }],
  );
  assert.equal((await handle(get('/v1/tools', 'tool-key'))).status, 200);
});

test('a given dashboard answers first, and falls through when it returns null', async () => {
  const handle = createHandler(
    { GORI_API_KEY: 'tool-key' },
    {
      dashboard: async (request) =>
        new URL(request.url).pathname.startsWith('/admin')
          ? new Response('ui')
          : null,
    },
  );
  assert.equal(await (await handle(get('/admin/'))).text(), 'ui');
  assert.equal((await handle(get('/v1/tools', 'tool-key'))).status, 200);
});

test('with a store, the admin API uses the injected audit factory', async () => {
  const actors = [];
  const store = new Proxy({}, { get: () => async () => null });
  const handle = createHandler(
    { GORI_API_KEY: 'tool-key', GORI_ADMIN_KEY: ADMIN },
    {
      store,
      createAudit: (actor) => {
        actors.push(actor);
        return {};
      },
    },
  );
  assert.equal((await handle(get('/v1/admin/me', ADMIN))).status, 200);
  assert.equal((await handle(get('/v1/admin/me'))).status, 401);
  const noStore = createHandler({
    GORI_API_KEY: 'tool-key',
    GORI_ADMIN_KEY: ADMIN,
  });
  assert.equal((await noStore(get('/v1/admin/me', ADMIN))).status, 404);
});

test('with a dashboard, /admin/config.json gives the platform name, Gori by default; without one it is 404', async () => {
  const dashboard = async () => null;
  const body = async (env) =>
    (await createHandler(env, { dashboard })(get('/admin/config.json'))).json();
  assert.deepEqual(await body({ GORI_API_KEY: 'tool-key' }), {
    name: 'Gori',
    ...integrationInfo,
  });
  assert.deepEqual(
    await body({
      GORI_API_KEY: 'tool-key',
      GORI_PLATFORM_NAME: '  Acme Cloud ',
    }),
    { name: 'Acme Cloud', ...integrationInfo },
  );
  const response = await createHandler(
    { GORI_API_KEY: 'tool-key' },
    { dashboard },
  )(get('/admin/config.json'));
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    (
      await createHandler({ GORI_API_KEY: 'tool-key' })(
        get('/admin/config.json'),
      )
    ).status,
    404,
  );
});

test('config.json carries what the dashboards show of each integration and OAuth provider, and no secret', async () => {
  const { integrations, oauth_providers } = await (
    await createHandler(
      { GORI_API_KEY: 'tool-key' },
      { dashboard: async () => null },
    )(get('/admin/config.json'))
  ).json();
  assert.deepEqual(Object.keys(integrations), [
    'kakao_search',
    'dart',
    'gmail',
    'youtube',
    'instagram',
    'kakao',
    'naver',
  ]);
  assert.deepEqual(integrations.youtube.name, { en: 'YouTube', ko: '유튜브' });
  assert.equal(integrations.youtube.oauth_provider, 'google');
  assert.deepEqual(integrations.gmail.scopes, integrationScopes('gmail'));
  assert.ok(
    integrations.gmail.scopes.includes(
      'https://www.googleapis.com/auth/gmail.readonly',
    ),
  );
  assert.deepEqual(
    [integrations.naver.scopes, integrations.dart.scopes],
    [[], []],
  );
  assert.deepEqual(
    integrations.dart.credentials.map((field) => field.name),
    ['apiKey'],
  );
  assert.deepEqual(oauth_providers.google, {
    name: { en: 'Google', ko: '구글' },
    reauth: false,
  });
  assert.equal(oauth_providers.kakao.reauth, true);
  assert.ok(!/secret|token|Url/i.test(JSON.stringify(oauth_providers)));
});

test('with a member dashboard, /dashboard/config.json gives the platform name; without one /dashboard is 404', async () => {
  const memberDashboard = async () => null;
  const env = { GORI_API_KEY: 'tool-key', GORI_PLATFORM_NAME: 'Acme' };
  const response = await createHandler(env, { memberDashboard })(
    get('/dashboard/config.json'),
  );
  assert.deepEqual(await response.json(), { name: 'Acme', ...integrationInfo });
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(
    await (
      await createHandler(env, {
        memberDashboard: async () => new Response('ui'),
      })(get('/dashboard/'))
    ).text(),
    'ui',
  );
  const none = await createHandler(env)(get('/dashboard/'));
  assert.deepEqual(
    [none.status, await none.json()],
    [404, { error: 'not_found' }],
  );
  assert.equal(
    (await createHandler(env)(get('/dashboard/config.json'))).status,
    404,
  );
});

test('the site root serves the member sign-in page for GET and HEAD, and is left alone otherwise', async () => {
  const env = { GORI_PUBLIC_URL: 'https://gori.test' };
  const seen = [];
  const memberDashboard = async (request) => {
    seen.push([request.method, new URL(request.url).pathname]);
    return new Response('signin');
  };
  const handler = createHandler(env, { memberDashboard });
  assert.equal(
    await (await handler(new Request('https://gori.test/'))).text(),
    'signin',
  );
  assert.equal(
    (await handler(new Request('https://gori.test/', { method: 'HEAD' })))
      .status,
    200,
  );
  assert.deepEqual(seen, [
    ['GET', '/dashboard/signin/'],
    ['HEAD', '/dashboard/signin/'],
  ]);
  assert.notEqual(
    await (
      await handler(new Request('https://gori.test/', { method: 'POST' }))
    ).text(),
    'signin',
  );
  // Without the member dashboard the root answers as it did before.
  assert.notEqual(
    await (await createHandler(env)(new Request('https://gori.test/'))).text(),
    'signin',
  );
});
