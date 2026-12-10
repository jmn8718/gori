import { createTokenRefresher } from './oauth/flow.js';
import { recordedTarget } from './oauth/targets.js';
import { emitConnectionEvent } from './webhooks.js';

const defaultRefresher = createTokenRefresher();

// Finds the connection a tool call should use, inside one workspace and for one end user (`userId`, '' for the workspace accounts).
// Everything it can say is a stable error, never a provider body.
//   list()    -> the user's connections, pending and failed ones included (safe fields only, never tokens)
//   get(id)   -> one of the user's connections in the same shape, or null
//   resolve({ provider, integration, scope, name }) -> only the connections of the tool's integration;
//             { ok: true, connectionId, accessToken, accountRef } or { ok: false, status, error, connections? }
// A name matches a label first, then an id; other workspaces' and other users' connections are never searched, so they cannot be told apart from missing ones.
export function createConnectionResolver({
  store,
  workspaceId,
  userId = '',
  fetcher = fetch,
  log = console.error,
  refresher = defaultRefresher,
}) {
  const refuse = (status, error, extra) => ({
    ok: false,
    status,
    error,
    ...extra,
  });
  const safe = ({
    id,
    provider,
    integration,
    label,
    account_ref,
    status,
    status_reason,
    scopes,
    expires_at,
    approval_signin,
  }) => ({
    id,
    provider,
    integration,
    label,
    account_ref,
    status,
    status_reason,
    scopes,
    expires_at,
    approval_signin,
  });
  return {
    async list() {
      return (await store.listConnections(workspaceId, { userId })).map(safe);
    },
    async get(connectionId) {
      const row = await store.getConnectionSummary(workspaceId, connectionId);
      return row && row.user_id === userId ? safe(row) : null;
    },
    async resolve({ provider, integration, scope, name }) {
      try {
        const all = (
          await store.listConnections(workspaceId, { userId })
        ).filter(
          (connection) =>
            connection.provider === provider &&
            connection.integration === integration,
        );
        // Pending, failed and expired rows hold no account yet: they are never chosen implicitly.
        const settled = all.filter(
          (connection) =>
            connection.status === 'active' ||
            connection.status === 'needs_reauth',
        );
        let chosen;
        if (name !== undefined) {
          chosen =
            all.find((connection) => connection.label === name) ??
            all.find((connection) => connection.id === name);
          if (!chosen) return refuse(404, 'connection_not_found');
          if (chosen.status === 'pending')
            return refuse(409, 'connection_pending');
        } else if (settled.length === 1) {
          chosen = settled[0];
        } else {
          return refuse(409, 'connection_required', {
            connections: settled.map((connection) => connection.label).sort(),
          });
        }
        if (chosen.status !== 'active')
          return refuse(409, 'connection_expired');
        // A custom MCP server's tools ask for no particular scope (`scope` undefined); an array of scopes needs all of them.
        if (
          scope !== undefined &&
          ![scope].flat().every((item) => chosen.scopes.includes(item))
        )
          return refuse(409, 'connection_scope_missing');
        const connection = await store.getConnection(workspaceId, chosen.id);
        if (!connection) return refuse(404, 'connection_not_found');
        // Checked on every call, not only at refresh: a workspace app replaced or removed ends its connections at once.
        const found = await recordedTarget({
          store,
          workspaceId,
          provider,
          oauthApp: connection.oauth_app,
          oauthClientId: connection.oauth_client_id,
        });
        if (found.missing) return refuse(409, 'provider_disabled');
        if (found.changed) {
          if (await store.markConnectionAppChanged(workspaceId, connection.id))
            await emitConnectionEvent(
              store,
              workspaceId,
              connection.id,
              'connection.expired',
              log,
            );
          return refuse(409, 'connection_expired');
        }
        const fresh = await refresher.freshAccessToken({
          store,
          workspaceId,
          connection,
          fetcher,
          log,
        });
        if (fresh.error === 'connection_expired')
          return refuse(409, 'connection_expired');
        if (fresh.error) return refuse(502, 'provider_unavailable');
        return {
          ok: true,
          connectionId: chosen.id,
          accessToken: fresh.accessToken,
          accountRef: chosen.account_ref,
        };
      } catch (error) {
        if (error?.name !== 'CredentialUnavailableError') throw error;
        log(
          `credential_unavailable workspace=${workspaceId} provider=${provider} key=${error.keyId}`,
        );
        return refuse(500, 'credential_unavailable');
      }
    },
    // The provider refused the connection's token on a tool call (removed app, changed password): it needs reconnecting.
    // Gori has no other way to learn this. Best effort: a failure is logged without detail and never changes the call's result.
    // `accessToken` is the token the provider refused: a connection refreshed or reconnected since then is left alone.
    async markRejected(connectionId, accessToken) {
      try {
        const row = await store.getConnection(workspaceId, connectionId);
        if (
          !row ||
          row.status !== 'active' ||
          (accessToken !== undefined && row.tokens?.accessToken !== accessToken)
        )
          return;
        if (
          !(await store.markConnection(
            workspaceId,
            connectionId,
            'needs_reauth',
            'token_rejected',
            row.token_version,
          ))
        )
          return;
        await emitConnectionEvent(
          store,
          workspaceId,
          connectionId,
          'connection.expired',
          log,
        );
        await store.recordAuditEvent({
          workspaceId,
          action: 'connection.reauth_required',
          targetId: connectionId,
          actor: 'oauth',
          details: { provider: row.provider, label: row.label },
        });
      } catch {
        log(`connection_mark_failed workspace=${workspaceId}`);
      }
    },
  };
}
