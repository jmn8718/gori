import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePrincipal } from '../src/principal.js';
import { onlyPublic } from './integration-helpers.js';
const KEY = `gori_${'a'.repeat(64)}`;
const req = (key) =>
  new Request('https://gori.test/x', {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });
const store = (principal, over = {}) => ({
  authenticate: async (token) => (token === KEY ? principal : null),
  ...over,
});

test('the operator key resolves to the operator principal with platform keys, never environment keys', async (t) => {
  onlyPublic(['dart'], t);
  const platform = store(null, {
    getPlatformCredentials: async (provider) =>
      provider === 'dart' ? { apiKey: 'p' } : null,
  });
  const { principal, response } = await resolvePrincipal(
    req('op'),
    { GORI_API_KEY: 'op', OPENDART_API_KEY: 'i' },
    { store: platform },
  );
  assert.equal(response, undefined);
  assert.deepEqual(
    [principal.kind, principal.workspaceId, principal.apiKeyId],
    ['operator', null, null],
  );
  assert.deepEqual([...principal.integrations], ['dart']);
  assert.deepEqual(await principal.credentials.get('dart'), {
    secrets: { apiKey: 'p' },
  });
  assert.equal(await principal.credentials.get('kakao_search'), null);
  assert.deepEqual(
    await principal.credentials.get('dart', 'Main'),
    { error: 'connection_not_found' },
    'the operator has no connections to name',
  );
  assert.deepEqual(principal.credentials.missing, {
    status: 503,
    error: 'provider_not_configured',
  });
  const bare = (
    await resolvePrincipal(
      req('op'),
      { GORI_API_KEY: 'op', OPENDART_API_KEY: 'i' },
      {},
    )
  ).principal;
  assert.deepEqual(
    [[...bare.integrations], await bare.credentials.get('dart')],
    [['dart'], null],
  );
});
test('a workspace key resolves to a workspace principal with the public integrations', async (t) => {
  onlyPublic(['kakao_search'], t);
  const { principal } = await resolvePrincipal(
    req(KEY),
    {},
    { store: store({ id: 'k1', workspace_id: 'w1' }) },
  );
  assert.deepEqual(
    [principal.kind, principal.workspaceId, principal.apiKeyId],
    ['workspace', 'w1', 'k1'],
  );
  assert.deepEqual([...principal.integrations], ['kakao_search']);
  assert.deepEqual(principal.credentials.missing, {
    status: 403,
    error: 'provider_not_connected',
  });
});
test('missing, wrong and well-formed unknown keys get 401 with WWW-Authenticate', async () => {
  for (const key of [undefined, 'wrong', `gori_${'b'.repeat(64)}`]) {
    const { principal, response } = await resolvePrincipal(
      req(key),
      { GORI_API_KEY: 'op' },
      { store: store(null) },
    );
    assert.equal(principal, undefined);
    assert.equal(response.status, 401);
    assert.equal(
      response.headers.get('www-authenticate'),
      'Bearer realm="gori"',
    );
    assert.deepEqual(await response.json(), { error: 'unauthorized' });
  }
});
test('no operator key and no store is 503', async () => {
  const { response } = await resolvePrincipal(req('x'), {}, {});
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'service_not_configured' });
});
test('unreadable stored credentials are logged with ids only and rethrown', async () => {
  const error = Object.assign(new Error('boom'), {
    name: 'CredentialUnavailableError',
    keyId: 'kid',
  });
  const logs = [];
  const { principal } = await resolvePrincipal(
    req(KEY),
    {},
    {
      store: store(
        { id: 'k1', workspace_id: 'w1' },
        {
          resolveCredentials: async () => {
            throw error;
          },
        },
      ),
      log: (line) => logs.push(line),
    },
  );
  await assert.rejects(() => principal.credentials.get('dart'), error);
  assert.deepEqual(logs, [
    'credential_unavailable workspace=w1 provider=dart key=kid',
  ]);
});

test('a workspace principal carries its monthly call limit (null when unset)', async () => {
  const withLimit = await resolvePrincipal(
    req(KEY),
    {},
    { store: store({ id: 'k1', workspace_id: 'w1', monthly_call_limit: 25 }) },
  );
  assert.equal(withLimit.principal.monthlyCallLimit, 25);
  const without = await resolvePrincipal(
    req(KEY),
    {},
    { store: store({ id: 'k1', workspace_id: 'w1' }) },
  );
  assert.equal(without.principal.monthlyCallLimit, null);
  assert.equal(
    (await resolvePrincipal(req('op'), { GORI_API_KEY: 'op' }, {})).principal
      .monthlyCallLimit,
    undefined,
  );
});
