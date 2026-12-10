// The integrations an admin can switch on, and the kind of credential each one takes (built from the installed list, catalog.js):
//   platform_key   the admin may enter a platform key; a workspace uses it or its own
//   own_key_only   every workspace enters its own key (OpenDART's terms forbid sharing one)
//   oauth          accounts are connected through the platform's OAuth app (oauth_providers); `provider` names the OAuth provider
//                  an integration borrows (Gmail and YouTube use Google's accounts and app), otherwise it is the integration's own id
//   custom_mcp     the workspace's own remote MCP servers (custom-mcp.js): members add them; no key choice
import { integrations, tools, oauthProviders } from './catalog.js';
import { baseScopesOf } from './oauth/providers.js';

export { integrations };

export const isIntegration = (id) =>
  typeof id === 'string' && Object.hasOwn(integrations, id);
// The OAuth provider an oauth integration connects through: the one it borrows, else its own id. null for any other kind.
export const oauthProviderOf = (id) =>
  isIntegration(id) && integrations[id].kind === 'oauth'
    ? (integrations[id].provider ?? id)
    : null;
// The integrations whose accounts are connected through this OAuth provider (google: gmail and youtube).
export const integrationsUsing = (provider) =>
  Object.keys(integrations).filter((id) => oauthProviderOf(id) === provider);

// The permissions an integration's connection may hold: the scopes its tools need. A provider that serves one integration (kakao,
// naver, instagram) keeps its whole allowed list instead, so its default request stays the app's list (Kakao's profile_image is no
// tool's scope).
export function integrationScopes(id) {
  const provider = oauthProviderOf(id);
  if (!provider) return [];
  const own =
    integrationsUsing(provider).length === 1
      ? oauthProviders[provider].allowedScopes.filter(
          (scope) => !baseScopesOf(provider).includes(scope),
        )
      : tools
          .filter((tool) => tool.provider === id && tool.connection?.scope)
          .flatMap((tool) => [tool.connection.scope].flat());
  return [...new Set(own)].sort();
}

// The integration's permissions the configured OAuth app grants.
export const connectableScopes = (id, appScopes) =>
  integrationScopes(id).filter((scope) => appScopes.includes(scope));

// Drops scopes outside the integration's base and own permissions (a Google grant can carry another integration's). mcp: unchanged.
export function clipScopes(id, scopes) {
  if (id === 'mcp') return scopes;
  const provider = oauthProviderOf(id);
  const keep = new Set([
    ...(provider ? baseScopesOf(provider) : []),
    ...integrationScopes(id),
  ]);
  return scopes.filter((scope) => keep.has(scope));
}

// The integration and provider a connection name stands for: an oauth integration id, or 'mcp:<server>'. null otherwise ('google').
export function connectionTarget(name) {
  if (typeof name === 'string' && name.startsWith('mcp:'))
    return { integration: 'mcp', provider: name };
  const provider = oauthProviderOf(name);
  return provider ? { integration: name, provider } : null;
}

// The scopes a connection keeps when narrowed to `requested`: every one already held and at least one of the integration's
// permissions; the provider's base scopes it holds stay. null when that is not so, or the integration has no permissions to choose
// (Naver, custom MCP servers).
export function narrowScopes(id, held, requested) {
  const own = integrationScopes(id);
  if (
    !own.length ||
    !Array.isArray(requested) ||
    !requested.every(
      (scope) => typeof scope === 'string' && held.includes(scope),
    ) ||
    !requested.some((scope) => own.includes(scope))
  )
    return null;
  const base = baseScopesOf(oauthProviderOf(id));
  return [
    ...new Set([
      ...held.filter((scope) => base.includes(scope)),
      ...clipScopes(id, requested),
    ]),
  ];
}
