import { McpServerError, parseMcpUrl, readCapped } from './custom-mcp.js';
import { SERVER_VERSION, SUPPORTED_VERSIONS } from './mcp.js';

// DCR OAuth for custom MCP servers (MCP authorization): find the authorization server from the MCP server's protected resource
// metadata (RFC 9728), read its metadata (RFC 8414 or OpenID Connect discovery), and register Gori as a client (RFC 7591).
// Every endpoint must pass the same public https check as the server URL. Remote answers are data: failures are fixed reasons.
//   oauth_unsupported   no authorization server, or it offers no dynamic client registration, no S256 PKCE, or unusable endpoints
//   unreachable / rejected / invalid_response   as for the MCP client

const TIMEOUT_MS = 10000;
const MAX_SCOPES = 50;
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

async function getJson(url, fetcher) {
  let response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  try {
    const body = JSON.parse(await readCapped(response));
    return isObject(body) ? body : null;
  } catch {
    return null;
  }
}

// RFC 8414 / 9728 well-known URLs: the suffix goes between the host and the path, and the root form is the fallback.
function wellKnown(url, name) {
  const { origin, pathname } = new URL(url);
  const path = pathname.replace(/\/+$/, '');
  return path
    ? [`${origin}/.well-known/${name}${path}`, `${origin}/.well-known/${name}`]
    : [`${origin}/.well-known/${name}`];
}
const safeUrl = (value) => {
  try {
    return parseMcpUrl(value);
  } catch {
    return null;
  }
};
const scopeList = (value) =>
  (typeof value === 'string'
    ? value.split(' ')
    : Array.isArray(value)
      ? value
      : []
  )
    .filter(
      (scope) =>
        typeof scope === 'string' &&
        /^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(scope),
    )
    .slice(0, MAX_SCOPES);

// The server's 401 answer to an unauthenticated initialize: where its metadata is and which scopes it asks for, if it says.
async function challenge(url, fetcher) {
  let response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: SUPPORTED_VERSIONS[0],
          capabilities: {},
          clientInfo: { name: 'gori', version: SERVER_VERSION },
        },
      }),
    });
  } catch {
    throw new McpServerError('unreachable');
  }
  void response.body?.cancel().catch(() => {});
  const header =
    response.status === 401
      ? (response.headers.get('www-authenticate') ?? '')
      : '';
  const param = (name) =>
    new RegExp(`${name}="([^"]*)"`, 'i').exec(header)?.[1];
  return { metadataUrl: param('resource_metadata'), scope: param('scope') };
}

// Returns the settings to store: { authorizationEndpoint, tokenEndpoint, revocationEndpoint?, registrationEndpoint, resource, scopes, authMethods }.
export async function discoverOAuth(url, fetcher = fetch) {
  const { metadataUrl, scope } = await challenge(url, fetcher);
  let resource = null;
  for (const candidate of [
    safeUrl(metadataUrl),
    ...wellKnown(url, 'oauth-protected-resource'),
  ].filter(Boolean)) {
    resource = await getJson(candidate, fetcher);
    if (resource) break;
  }
  // Without protected resource metadata (older servers), the MCP server's origin is the authorization server.
  const issuer = safeUrl(
    Array.isArray(resource?.authorization_servers)
      ? resource.authorization_servers[0]
      : new URL(url).origin,
  );
  if (!issuer) throw new McpServerError('oauth_unsupported');
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/+$/, '');
  const candidates = [
    ...wellKnown(issuer, 'oauth-authorization-server'),
    ...wellKnown(issuer, 'openid-configuration'),
    ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
  ];
  let metadata = null;
  for (const candidate of [...new Set(candidates)]) {
    metadata = await getJson(candidate, fetcher);
    if (metadata) break;
  }
  const authorizationEndpoint = safeUrl(metadata?.authorization_endpoint);
  const tokenEndpoint = safeUrl(metadata?.token_endpoint);
  const registrationEndpoint = safeUrl(metadata?.registration_endpoint);
  const methods = metadata?.code_challenge_methods_supported;
  // Gori always sends S256 PKCE; a server that lists its methods without S256 would ignore or refuse it.
  if (
    !authorizationEndpoint ||
    !tokenEndpoint ||
    !registrationEndpoint ||
    (Array.isArray(methods) && !methods.includes('S256'))
  )
    throw new McpServerError('oauth_unsupported');
  const revocationEndpoint = safeUrl(metadata.revocation_endpoint);
  const scopes = scopeList(scope ?? resource?.scopes_supported ?? []);
  const authMethods = Array.isArray(
    metadata.token_endpoint_auth_methods_supported,
  )
    ? metadata.token_endpoint_auth_methods_supported.filter(
        (method) => typeof method === 'string',
      )
    : [];
  return {
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    resource:
      typeof resource?.resource === 'string' && safeUrl(resource.resource)
        ? resource.resource
        : url,
    scopes,
    authMethods,
  };
}

// Registers Gori with the redirect URI. Prefers client_secret_post, then a public client (none), else client_secret_basic
// (the RFC 8414 default when the server lists no methods). Returns { clientId, clientSecret?, tokenAuthMethod }.
export async function registerClient(
  { registrationEndpoint, authMethods, scopes },
  redirectUri,
  fetcher = fetch,
) {
  const asked = authMethods.includes('client_secret_post')
    ? 'client_secret_post'
    : authMethods.includes('none')
      ? 'none'
      : 'client_secret_basic';
  let response;
  try {
    response = await fetcher(registrationEndpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        client_name: 'Gori',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: asked,
        ...(scopes.length ? { scope: scopes.join(' ') } : {}),
      }),
    });
  } catch {
    throw new McpServerError('unreachable');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new McpServerError('rejected');
  }
  let body;
  try {
    body = JSON.parse(await readCapped(response));
  } catch {
    throw new McpServerError('invalid_response');
  }
  if (
    !isObject(body) ||
    typeof body.client_id !== 'string' ||
    !body.client_id ||
    body.client_id.length > 500
  )
    throw new McpServerError('invalid_response');
  const tokenAuthMethod = [
    'client_secret_post',
    'client_secret_basic',
    'none',
  ].includes(body.token_endpoint_auth_method)
    ? body.token_endpoint_auth_method
    : asked;
  const clientSecret =
    typeof body.client_secret === 'string' && body.client_secret
      ? body.client_secret
      : undefined;
  if (tokenAuthMethod !== 'none' && !clientSecret)
    throw new McpServerError('invalid_response');
  return {
    clientId: body.client_id,
    ...(clientSecret ? { clientSecret } : {}),
    tokenAuthMethod,
  };
}
