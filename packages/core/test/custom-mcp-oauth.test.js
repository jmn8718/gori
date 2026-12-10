import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverOAuth, registerClient } from '../src/custom-mcp-oauth.js';
import { clientAuth, mcpServerOf } from '../src/oauth/targets.js';
import { McpServerError } from '../src/custom-mcp.js';

const URL_ = 'https://mcp.example.com/mcp';
const AS = {
  authorization_endpoint: 'https://auth.example.com/authorize',
  token_endpoint: 'https://auth.example.com/token',
  registration_endpoint: 'https://auth.example.com/register',
};

// `docs` maps URL to JSON body; `challenge` is the 401's WWW-Authenticate. Records every URL asked for.
function site({ docs = {}, challenge } = {}) {
  const asked = [];
  const fetcher = async (url, init = {}) => {
    asked.push(String(url));
    if (String(url) === URL_ && init.method === 'POST')
      return new Response(null, {
        status: challenge === undefined ? 200 : 401,
        headers: challenge ? { 'www-authenticate': challenge } : {},
      });
    return Object.hasOwn(docs, String(url))
      ? Response.json(docs[String(url)])
      : new Response('nope', { status: 404 });
  };
  return { fetcher, asked };
}

test('discoverOAuth follows resource_metadata from the 401, then the authorization server metadata', async () => {
  const { fetcher } = site({
    challenge:
      'Bearer resource_metadata="https://mcp.example.com/meta", scope="read write"',
    docs: {
      'https://mcp.example.com/meta': {
        resource: URL_,
        authorization_servers: ['https://auth.example.com/tenant'],
      },
      'https://auth.example.com/.well-known/oauth-authorization-server/tenant':
        {
          ...AS,
          revocation_endpoint: 'https://auth.example.com/revoke',
          token_endpoint_auth_methods_supported: ['none'],
        },
    },
  });
  assert.deepEqual(await discoverOAuth(URL_, fetcher), {
    ...{
      authorizationEndpoint: AS.authorization_endpoint,
      tokenEndpoint: AS.token_endpoint,
      registrationEndpoint: AS.registration_endpoint,
    },
    revocationEndpoint: 'https://auth.example.com/revoke',
    resource: URL_,
    scopes: ['read', 'write'],
    authMethods: ['none'],
  });
});

