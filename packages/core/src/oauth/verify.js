import { OAuthError } from './errors.js';
import { recordedTarget } from './targets.js';
import { baseScopesOf } from './providers.js';
import {
  redirectUri,
  base64url,
  random,
  sha256,
  hex,
  STATE_TTL_MS,
} from './flow.js';

// Starts the sign-in that proves who is approving a write. It uses the connection's own OAuth app and only the provider's base scopes, and
// creates no connection. `force` asks the provider to make the person sign in again. The state ends with the approval at the latest.
// Returns { authorizeUrl, state, expiresAt }.
export async function startVerification({
  store,
  env,
  workspaceId,
  connectionId,
  approvalId,
  force = false,
}) {
  const approval = await store.getApproval(workspaceId, approvalId);
  const connection = await store.getConnection(workspaceId, connectionId);
  if (!approval || approval.status !== 'pending')
    throw new OAuthError('invalid_input', 'The approval is not pending');
  if (!connection) throw new OAuthError('invalid_input', 'Unknown connection');
  if (approval.connectionId !== connectionId)
    throw new OAuthError(
      'invalid_input',
      'The approval is for another connection',
    );
  const redirect = redirectUri(env);
  if (!redirect)
    throw new OAuthError(
      'oauth_not_configured',
      'GORI_PUBLIC_URL is not set on this deployment',
    );
  const { target } = await recordedTarget({
    store,
    workspaceId,
    provider: connection.provider,
    oauthApp: connection.oauth_app,
    oauthClientId: connection.oauth_client_id,
  });
  if (!target)
    throw new OAuthError(
      'oauth_app_not_configured',
      "The connection's OAuth app is no longer available",
    );
  // Forced: the provider's re-login parameters, else its approval parameters (Google: pick the account). With neither, a verify would be a silent sign-in.
  const signin =
    force && Object.keys(target.reauthParams ?? {}).length
      ? target.reauthParams
      : (target.approvalParams ?? {});
  if (force && !Object.keys(signin).length)
    throw new OAuthError(
      'invalid_input',
      'This provider cannot force a fresh sign-in',
    );
  const scopes = target.serverId
    ? target.scopes
    : baseScopesOf(connection.provider);
  const state = random();
  const verifier = random();
  const expiresAt = new Date(
    Math.min(Date.now() + STATE_TTL_MS, Date.parse(approval.expiresAt)),
  ).toISOString();
  await store.createOAuthState({
    stateHash: hex(await sha256(state)),
    workspaceId,
    provider: connection.provider,
    label: '',
    source: 'api',
    verifier,
    expiresAt,
    connectionId,
    purpose: 'verify',
    approvalId,
    ...target.recorded,
  });
  const url = new URL(target.authUrl);
  for (const [key, value] of Object.entries({
    client_id: target.clientId,
    redirect_uri: redirect,
    response_type: 'code',
    ...(scopes.length
      ? { scope: scopes.join(target.scopeSeparator ?? ' ') }
      : {}),
    state,
    ...(target.pkce === false
      ? {}
      : {
          code_challenge: base64url(await sha256(verifier)),
          code_challenge_method: 'S256',
        }),
    ...target.authParams,
    ...signin,
  }))
    url.searchParams.set(key, value);
  // The raw state goes back only so the caller can bind it to the approver's browser; it is never logged.
  return { authorizeUrl: url.href, state, expiresAt };
}
