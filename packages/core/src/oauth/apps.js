import { oauthProviders } from './providers.js';
import { OAuthError } from './errors.js';

// Which OAuth app a workspace's new connection uses, from its key source (#27): null (automatic) is its own app if it has one,
// else the platform (Gori) app; 'platform' is always the Gori app; 'own' is always its own app. `force` ('platform' or 'own'),
// from the start request's oauth_app, overrides the key source for that one connection.
export async function chooseApp({ store, workspaceId, provider, force }) {
  const keySource =
    force ??
    (await store.listWorkspaceIntegrations(workspaceId)).find(
      (entry) => entry.provider === provider,
    )?.key_source ??
    null;
  if (keySource !== 'platform') {
    const own = await store.getWorkspaceOAuthApp(workspaceId, provider);
    if (own) return { source: 'workspace', app: own };
    if (keySource === 'own')
      throw new OAuthError(
        'oauth_app_not_configured',
        `This workspace has no ${oauthProviders[provider].title} OAuth app`,
      );
  }
  const gori = await store.getOAuthProvider(provider);
  if (!gori?.enabled)
    throw new OAuthError(
      'provider_disabled',
      `${oauthProviders[provider].title} is not enabled on this deployment`,
    );
  return { source: 'platform', app: gori };
}

// The app that made a state or connection. Platform (and older, unrecorded) rows use the Gori app as before: `missing` when it is gone,
// never compared by client id. A workspace row is `changed` when its app was removed or now has another client id.
export async function appFor({
  store,
  workspaceId,
  provider,
  oauthApp,
  oauthClientId,
}) {
  if (oauthApp === 'workspace') {
    const own = await store.getWorkspaceOAuthApp(workspaceId, provider);
    return own && own.clientId === oauthClientId
      ? { app: own }
      : { changed: true };
  }
  const gori = await store.getOAuthProvider(provider);
  return gori?.enabled ? { app: gori } : { missing: true };
}
