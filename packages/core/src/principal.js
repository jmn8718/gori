import { allowedIntegrations } from './plugins.js';
import { sameSecret } from './admin/auth.js';
const json = (data, status, headers) =>
  Response.json(data, { status, headers });

// Resolves the bearer key to a principal, for the HTTP API and MCP alike.
// Returns { principal } on success or { response } (503, or 401 with WWW-Authenticate) to send as is.
// `principal.credentials` is { get(provider, name) -> { secrets } | { error, connections? } | null, missing: { status, error } }.
// `name` picks one of a workspace's own key connections; the operator has none to pick.
// `principal.integrations` is the Set of integrations it may use: the config's public ones, plus what a plugin opens to a workspace.
export async function resolvePrincipal(
  request,
  env,
  { store, log = console.error } = {},
) {
  if (!env.GORI_API_KEY && !store)
    return { response: json({ error: 'service_not_configured' }, 503) };
  const header = request.headers.get('authorization') ?? '';
  if (
    env.GORI_API_KEY &&
    (await sameSecret(header, `Bearer ${env.GORI_API_KEY}`))
  ) {
    // The operator is not a workspace: it may use every public integration (never a private one), always with the platform keys.
    return {
      principal: {
        kind: 'operator',
        workspaceId: null,
        apiKeyId: null,
        integrations: new Set(await allowedIntegrations(store, null)),
        credentials: {
          get: async (provider, name) => {
            if (name !== undefined) return { error: 'connection_not_found' };
            const secrets = store
              ? await logged(
                  () => store.getPlatformCredentials(provider),
                  log,
                  'operator',
                  provider,
                )
              : null;
            return secrets && { secrets };
          },
          missing: { status: 503, error: 'provider_not_configured' },
        },
      },
    };
  }
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const key =
    store && /^gori_[a-f0-9]{64}$/.test(token)
      ? await store.authenticate(token)
      : null;
  if (!key)
    return {
      response: json({ error: 'unauthorized' }, 401, {
        'WWW-Authenticate': 'Bearer realm="gori"',
      }),
    };
  return { principal: await principalFromKey(key, { store, log }) };
}

// The workspace principal for an authenticated key row (also how a later approval run rebuilds one).
export async function principalFromKey(key, { store, log = console.error }) {
  return {
    kind: 'workspace',
    workspaceId: key.workspace_id,
    apiKeyId: key.id,
    monthlyCallLimit: key.monthly_call_limit ?? null,
    scope: key.scope ?? null,
    integrations: new Set(await allowedIntegrations(store, key.workspace_id)),
    credentials: {
      get: (provider, name) =>
        logged(
          () => store.resolveCredentials(key.workspace_id, provider, name),
          log,
          key.workspace_id,
          provider,
        ),
      // Which saved key a call would use, without decrypting it: a write members approve pins it (#77).
      ref: (provider, name) =>
        store.credentialRef(key.workspace_id, provider, name),
      missing: { status: 403, error: 'provider_not_connected' },
    },
  };
}

// Stored keys that cannot be decrypted are logged with the key id (never a value) and rethrown.
async function logged(read, log, who, provider) {
  try {
    return await read();
  } catch (error) {
    if (error?.name === 'CredentialUnavailableError')
      log(
        `credential_unavailable workspace=${who} provider=${provider} key=${error.keyId}`,
      );
    throw error;
  }
}
