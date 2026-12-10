// Test doubles for the OAuth tests: an in-memory store with the Task 1 contract (including the compare and set) and a scripted fetcher.
import { usePlugins } from '../src/plugins.js';
export const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
export const GOOGLE_APP = {
  provider: 'google',
  clientId: 'cid',
  clientSecret: 'csecret',
  scopes: ['openid', 'email', GMAIL],
  enabled: true,
};

// A connection limit as a plugin sets one (plugins.js `admit`): a store's `maxConnections`, unlimited when null or absent.
const connectionLimit = {
  name: 'test-limit',
  admit: async ({ kind, workspaceId, store }) =>
    kind !== 'connection' ||
    store.maxConnections == null ||
    (await store.countConnections(workspaceId)) < store.maxConnections,
};

// `maxConnections` is a connection limit a plugin enforces (installed here); null is unlimited. Tests may change store.maxConnections.
export function fakeStore({ app = GOOGLE_APP, maxConnections = null } = {}) {
  usePlugins([connectionLimit]);
  const apps = new Map(app ? [[app.provider, { ...app }]] : []);
  const states = new Map();
  const connections = new Map();
  const audit = [];
  // Approvals by id; tests add { id, status, expiresAt } rows.
  const approvals = new Map();
  // Workspace OAuth apps and key sources (#32), keyed `${workspaceId}:${provider}`.
  const workspaceApps = new Map();
  const keySources = new Map();
  let counter = 0;
  // Mirrors the real store's summary: user_id, status_reason, expires_at, and `expired` for a pending row past its deadline.
  const view = ({
    tokens,
    workspaceId,
    accountRef,
    userId = '',
    requestedLabel,
    ...row
  }) => ({
    status_reason: null,
    expires_at: null,
    ...row,
    user_id: userId,
    account_ref: accountRef ?? null,
    label: row.label ?? null,
    status:
      row.status === 'pending' && row.expires_at < new Date().toISOString()
        ? 'expired'
        : row.status,
  });
  // Like the real store: a connection always belongs to one integration.
  const requireIntegration = (value) => {
    if (typeof value !== 'string' || !value)
      throw new TypeError('integration must be a non-empty string');
  };
  const mine = (workspaceId, id) => {
    const c = connections.get(id);
    return c && c.workspaceId === workspaceId ? c : null;
  };
  const store = {
    reserveRate: async () => ({ allowed: true, used: 1 }),
    states,
    connections,
    audit,
    approvals,
    getApproval: async (workspaceId, id) => approvals.get(id) ?? null,
    apps,
    workspaceApps,
    keySources,
    listWorkspaceIntegrations: async (workspaceId) =>
      [...keySources]
        .filter(([key]) => key.startsWith(`${workspaceId}:`))
        .map(([key, key_source]) => ({
          provider: key.split(':')[1],
          key_source,
        })),
    getWorkspaceOAuthApp: async (workspaceId, provider) =>
      workspaceApps.has(`${workspaceId}:${provider}`)
        ? { ...workspaceApps.get(`${workspaceId}:${provider}`) }
        : null,
    markConnectionAppChanged: async (workspaceId, id) => {
      const c = mine(workspaceId, id);
      if (c?.status !== 'active') return false;
      Object.assign(c, {
        status: 'needs_reauth',
        status_reason: 'oauth_app_changed',
      });
      return true;
    },
    getOAuthProvider: async (provider) =>
      apps.has(provider) ? { ...apps.get(provider) } : null,
    listOAuthProviders: async () =>
      [...apps.values()].map((a) => ({
        provider: a.provider,
        client_id: a.clientId,
        scopes: [...a.scopes],
        enabled: a.enabled,
        updated_at: 'now',
      })),
    setOAuthProvider: async (
      provider,
      { clientId, clientSecret, scopes, enabled },
    ) => {
      const existing = apps.get(provider);
      if (clientSecret === undefined && !existing)
        throw new TypeError('client secret is required');
      apps.set(provider, {
        provider,
        clientId,
        clientSecret: clientSecret ?? existing.clientSecret,
        scopes,
        enabled,
      });
      return { provider, updated_at: 'now' };
    },
    deleteOAuthProvider: async (provider) => {
      apps.delete(provider);
    },
    renameConnection: async (workspaceId, id, label) => {
      const c = connections.get(id);
      if (!c || c.workspaceId !== workspaceId)
        throw new TypeError('Connection not found');
      if (
        [...connections.values()].some(
          (o) =>
            o.id !== id &&
            o.workspaceId === workspaceId &&
            o.provider === c.provider &&
            o.label === label,
        )
      )
        throw new TypeError('Label already used');
      const previous = c.label;
      c.label = label;
      return { previous };
    },
    deleteConnection: async (workspaceId, id) => {
      const c = connections.get(id);
      if (!c || c.workspaceId !== workspaceId) return null;
      connections.delete(id);
      return {
        provider: c.provider,
        integration: c.integration,
        label: c.label,
      };
    },
    narrowConnectionScopes: async ({ workspaceId, connectionId, scopes }) => {
      const c = mine(workspaceId, connectionId);
      if (c) c.scopes = scopes;
      return Boolean(c);
    },
    createOAuthState: async (row) => {
      states.set(row.stateHash, { ...row });
    },
    consumeOAuthState: async (hash, nowIso) => {
      const row = states.get(hash);
      states.delete(hash);
      return row && row.expiresAt >= nowIso
        ? {
            workspaceId: row.workspaceId,
            provider: row.provider,
            label: row.label,
            verifier: row.verifier,
            source: row.source ?? 'api',
            connectionId: row.connectionId ?? null,
            oauthApp: row.oauthApp ?? null,
            oauthClientId: row.oauthClientId ?? null,
            purpose: row.purpose ?? null,
            approvalId: row.approvalId ?? null,
            integration: row.integration ?? null,
            scopes: row.scopes ?? [],
          }
        : null;
    },
    upsertConnection: async ({
      workspaceId,
      provider,
      integration,
      label,
      accountRef,
      scopes,
      tokens,
      oauthApp = null,
      oauthClientId = null,
    }) => {
      requireIntegration(integration);
      const found = [...connections.values()].find(
        (c) =>
          c.workspaceId === workspaceId &&
          (c.userId ?? '') === '' &&
          c.provider === provider &&
          c.integration === integration &&
          c.accountRef === accountRef,
      );
      if (found) {
        Object.assign(found, {
          scopes,
          tokens,
          status: 'active',
          status_reason: null,
          last_error_code: null,
          token_version: found.token_version + 1,
          oauth_app: oauthApp,
          oauth_client_id: oauthClientId,
        });
        return { id: found.id, label: found.label, reconnected: true };
      }
      const id = `conn-${++counter}`;
      connections.set(id, {
        id,
        workspaceId,
        userId: '',
        provider,
        integration,
        label,
        accountRef,
        scopes,
        tokens,
        status: 'active',
        last_error_code: null,
        token_version: 0,
        oauth_app: oauthApp,
        oauth_client_id: oauthClientId,
        created_at: new Date().toISOString(),
      });
      return { id, label, reconnected: false };
    },
    getConnection: async (workspaceId, id) => {
      const c = mine(workspaceId, id);
      return c
        ? {
            ...structuredClone(c),
            tokens: c.tokens ? structuredClone(c.tokens) : null,
          }
        : null;
    },
    listConnections: async (workspaceId, { userId } = {}) =>
      [...connections.values()]
        .filter(
          (c) =>
            c.workspaceId === workspaceId &&
            (userId === undefined || (c.userId ?? '') === userId),
        )
        .map(view),
    getConnectionSummary: async (workspaceId, id) => {
      const c = mine(workspaceId, id);
      return c ? view(c) : null;
    },
    createPendingConnection: async ({
      workspaceId,
      userId,
      provider,
      integration,
      requestedLabel,
      expiresAt,
      oauthApp = null,
      oauthClientId = null,
    }) => {
      requireIntegration(integration);
      const id = `conn-${++counter}`;
      connections.set(id, {
        id,
        workspaceId,
        userId,
        provider,
        integration,
        label: null,
        requestedLabel,
        accountRef: null,
        scopes: [],
        tokens: null,
        status: 'pending',
        status_reason: null,
        expires_at: expiresAt,
        last_error_code: null,
        token_version: 0,
        oauth_app: oauthApp,
        oauth_client_id: oauthClientId,
        created_at: new Date().toISOString(),
      });
      return { id };
    },
    pruneStaleConnections: async (workspaceId, before) => {
      let n = 0;
      for (const c of [...connections.values()])
        if (
          c.workspaceId === workspaceId &&
          ['pending', 'failed'].includes(c.status) &&
          c.created_at < before
        ) {
          connections.delete(c.id);
          n += 1;
        }
      return n;
    },
    activateConnection: async ({
      workspaceId,
      connectionId,
      accountRef,
      scopes,
      tokens,
      label,
    }) => {
      if (!mine(workspaceId, connectionId)) return null;
      Object.assign(mine(workspaceId, connectionId), {
        status: 'active',
        status_reason: null,
        expires_at: null,
        last_error_code: null,
        label,
        accountRef,
        scopes,
        tokens,
      });
      return { id: connectionId, label, reconnected: false };
    },
    failConnection: async (workspaceId, id, reason) => {
      Object.assign(mine(workspaceId, id), {
        status: 'failed',
        status_reason: reason,
        expires_at: null,
      });
    },
    chooseLabel: async ({
      workspaceId,
      userId,
      provider,
      integration,
      base,
    }) => {
      const taken = new Set(
        [...connections.values()]
          .filter(
            (c) =>
              c.workspaceId === workspaceId &&
              (c.userId ?? '') === userId &&
              c.provider === provider &&
              c.integration === integration,
          )
          .map((c) => c.label),
      );
      let chosen = base;
      for (let n = 2; taken.has(chosen); n += 1) chosen = `${base} ${n}`;
      return chosen;
    },
    findConnectionByAccount: async ({
      workspaceId,
      userId,
      provider,
      integration,
      accountRef,
    }) => {
      const c = [...connections.values()].find(
        (o) =>
          o.workspaceId === workspaceId &&
          (o.userId ?? '') === userId &&
          o.provider === provider &&
          o.integration === integration &&
          o.accountRef === accountRef,
      );
      return c ? { id: c.id, label: c.label } : null;
    },
    countAccountCopies: async ({ provider, accountRef, exceptId }) =>
      [...connections.values()].filter(
        (c) =>
          c.id !== exceptId &&
          c.provider === provider &&
          c.accountRef === accountRef &&
          ['active', 'needs_reauth'].includes(c.status),
      ).length,
    saveRefreshedTokens: async (workspaceId, id, version, tokens) => {
      const c = connections.get(id);
      if (!c || c.workspaceId !== workspaceId || c.token_version !== version)
        return false;
      Object.assign(c, { tokens, status: 'active', last_error_code: null });
      c.token_version += 1;
      return true;
    },
    markConnection: async (workspaceId, id, status, code, version) => {
      const c = connections.get(id);
      if (!c || c.status === status) return false;
      if (version !== undefined && c.token_version !== version) return false;
      Object.assign(c, { status, last_error_code: code });
      return true;
    },
    // Every webhook event a test would deliver (the real store enqueues only for a matching enabled subscription).
    webhooks: [],
    enqueueWebhookEvent: async ({ workspaceId, type, payload }) => {
      store.webhooks.push({ workspaceId, type, payload });
      return `msg_${store.webhooks.length}`;
    },
    recordAuditEvent: async (event) => {
      audit.push(event);
    },
    maxConnections,
    getWorkspace: async (id) => ({ id }),
    countConnections: async (workspaceId) =>
      [...connections.values()].filter(
        (c) =>
          c.workspaceId === workspaceId &&
          ['active', 'needs_reauth'].includes(c.status),
      ).length,
  };
  return store;
}