test('without a challenge it tries the well-known locations, and without resource metadata the server origin is the issuer (OIDC fallback)', async () => {
  const { fetcher, asked } = site({
    docs: { 'https://mcp.example.com/.well-known/openid-configuration': AS },
  });
  const found = await discoverOAuth(URL_, fetcher);
  assert.deepEqual(
    [found.tokenEndpoint, found.resource, found.scopes],
    [AS.token_endpoint, URL_, []],
  );
  assert.deepEqual(asked.slice(1, 3), [
    'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ]);
});

test('discoverOAuth refuses servers without registration, without S256, or with private or plain-http endpoints', async () => {
  const meta = {
    'https://mcp.example.com/.well-known/oauth-protected-resource/mcp': {
      authorization_servers: ['https://auth.example.com'],
    },
  };
  const at = (doc) => ({
    ...meta,
    'https://auth.example.com/.well-known/oauth-authorization-server': doc,
  });
  for (const doc of [
    { ...AS, registration_endpoint: undefined },
    { ...AS, code_challenge_methods_supported: ['plain'] },
    { ...AS, token_endpoint: 'https://10.0.0.1/token' },
    { ...AS, authorization_endpoint: 'http://auth.example.com/authorize' },
    { ...AS, registration_endpoint: 'https://localhost/register' },
  ]) {
    await assert.rejects(discoverOAuth(URL_, site({ docs: at(doc) }).fetcher), {
      reason: 'oauth_unsupported',
    });
  }
  // An authorization server the metadata names on a private address is never asked.
  const { fetcher, asked } = site({
    docs: {
      'https://mcp.example.com/.well-known/oauth-protected-resource/mcp': {
        authorization_servers: ['https://169.254.169.254'],
      },
    },
  });
  await assert.rejects(discoverOAuth(URL_, fetcher), {
    reason: 'oauth_unsupported',
  });
  assert.ok(!asked.some((url) => url.includes('169.254')));
  await assert.rejects(
    discoverOAuth(URL_, async () => {
      throw new TypeError('down');
    }),
    { reason: 'unreachable' },
  );
});

test('registerClient picks client_secret_post, then none, then basic, and needs a secret for a confidential client', async () => {
  const register = (answer, authMethods) => {
    let sent;
    const fetcher = async (url, init) => {
      sent = JSON.parse(init.body);
      return answer instanceof Response
        ? answer
        : Response.json(answer, { status: 201 });
    };
    return registerClient(
      {
        registrationEndpoint: AS.registration_endpoint,
        authMethods,
        scopes: [],
      },
      'https://gori.example/v1/oauth/callback',
      fetcher,
    ).then((result) => ({ result, sent }));
  };
  assert.deepEqual(
    (
      await register({ client_id: 'c', client_secret: 's' }, [
        'client_secret_basic',
        'client_secret_post',
      ])
    ).result,
    { clientId: 'c', clientSecret: 's', tokenAuthMethod: 'client_secret_post' },
  );
  const open = await register({ client_id: 'c' }, ['none']);
  assert.deepEqual(
    [open.result, open.sent.token_endpoint_auth_method, open.sent.scope],
    [{ clientId: 'c', tokenAuthMethod: 'none' }, 'none', undefined],
  );
  assert.equal(
    (await register({ client_id: 'c', client_secret: 's' }, [])).sent
      .token_endpoint_auth_method,
    'client_secret_basic',
  );
  await assert.rejects(register({ client_id: 'c' }, ['client_secret_post']), {
    reason: 'invalid_response',
  });
  await assert.rejects(register({ nope: 1 }, ['none']), {
    reason: 'invalid_response',
  });
  await assert.rejects(
    register(new Response('{"error":"secret"}', { status: 400 }), ['none']),
    (error) =>
      error instanceof McpServerError &&
      error.reason === 'rejected' &&
      !error.message.includes('secret'),
  );
});

test('an answer over the size cap is not read: discovery finds no server and registration is an invalid response', async () => {
  // Valid JSON of just over 1 MB, so only the cap can refuse it.
  const huge = () =>
    new Response(JSON.stringify({ ...AS, pad: 'x'.repeat(1024 * 1024) }));
  await assert.rejects(
    discoverOAuth(URL_, async (url, init = {}) =>
      String(url) === URL_ && init.method === 'POST'
        ? new Response(null, { status: 401 })
        : huge(),
    ),
    { reason: 'oauth_unsupported' },
  );
  await assert.rejects(
    registerClient(
      {
        registrationEndpoint: AS.registration_endpoint,
        authMethods: ['none'],
        scopes: [],
      },
      'https://gori.example/v1/oauth/callback',
      async () => huge(),
    ),
    { reason: 'invalid_response' },
  );
});

test('clientAuth and mcpServerOf', () => {
  assert.deepEqual(clientAuth({ tokenAuthMethod: 'none', clientId: 'c' }), {
    values: { client_id: 'c' },
    headers: {},
  });
  assert.deepEqual(
    clientAuth({
      tokenAuthMethod: 'client_secret_post',
      clientId: 'c',
      clientSecret: 's',
    }),
    { values: { client_id: 'c', client_secret: 's' }, headers: {} },
  );
  assert.deepEqual(
    clientAuth({
      tokenAuthMethod: 'client_secret_basic',
      clientId: 'a b',
      clientSecret: 's:t',
    }),
    { values: {}, headers: { authorization: `Basic ${btoa('a+b:s%3At')}` } },
  );
  assert.equal(mcpServerOf('mcp:abc-1'), 'abc-1');
  for (const other of ['google', 'mcp:', 'mcp:a:b', 'mcp:a b', undefined])
    assert.equal(mcpServerOf(other), null);
});
