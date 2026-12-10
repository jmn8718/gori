import { oauthProviders, parseScopes } from './providers.js';
import { OAuthError } from './errors.js';
import { appFor, chooseApp } from './apps.js';

// Where a provider's sign-in happens and with which client: a built-in provider with the Gori or the workspace app, or a workspace's
// custom MCP server with the client Gori registered there (DCR). The flow, refresh, revoke and tool calls use only this shape:
//   authUrl, tokenUrl, revokeUrl?, userinfoUrl? (built-in only), authParams, tokenParams, clientId, clientSecret?, tokenAuthMethod,
//   scopes, scopeSeparator? (default ' '), pkce? (default true), style? ('oidc', 'instagram', 'kakao' or 'naver', built-in only),
//   recorded: { oauthApp, oauthClientId }, serverId? (custom only)

// The server id in a custom MCP connection's provider, `mcp:<server id>`; null for any other provider.
export const mcpServerOf = (provider) =>
  typeof provider === 'string' && /^mcp:[^\s:]{1,128}$/.test(provider)
    ? provider.slice(4)
    : null;

function builtin(provider, oauthApp, app) {
  const config = oauthProviders[provider];
  return {
    authUrl: config.authUrl,
    tokenUrl: config.tokenUrl,
    revokeUrl: config.revokeUrl,
    userinfoUrl: config.userinfoUrl,
    authParams: { ...config.authParams },
    reauthParams: { ...config.reauthParams },
    approvalParams: { ...config.approvalParams },
    tokenParams: {},
    clientId: app.clientId,
    clientSecret: app.clientSecret,
    tokenAuthMethod: 'client_secret_post',
    scopes: parseScopes(provider, app.scopes),
    scopeSeparator: config.scopeSeparator ?? ' ',
    pkce: config.pkce ?? true,
    style: config.style ?? 'oidc',
    recorded: { oauthApp, oauthClientId: app.clientId },
  };
}

// A DCR server's secret is kept where an API key server keeps its key (`apiKey`).
function custom(server) {
  const { oauth } = server;
  // RFC 8707: the token is asked for this MCP server only.
  const resource = oauth.resource ? { resource: oauth.resource } : {};
  return {
    authUrl: oauth.authorizationEndpoint,
    tokenUrl: oauth.tokenEndpoint,
    revokeUrl: oauth.revocationEndpoint ?? null,
    authParams: resource,
    tokenParams: resource,
    clientId: oauth.clientId,
    clientSecret: server.apiKey,
    tokenAuthMethod: oauth.tokenAuthMethod,
    scopes: oauth.scopes ?? [],
    recorded: { oauthApp: 'mcp', oauthClientId: oauth.clientId },
    serverId: server.id,
    serverName: server.name,
  };
}
const usable = (server) =>
  server?.auth === 'dcr_oauth' && server.oauth?.clientId;

// For a new sign-in, to a provider startAuthorization has checked. Throws OAuthError for a custom server or an app this workspace cannot use.
export async function chooseTarget({ store, workspaceId, provider, oauthApp }) {
  const serverId = mcpServerOf(provider);
  if (serverId) {
    const server = await store.getCustomMcpServer(workspaceId, serverId);
    if (!usable(server))
      throw new OAuthError(
        'invalid_input',
        'Unknown provider: no DCR OAuth MCP server with that id in this workspace',
      );
    return custom(server);
  }
  const { source, app } = await chooseApp({
    store,
    workspaceId,
    provider,
    force: oauthApp,
  });
  return builtin(provider, source, app);
}

// For a sign-in or connection already made: { target }, { missing } (the Gori app is gone or disabled; nothing changes) or { changed }
// (the client that made it is no longer the one configured: the connection needs reconnecting).
export async function recordedTarget({
  store,
  workspaceId,
  provider,
  oauthApp,
  oauthClientId,
}) {
  const serverId = mcpServerOf(provider);
  if (serverId) {
    const server = await store.getCustomMcpServer(workspaceId, serverId);
    return usable(server) && server.oauth.clientId === oauthClientId
      ? { target: custom(server) }
      : { changed: true };
  }
  const found = await appFor({
    store,
    workspaceId,
    provider,
    oauthApp,
    oauthClientId,
  });
  return found.app
    ? {
        target: builtin(
          provider,
          oauthApp === 'workspace' ? 'workspace' : 'platform',
          found.app,
        ),
      }
    : found;
}

const basic = (value) => encodeURIComponent(value).replace(/%20/g, '+');
// The client's credentials for a token or revoke request, as form values and headers.
export function clientAuth(target) {
  if (target.tokenAuthMethod === 'none')
    return { values: { client_id: target.clientId }, headers: {} };
  if (target.tokenAuthMethod === 'client_secret_basic')
    return {
      values: {},
      headers: {
        authorization: `Basic ${btoa(`${basic(target.clientId)}:${basic(target.clientSecret)}`)}`,
      },
    };
  return {
    values: { client_id: target.clientId, client_secret: target.clientSecret },
    headers: {},
  };
}