// handlers: [(url, init) => Response | Error]. Each call consumes the next handler (the last one repeats). `calls` records every request.
export function scriptedFetcher(...handlers) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const handler = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    const result = await handler(String(url), init);
    if (result instanceof Error) throw result;
    return result;
  };
  fetcher.calls = calls;
  return fetcher;
}
export const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

// Checks a tool result against its declared outputSchema the way a validating MCP client would: types of the declared properties only.
const typeOk = (schema, value) =>
  [schema.type]
    .flat()
    .some((type) =>
      type === 'null'
        ? value === null
        : type === 'integer'
          ? Number.isInteger(value)
          : type === 'array'
            ? Array.isArray(value)
            : type === 'object'
              ? value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value)
              : typeof value === type,
    );
export function assertMatchesSchema(schema, value, path = 'result') {
  if (!typeOk(schema, value))
    throw new Error(
      `${path} is ${JSON.stringify(value)}, schema says ${JSON.stringify(schema.type)}`,
    );
  for (const [key, property] of Object.entries(schema.properties ?? {}))
    if (value?.[key] !== undefined)
      assertMatchesSchema(property, value[key], `${path}.${key}`);
  if (schema.items && Array.isArray(value))
    value.forEach((item, index) =>
      assertMatchesSchema(schema.items, item, `${path}[${index}]`),
    );
}
