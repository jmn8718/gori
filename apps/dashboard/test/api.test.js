import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApi } from '../public/js/api.js';

const KEY = 'super-secret-admin-key-0123456789abcdef';
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function setup(handler, extra = {}) {
  const calls = [];
  const unauthorized = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  const api = createApi({
    fetch,
    getKey: () => KEY,
    onUnauthorized: () => unauthorized.push(1),
    ...extra,
  });
  return { api, calls, unauthorized };
}

test('GET sends the bearer key, accepts JSON, builds the query and drops empty values', async () => {
  const { api, calls } = setup(() => json({ ok: 1 }));
  assert.deepEqual(
    await api.get('workspaces', {
      query: { limit: 50, cursor: undefined, workspace: '', since: '7d' },
    }),
    { ok: 1 },
  );
  assert.equal(calls[0].url, '/v1/admin/workspaces?limit=50&since=7d');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].options.headers.Accept, 'application/json');
  assert.equal(calls[0].options.body, undefined);
});

test('writes send JSON bodies with a content type', async () => {
  const { api, calls } = setup(() => json({ id: 'w' }, 201));
  await api.post('workspaces', { name: 'A' });
  await api.put('workspaces/w/credentials/kakao_search', {
    secrets: { restApiKey: 'x' },
  });
  await api.delete('workspaces/w/keys/k');
  assert.deepEqual(
    calls.map((c) => [c.options.method, c.url]),
    [
      ['POST', '/v1/admin/workspaces'],
      ['PUT', '/v1/admin/workspaces/w/credentials/kakao_search'],
      ['DELETE', '/v1/admin/workspaces/w/keys/k'],
    ],
  );
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].options.body, '{"name":"A"}');
  assert.equal(calls[2].options.body, undefined);
});

test('error responses become ApiError with the server code, status and message', async () => {
  const { api } = setup(() =>
    json(
      { error: 'invalid_input', message: 'Name must contain 1–100 characters' },
      400,
    ),
  );
  await assert.rejects(
    () => api.post('workspaces', { name: '' }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.deepEqual(
        [error.name, error.code, error.status, error.message],
        [
          'ApiError',
          'invalid_input',
          400,
          'Name must contain 1–100 characters',
        ],
      );
      return true;
    },
  );
});

test('a 401 calls onUnauthorized once and rejects as unauthorized', async () => {
  const { api, unauthorized } = setup(() =>
    json({ error: 'unauthorized' }, 401),
  );
  await assert.rejects(() => api.get('me'), {
    name: 'ApiError',
    code: 'unauthorized',
    status: 401,
  });
  assert.equal(unauthorized.length, 1);
});

test('network failures and bad bodies are mapped, aborts pass through', async () => {
  await assert.rejects(
    () =>
      setup(() => {
        throw new TypeError('fetch failed');
      }).api.get('me'),
    { code: 'network_error', status: 0 },
  );
  await assert.rejects(
    () => setup(() => new Response('<html>', { status: 200 })).api.get('me'),
    { code: 'bad_response', status: 200 },
  );
  await assert.rejects(
    () => setup(() => new Response('oops', { status: 502 })).api.get('me'),
    { code: 'bad_response', status: 502 },
  );
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  await assert.rejects(
    () =>
      setup(() => {
        throw abort;
      }).api.get('me'),
    (error) => error === abort,
  );
});

test('a 204 or an empty 2xx resolves null; empty or non-JSON errors stay bad_response', async () => {
  assert.equal(
    await setup(() => new Response(null, { status: 204 })).api.post(
      'sign-out',
      {},
    ),
    null,
  );
  assert.equal(
    await setup(() => new Response('', { status: 200 })).api.post(
      'sign-out',
      {},
    ),
    null,
  );
  await assert.rejects(
    () =>
      setup(() => new Response('', { status: 500 })).api.post('sign-out', {}),
    { code: 'bad_response', status: 500 },
  );
  await assert.rejects(
    () =>
      setup(() => new Response('<html>', { status: 503 })).api.post(
        'sign-out',
        {},
      ),
    { code: 'bad_response', status: 503 },
  );
});

test('the signal is passed to fetch', async () => {
  const { api, calls } = setup(() => json({}));
  const controller = new AbortController();
  await api.get('me', { signal: controller.signal });
  assert.equal(calls[0].options.signal, controller.signal);
});

test('the admin key never appears in an error message or thrown value', async () => {
  const failures = [
    () => setup(() => json({ error: 'internal_error' }, 500)).api.get('me'),
    () =>
      setup(() => {
        throw new TypeError(`fetch failed for ${KEY}`);
      }).api.get('me'),
    () => setup(() => new Response(KEY, { status: 500 })).api.get('me'),
    () => setup(() => json({ error: 'unauthorized' }, 401)).api.get('me'),
  ];
  for (const failure of failures) {
    await failure().then(
      () => assert.fail('expected a rejection'),
      (error) => {
        assert.ok(
          !JSON.stringify({
            ...error,
            message: error.message,
            stack: String(error.stack),
          }).includes(KEY),
        );
      },
    );
  }
});

test('patch sends a JSON body with the PATCH method', async () => {
  const seen = [];
  const { api } = setup((url, options) => {
    seen.push([options.method, options.body, options.headers['Content-Type']]);
    return json({ ok: true });
  });
  await api.patch('workspaces/w/connections/c', { label: 'office' });
  assert.deepEqual(seen, [['PATCH', '{"label":"office"}', 'application/json']]);
});
