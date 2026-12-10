import {
  approvable,
  approvalBody,
  approvalOf,
  approverOf,
  expireIfDue,
  instanceApprovalDefault,
} from '../approvals.js';
import { runApproved } from '../app.js';
import { accessOf } from '../idempotency.js';
import { providers, tools, validateProviderSecrets } from '../tools.js';
import { parseScope } from '../scope.js';
import { effectiveRateLimits, minuteOf } from '../rate.js';
import { authorize } from './authorize.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { AdminError } from './errors.js';
import {
  MAX_MONTHLY_LIMIT,
  effectiveLimit,
  nextPeriodStart,
  periodOf,
} from '../quota.js';
import {
  parseEmail,
  parseExpiry,
  parseGroupBy,
  parseId,
  parseLimit,
  parseName,
  parseTime,
  parseUserName,
} from './input.js';
import {
  baseScopesOf,
  isOAuthProvider,
  oauthProviders,
  parseScopes,
} from '../oauth/providers.js';
import { OAuthError } from '../oauth/errors.js';
import {
  connectionTarget,
  integrations,
  isIntegration,
  narrowScopes,
  oauthProviderOf,
} from '../integrations.js';
import { publicIntegrations } from '../catalog.js';
import { mcpServerOf } from '../oauth/targets.js';
import { atConnectionLimit, atMemberLimit } from '../limits.js';
import {
  addingMember,
  admits,
  allowedIntegrations,
  opensWorkspace,
  permits,
} from '../plugins.js';
import {
  disconnectConnection,
  redirectUri,
  startAuthorization,
} from '../oauth/flow.js';
import { DASHBOARD_PATH } from '../dashboard.js';
import { availableTriggers, triggerView } from '../triggers.js';
import {
  MCP_AUTH,
  McpServerError,
  discoverTools,
  parseApiKey,
  parseHeaderName,
  parseHeaderPrefix,
  parseMcpUrl,
  slugBase,
} from '../custom-mcp.js';
import { discoverOAuth, registerClient } from '../custom-mcp-oauth.js';
import {
  CLAIM_MS,
  TEST_EVENT,
  attemptDelivery,
  emitApprovalEvent,
  emitConnectionEvent,
  generateWebhookSecret,
  parseWebhookInput,
} from '../webhooks.js';

const INVITE_DAILY_LIMIT = 50;

// The admin business layer: validation, authorization, orchestration and pagination. It knows nothing about HTTP.
// Every method takes the principal first and authorizes before touching anything. A member principal reaches only the
// methods that call `allow`, and only for its own workspaces.
//   store       the @gorihq/storage store (read queries)
//   createAudit createAudit(actor) -> the audited management wrapper (createAdmin from @gorihq/storage)
// Store failures with a meaning for the caller become AdminErrors; anything else is returned unchanged to be rethrown.
function translateStoreError(error) {
  if (error?.name === 'CredentialUnavailableError')
    return new AdminError(
      'credential_unavailable',
      'Stored credentials cannot be decrypted',
    );
  if (
    error instanceof TypeError &&
    error.message === 'Encryption keys are not configured'
  )
    return new AdminError(
      'credentials_not_configured',
      'Encryption keys are not configured',
    );
  return error;
}
async function translating(operation) {
  try {
    return await operation();
  } catch (error) {
    throw translateStoreError(error);
  }
}

function parseProvider(value) {
  if (typeof value !== 'string' || !Object.hasOwn(providers, value))
    throw new AdminError(
      'invalid_input',
      `Unknown provider; expected one of: ${Object.keys(providers).join(', ')}`,
    );
  return value;
}

function validSecrets(provider, secrets) {
  try {
    return validateProviderSecrets(provider, secrets);
  } catch (error) {
    throw new AdminError('invalid_input', error.message);
  }
}
const credentialView = ({ id, provider, label, created_at, updated_at }) => ({
  id,
  provider,
  label,
  created_at,
  updated_at,
});
async function labelled(save) {
  try {
    return await save();
  } catch (error) {
    if (error instanceof TypeError && error.message === 'Label already used')
      throw new AdminError(
        'label_taken',
        'Another connection already has that label',
      );
    throw error;
  }
}

function parseOAuthProvider(value) {
  if (!isOAuthProvider(value))
    throw new AdminError(
      'invalid_input',
      `Unknown provider; expected one of: ${Object.keys(oauthProviders).join(', ')}`,
    );
  return value;
}
// A short string field: trimmed, 1..max characters, no control characters. The message names the field, never the value.
function parseText(value, field, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max || /[\u0000-\u001f\u007f]/.test(text))
    throw new AdminError(
      'invalid_input',
      `${field} must be a string of 1 to ${max} characters`,
    );
  return text;
}

// Fixed text per reason: a remote server's own answer is never shown.
const MCP_FAILURES = {
  unreachable: 'The MCP server could not be reached or did not answer in time',
  unauthorized: 'The MCP server refused the credentials (401 or 403)',
  rejected: 'The MCP server answered with an error',
  invalid_response:
    'The URL did not answer as an MCP server over Streamable HTTP',
  oauth_unsupported:
    'The MCP server does not offer OAuth with dynamic client registration and S256 PKCE on public https endpoints',
};
const MCP_FIELDS = [
  'name',
  'url',
  'auth',
  'api_key',
  'header_name',
  'header_prefix',
];

// A custom MCP server's settings from a request body, over `existing` (the stored server with its key) on an update.
// An API key server takes `header_name` (default Authorization) and `header_prefix` (default Bearer; "" sends the key alone).
// Returns the store input plus `callKey`, the key to discover tools with. `apiKey` undefined keeps the stored key, null removes it.
function parseMcpServerInput(input, existing) {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new AdminError('invalid_input', 'Body must be a JSON object');
  const extra = Object.keys(input).find((key) => !MCP_FIELDS.includes(key));
  if (extra)
    throw new AdminError(
      'invalid_input',
      `Unknown field; expected: ${MCP_FIELDS.join(', ')}`,
    );
  try {
    const name =
      input.name === undefined && existing
        ? existing.name
        : parseName(input.name);
    const url =
      input.url === undefined && existing
        ? existing.url
        : parseMcpUrl(input.url);
    const auth = input.auth ?? existing?.auth ?? 'none';
    if (!MCP_AUTH.includes(auth))
      throw new RangeError(`auth must be one of: ${MCP_AUTH.join(', ')}`);
    if (auth !== 'api_key') {
      if (
        input.api_key !== undefined ||
        input.header_name !== undefined ||
        input.header_prefix !== undefined
      )
        throw new RangeError(
          'api_key, header_name and header_prefix need auth api_key',
        );
      // Any stored secret goes; a DCR server then stores its registered client's secret instead (see saveInput).
      return {
        name,
        url,
        auth,
        headerName: null,
        headerPrefix: null,
        apiKey: existing?.apiKey ? null : undefined,
        callKey: undefined,
      };
    }
    const headerName = parseHeaderName(
      input.header_name ?? existing?.headerName ?? 'Authorization',
    );
    const headerPrefix = parseHeaderPrefix(
      input.header_prefix ?? existing?.headerPrefix ?? 'Bearer',
    );
    // A client secret left from DCR is not an API key: one must be entered.
    const storedKey =
      existing?.auth === 'api_key' ? existing.apiKey : undefined;
    if (input.api_key === undefined && !storedKey)
      throw new RangeError('api_key is required with auth api_key');
    const apiKey =
      input.api_key === undefined ? undefined : parseApiKey(input.api_key);
    return {
      name,
      url,
      auth,
      headerName,
      headerPrefix,
      apiKey,
      callKey: apiKey ?? storedKey,
    };
  } catch (error) {
    if (error instanceof RangeError)
      throw new AdminError('invalid_input', error.message);
    throw error;
  }
}

// 'operator' selects operator rows (null); a missing value selects every workspace; anything else is a workspace id.
const workspaceFilter = (value) =>
  value === undefined
    ? undefined
    : value === 'operator'
      ? null
      : parseId(value);

// `catalog` is the tool list the approval policy covers; tests pass a fixture with write tools.
export function createAdminService({
  store,
  createAudit,
  env = {},
  fetcher = fetch,
  catalog = tools,
}) {
  const audit = (principal) => createAudit(principal.actor);

  // A member is checked for access first, before any input is read, so another workspace and a missing one give the same 404.
  // Access: a workspace member, or someone a plugin opens it to (plugins.js `openWorkspace`); a plugin may still refuse the action (`permits`).
  async function allow(principal, action, workspaceId) {
    if (principal?.kind !== 'member') return authorize(principal, action);
    if (typeof workspaceId !== 'string' || !workspaceId)
      throw new AdminError('workspace_not_found', 'Workspace not found');
    if (
      !(await store.isMember(workspaceId, principal.userId)) &&
      !(await opensWorkspace(principal, workspaceId, store))
    ) {
      throw new AdminError('workspace_not_found', 'Workspace not found');
    }
    authorize(principal, action, { workspaceId });
    if (!(await permits(principal, action, workspaceId, store)))
      throw new AdminError('forbidden', 'Not allowed to perform this action');
  }

  // Member approvals (#77) are for signed-in members only: the admin key could belong to an agent. Returns the workspace's key labels.
  async function approvalAccess(principal, action, workspaceId) {
    await allow(principal, action, workspaceId);
    if (principal.kind !== 'member')
      throw new AdminError(
        'forbidden',
        'Only signed-in members may approve writes',
      );
    const labels = new Map(
      (await store.listProviderCredentials(workspaceId)).map((row) => [
        row.id,
        row.label,
      ]),
    );
    return { labels };
  }
  // A member approval of this workspace; an owner's (#21) or another workspace's id is not found.
  async function memberApproval(workspaceId, approvalId) {
    const row =
      typeof approvalId === 'string'
        ? await store.getApproval(workspaceId, approvalId)
        : null;
    if (!row || row.approver !== 'members')
      throw new AdminError('approval_not_found', 'Approval not found');
    return row;
  }
  const approvalView = (row, labels) => ({
    ...approvalBody(row),
    tool_title:
      catalog.find((tool) => tool.id === row.toolId)?.title ?? row.toolId,
    connection_id: row.connectionId,
    connection_label:
      row.connectionId === 'platform'
        ? null
        : (labels.get(row.connectionId) ?? null),
    created_at: row.createdAt,
    decided_by: row.decidedBy,
  });

  // Null without GORI_PUBLIC_URL, so members still list; createInvite refuses before then.
  const dashboardUrl = (hash) =>
    env.GORI_PUBLIC_URL
      ? `${new URL(env.GORI_PUBLIC_URL).origin}${DASHBOARD_PATH}/#/${hash}`
      : null;
  const inviteUrl = (token) => dashboardUrl(`invite/${token}`);
  const requirePublicUrl = () => {
    if (!env.GORI_PUBLIC_URL)
      throw new AdminError(
        'public_url_not_configured',
        'GORI_PUBLIC_URL is not set, so an invite link cannot be built',
      );
  };

  const enabled = async (workspace, id) =>
    (await allowedIntegrations(store, workspace.id)).includes(id);
  async function requireMcpEnabled(workspaceId) {
    const workspace = await requireWorkspace(workspaceId);
    if (!(await enabled(workspace, 'mcp')))
      throw new AdminError(
        'integration_not_enabled',
        'mcp is not enabled for this workspace',
      );
    return workspace;
  }

  async function requireWorkspace(id) {
    const workspace = await store.getWorkspace(parseId(id));
    if (!workspace) throw new AdminError('not_found', 'Workspace not found');
    return workspace;
  }

  // Each provider's per-minute limit (GORI_RATE_LIMITS, else 60; 0 is off), where it comes from, and this workspace's calls this minute.
  const rateLimitsOf = async (row) => {
    const used = await store.getRateUsage(row.id, minuteOf());
    return Object.fromEntries(
      Object.entries(effectiveRateLimits(env)).map(
        ([provider, { limit, source }]) => [
          provider,
          { limit, used: used[provider] ?? 0, source },
        ],
      ),
    );
  };
  // A plugin may refuse a new person (plugins.js `admit`); refused before anything is written.
  async function requireMemberRoom(workspace, email) {
    if (await translating(() => atMemberLimit(store, workspace, email))) {
      throw new AdminError(
        'member_limit_reached',
        'This workspace has reached its people limit',
      );
    }
  }
  // A plugin may refuse a new workspace (plugins.js `admit`).
  async function requireWorkspaceRoom(details) {
    if (!(await admits('workspace', details, store)))
      throw new AdminError(
        'workspace_limit_reached',
        'No more workspaces may be created here',
      );
  }
  // This month's allowance for a workspace row: the effective limit, where it comes from, and what is used and left.
  const quotaView = ({ limit, source }, period, used) => ({
    limit,
    source,
    period,
    used,
    remaining: limit === null ? null : Math.max(0, limit - used),
    resets_at: nextPeriodStart().toISOString(),
  });
  async function quotaOf(workspace) {
    const period = periodOf();
    return quotaView(
      effectiveLimit(workspace.monthly_call_limit, env),
      period,
      await translating(() => store.getCallUsage(workspace.id, period)),
    );
  }

  // Every built-in provider with its configured state. Never includes the client secret.
  const oauthProviderViews = (rows) =>
    Object.entries(oauthProviders).map(([id, definition]) => {
      const row = rows.find((entry) => entry.provider === id);
      return {
        id,
        title: definition.title,
        configured: Boolean(row),
        enabled: row?.enabled ?? false,
        client_id: row?.client_id ?? null,
        scopes: row ? [...row.scopes] : [],
        allowed_scopes: [...definition.allowedScopes],
        base_scopes: [...baseScopesOf(id)],
        redirect_uri: redirectUri(env),
      };
    });

  const workspaceOAuthAppViews = (rows) =>
    Object.entries(oauthProviders).map(([id, definition]) => {
      const row = rows.find((entry) => entry.provider === id);
      return {
        id,
        title: definition.title,
        configured: Boolean(row),
        client_id: row?.client_id ?? null,
        scopes: row ? [...row.scopes] : [],
        allowed_scopes: [...definition.allowedScopes],
        base_scopes: [...baseScopesOf(id)],
        redirect_uri: redirectUri(env),
        connections: row?.connections ?? 0,
      };
    });

  const range = ({ since, until }) => ({
    since: parseTime(since),
    until: parseTime(until),
  });
  const compact = (object) =>
    Object.fromEntries(
      Object.entries(object).filter(([, value]) => value !== undefined),
    );

  // A cursor for a workspace-filtered list is bound to that filter value; an unfiltered list's stays unbound.
  const bound = (kind, workspace) =>
    workspace === undefined ? kind : `${kind}:${workspace ?? 'operator'}`;

  // Fetches one row more than asked for to learn whether another page exists.
  async function page(kind, read, limit, column, cursor) {
    const rows = await translating(() =>
      read({ limit: limit + 1, cursor: decodeCursor(cursor, kind) }),
    );
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      next_cursor:
        rows.length > limit
          ? encodeCursor({ t: last[column], id: last.id }, kind)
          : null,
    };
  }

  function requireIntegration(id) {
    if (!isIntegration(id))
      throw new AdminError('not_found', 'Integration not found');
    return integrations[id];
  }
  // What a workspace's call to each integration would use: allowed or not, its stored key choice, and which key ('own',
  // 'platform', 'none'). For OAuth integrations the "key" is the app a new connection would use: the workspace's own or the Gori app.
  // Only whether keys and apps exist is read, never their values.
  // Whether an OAuth app serves an integration: it grants a scope one of the integration's tools needs (Google's app without
  // youtube.readonly does not serve YouTube). A tool with no connection scope (Naver's) is served by any app of its provider.
  const servesIntegration = (app, id) =>
    Boolean(app) &&
    tools.some(
      (tool) =>
        tool.provider === id &&
        (tool.connection?.scope === undefined ||
          [tool.connection.scope]
            .flat()
            .every((item) => app.scopes?.includes(item))),
    );

  async function workspaceIntegrations(row) {
    const [allowed, choices, ownKeys, platform, ownApps, goriApps] =
      await Promise.all([
        allowedIntegrations(store, row.id),
        store.listWorkspaceIntegrations(row.id),
        store.listProviderCredentials(row.id),
        store.listIntegrations(),
        store.listWorkspaceOAuthApps(row.id),
        store.listOAuthProviders(),
      ]);
    return Object.entries(integrations).map(([id, { kind }]) => {
      // An integration that borrows an OAuth provider (YouTube) follows that provider's app choice and apps.
      const oauthProvider = oauthProviderOf(id);
      const keySource =
        choices.find((choice) => choice.provider === (oauthProvider ?? id))
          ?.key_source ?? null;
      const hasOwn =
        kind === 'oauth'
          ? ownApps.some((app) => app.provider === oauthProvider)
          : ownKeys.some((key) => key.provider === id);
      const hasPlatform =
        kind === 'oauth'
          ? goriApps.some(
              (app) =>
                app.provider === oauthProvider &&
                app.enabled &&
                servesIntegration(app, id),
            )
          : platform.some(
              (entry) => entry.provider === id && entry.platform_configured,
            );
      const uses =
        keySource === 'platform'
          ? hasPlatform
            ? 'platform'
            : 'none'
          : hasOwn
            ? 'own'
            : keySource === 'own' || !hasPlatform
              ? 'none'
              : 'platform';
      // Custom MCP servers carry their own authentication: there is no key to choose.
      if (kind === 'custom_mcp')
        return {
          id,
          kind,
          allowed: allowed.includes(id),
          key_source: null,
          uses: null,
        };
      // platform_available: the operator has set the platform key, or a Gori app that serves this integration.
      return {
        id,
        kind,
        ...(oauthProvider ? { oauth_provider: oauthProvider } : {}),
        allowed: allowed.includes(id),
        key_source: keySource,
        uses,
        platform_available: hasPlatform,
      };
    });
  }
  // `access` is the startup config's (gori.config.js): 'public' or 'private'. It is not set here.
  async function integrationView(id) {
    const { kind } = integrations[id];
    const row = (await store.listIntegrations()).find(
      (entry) => entry.provider === id,
    );
    // An OAuth integration is configured when its provider's app grants a scope one of its tools needs: Google's app without
    // youtube.readonly leaves YouTube unconfigured. `oauth_provider` names the app it borrows (YouTube: google).
    const oauthProvider = oauthProviderOf(id);
    const app = oauthProvider
      ? (await translating(() => store.listOAuthProviders())).find(
          (entry) => entry.provider === oauthProvider,
        )
      : null;
    const platformConfigured =
      kind === 'oauth'
        ? servesIntegration(app, id)
        : Boolean(row?.platform_configured);
    return {
      id,
      kind,
      ...(oauthProvider && oauthProvider !== id
        ? { oauth_provider: oauthProvider }
        : {}),
      access: publicIntegrations.includes(id) ? 'public' : 'private',
      platform_configured: platformConfigured,
    };
  }

  // What the dashboard shows of a server: never its key. Tool IDs are what agents call.
  const mcpServerView = (row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    url: row.url,
    auth: row.auth,
    header_name: row.header_name,
    header_prefix: row.header_prefix,
    has_key: row.has_key,
    ...(row.auth === 'dcr_oauth'
      ? { provider: `mcp:${row.id}`, oauth_client_id: row.oauth_client_id }
      : {}),
    tools: row.tools.map((tool) => ({
      id: `mcp.${row.slug}.${tool.name}`,
      name: tool.name,
      title: tool.title,
      description: tool.description,
    })),
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
  // Connects to the server and lists its tools; a failure is a fixed message, never the server's answer.
  // A DCR OAuth server instead has its sign-in discovered and Gori registered as a client: its tools need a connected account's token,
  // so they are listed when the first account connects. Returns { tools, skipped, oauth?, clientSecret? }.
  async function discover(settings, slug) {
    try {
      if (settings.auth === 'dcr_oauth') {
        const redirect = redirectUri(env);
        if (!redirect)
          throw new AdminError(
            'oauth_not_configured',
            'GORI_PUBLIC_URL must be set before adding a DCR OAuth server',
          );
        const found = await discoverOAuth(settings.url, fetcher);
        const { clientSecret, ...client } = await registerClient(
          found,
          redirect,
          fetcher,
        );
        const { registrationEndpoint, authMethods, ...endpoints } = found;
        return {
          tools: [],
          skipped: 0,
          oauth: { ...endpoints, ...client },
          clientSecret,
        };
      }
      return await discoverTools(
        {
          url: settings.url,
          auth: settings.auth,
          headerName: settings.headerName,
          headerPrefix: settings.headerPrefix,
          apiKey: settings.callKey,
        },
        slug,
        fetcher,
      );
    } catch (error) {
      if (error instanceof McpServerError)
        throw new AdminError(
          'mcp_server_unavailable',
          MCP_FAILURES[error.reason],
        );
      throw error;
    }
  }
  // The store input for a discovered server: a DCR server's client secret goes where an API key server keeps its key (null for a public client).
  const saveInput = (settings, found) => {
    const { callKey, ...save } = settings;
    return settings.auth === 'dcr_oauth'
      ? {
          ...save,
          apiKey: found.clientSecret ?? null,
          oauth: found.oauth,
          tools: found.tools,
        }
      : { ...save, tools: found.tools };
  };
  async function savingMcpServer(operation) {
    try {
      return await translating(operation);
    } catch (error) {
      if (error instanceof TypeError && error.message === 'Name already used')
        throw new AdminError(
          'name_taken',
          'Another MCP server in this workspace has that name',
        );
      throw error;
    }
  }
  const findMcpServer = async (workspaceId, serverId) =>
    (await translating(() => store.listCustomMcpServers(workspaceId))).find(
      (row) => row.id === serverId,
    );

  return {
    async me(principal) {
      authorize(principal, 'me.read');
      return {
        kind: principal.kind,
        actor: principal.actor,
        role: principal.role,
      };
    },

    async listProviders(principal) {
      authorize(principal, 'provider.read');
      return Object.entries(providers).map(([id, { fields }]) => ({
        id,
        fields: [...fields],
      }));
    },

    // The catalog for choosing a key's scope and for an integration's page (GET /v1/tools needs a workspace key).
    async listTools(principal) {
      authorize(principal, 'provider.read');
      // `scope`: the permissions a tool needs, so the dashboard can name the tools each permission unlocks.
      return tools.map(
        ({
          id,
          provider,
          title,
          summary,
          description,
          inputSchema,
          connection,
        }) => ({
          id,
          provider,
          title,
          summary,
          description,
          inputSchema,
          ...(connection?.scope ? { scope: [connection.scope].flat() } : {}),
        }),
      );
    },

    async listWorkspaces(principal, { limit, cursor } = {}) {
      authorize(principal, 'workspace.read');
      return page(
        'workspaces',
        (options) => store.listWorkspaces(options),
        parseLimit(limit),
        'created_at',
        cursor,
      );
    },

    async createWorkspace(principal, input) {
      authorize(principal, 'workspace.create');
      const name = parseName(input?.name);
      await requireWorkspaceRoom({});
      return audit(principal).createWorkspace(name);
    },

    async getWorkspace(principal, id) {
      authorize(principal, 'workspace.read');
      const row = await requireWorkspace(id);
      const { id: workspaceId, name, created_at } = row;
      return {
        id: workspaceId,
        name,
        created_at,
        quota: await quotaOf(row),
        rate_limits: await rateLimitsOf(row),
        integrations: await workspaceIntegrations(row),
      };
    },

    // The member's overview: only the integrations the workspace may use.
    async memberWorkspace(principal, id) {
      await allow(principal, 'workspace.read', id);
      const row = await requireWorkspace(id);
      return {
        id: row.id,
        name: row.name,
        quota: await quotaOf(row),
        rate_limits: await rateLimitsOf(row),
        integrations: (await workspaceIntegrations(row)).filter(
          (entry) => entry.allowed,
        ),
      };
    },

    // `monthly_call_limit` is an integer >= 0 (0 refuses every call) or null to inherit GORI_DEFAULT_MONTHLY_CALLS.
    async setQuota(principal, id, input) {
      authorize(principal, 'quota.set');
      const value =
        input !== null && typeof input === 'object' && !Array.isArray(input)
          ? input.monthly_call_limit
          : undefined;
      if (
        value !== null &&
        !(Number.isInteger(value) && value >= 0 && value <= MAX_MONTHLY_LIMIT)
      )
        throw new AdminError(
          'invalid_input',
          `monthly_call_limit must be an integer from 0 to ${MAX_MONTHLY_LIMIT}, or null`,
        );
      const workspace = await requireWorkspace(id);
      await translating(() =>
        audit(principal).setMonthlyCallLimit(workspace.id, value),
      );
      return quotaOf({ ...workspace, monthly_call_limit: value });
    },

    async listApiKeys(principal, workspaceId) {
      await allow(principal, 'api_key.read', workspaceId);
      await requireWorkspace(workspaceId);
      return store.listApiKeys(workspaceId);
    },

    // The token is in this result only; it is never stored in readable form and never listed.
    async createApiKey(principal, workspaceId, input) {
      await allow(principal, 'api_key.create', workspaceId);
      const name = parseName(input?.name);
      let scope;
      try {
        scope = parseScope(input?.scope);
      } catch (error) {
        throw new AdminError('invalid_input', error.message);
      }
      const expiresAt = parseExpiry(input?.expires_at);
      await requireWorkspace(workspaceId);
      const { id, created_at, token } = await audit(principal).createApiKey(
        workspaceId,
        name,
        { scope, expiresAt },
      );
      return { id, name, created_at, scope, expires_at: expiresAt, token };
    },

    // A key of another workspace is reported as not found. Revoking twice succeeds without a second audit event.
    async revokeApiKey(principal, workspaceId, keyId) {
      await allow(principal, 'api_key.revoke', workspaceId);
      parseId(keyId);
      await requireWorkspace(workspaceId);
      const find = async () =>
        (await store.listApiKeys(workspaceId)).find((key) => key.id === keyId);
      const key = await find();
      if (!key) throw new AdminError('not_found', 'API key not found');
      if (key.revoked_at) return { id: key.id, revoked_at: key.revoked_at };
      await audit(principal).revokeApiKey(workspaceId, keyId);
      return { id: keyId, revoked_at: (await find()).revoked_at };
    },

    async listCredentials(principal, workspaceId) {
      await allow(principal, 'credential.read', workspaceId);
      await requireWorkspace(workspaceId);
      return translating(() => store.listProviderCredentials(workspaceId));
    },

    // A workspace's own keys are connections: any number per provider, each with a label (#53). Secrets are validated here,
    // saved through the audit wrapper, and never returned or echoed in errors.
    async addCredentials(principal, workspaceId, input) {
      await allow(principal, 'credential.set', workspaceId);
      const body =
        input !== null && typeof input === 'object' && !Array.isArray(input)
          ? input
          : {};
      const provider = parseProvider(body.provider);
      const label = parseName(body.label);
      const secrets = validSecrets(provider, body.secrets);
      await requireWorkspace(workspaceId);
      // Every added key is a new connection (#55); updating one is never refused.
      if (await atConnectionLimit(store, workspaceId))
        throw new AdminError(
          'connection_limit_reached',
          'This workspace has reached its connection limit',
        );
      const row = await labelled(() =>
        translating(() =>
          audit(principal).addProviderCredentials(
            workspaceId,
            provider,
            label,
            secrets,
          ),
        ),
      );
      return credentialView(row);
    },

    // Body { label?, secrets? }: renames the connection, replaces its key, or both.
    async updateCredentials(principal, workspaceId, credentialId, input) {
      await allow(principal, 'credential.set', workspaceId);
      parseId(credentialId);
      const body =
        input !== null && typeof input === 'object' && !Array.isArray(input)
          ? input
          : {};
      if (body.label === undefined && body.secrets === undefined)
        throw new AdminError('invalid_input', 'Give a label, secrets or both');
      const label =
        body.label === undefined ? undefined : parseName(body.label);
      await requireWorkspace(workspaceId);
      const current = (
        await translating(() => store.listProviderCredentials(workspaceId))
      ).find((row) => row.id === credentialId);
      if (!current) throw new AdminError('not_found', 'Connection not found');
      const secrets =
        body.secrets === undefined
          ? undefined
          : validSecrets(current.provider, body.secrets);
      const row = await labelled(() =>
        translating(() =>
          audit(principal).updateProviderCredentials(
            workspaceId,
            credentialId,
            { label, secrets },
          ),
        ),
      );
      if (!row) throw new AdminError('not_found', 'Connection not found');
      return credentialView(row);
    },

    async deleteCredentials(principal, workspaceId, credentialId) {
      await allow(principal, 'credential.delete', workspaceId);
      parseId(credentialId);
      await requireWorkspace(workspaceId);
      const removed = await translating(() =>
        audit(principal).deleteProviderCredentials(workspaceId, credentialId),
      );
      if (!removed) throw new AdminError('not_found', 'Connection not found');
      return { id: credentialId };
    },

    async listIntegrations(principal) {
      authorize(principal, 'integration.read');
      return Promise.all(
        Object.keys(integrations).map((id) => integrationView(id)),
      );
    },

    async getIntegration(principal, id) {
      authorize(principal, 'integration.read');
      requireIntegration(id);
      return integrationView(id);
    },

    // Body { secrets }: validated like a workspace's credentials, stored encrypted, never returned. Only for platform_key integrations.
    async setPlatformKey(principal, id, input) {
      authorize(principal, 'integration.key.set');
      if (requireIntegration(id).kind !== 'platform_key')
        throw new AdminError('invalid_input', `${id} has no platform key`);
      let valid;
      try {
        valid = validateProviderSecrets(id, input?.secrets);
      } catch (error) {
        throw new AdminError('invalid_input', error.message);
      }
      const { updated_at } = await translating(() =>
        audit(principal).setPlatformCredentials(id, valid),
      );
      return { id, platform_configured: true, updated_at };
    },

    async deletePlatformKey(principal, id) {
      authorize(principal, 'integration.key.delete');
      if (requireIntegration(id).kind !== 'platform_key')
        throw new AdminError('invalid_input', `${id} has no platform key`);
      if (
        !(await translating(() =>
          audit(principal).deletePlatformCredentials(id),
        ))
      )
        throw new AdminError('not_found', 'No platform key is stored');
      return { deleted: true };
    },

    // Body { key_source }: 'platform', 'own', or null for automatic (own key if set, else the platform key). For OAuth integrations it picks the app.
    async setWorkspaceIntegration(principal, workspaceId, id, input) {
      await allow(principal, 'workspace.integration.set', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const { kind } = requireIntegration(id);
      const keySource = input?.key_source;
      if (!(
        keySource === null ||
        keySource === 'platform' ||
        keySource === 'own'
      ))
        throw new AdminError(
          'invalid_input',
          'key_source must be platform, own or null',
        );
      if (kind === 'custom_mcp')
        throw new AdminError('invalid_input', `${id} has no key to choose`);
      if (kind === 'own_key_only' && keySource === 'platform')
        throw new AdminError('invalid_input', `${id} has no platform key`);
      // Integrations that borrow an OAuth app share its choice: Gmail and YouTube both set Google's.
      const result = await translating(() =>
        audit(principal).setWorkspaceKeySource(
          workspace.id,
          oauthProviderOf(id) ?? id,
          keySource,
        ),
      );
      return { provider: id, key_source: result.key_source };
    },

    // Rows that cannot be decrypted are listed in `failed`; the call itself still succeeds.
    async rotateCredentials(principal) {
      authorize(principal, 'credential.rotate');
      return translating(() => audit(principal).rotateCredentials());
    },

    // OAuth provider apps. The client secret is write-only: it is validated and stored, never returned, audited or echoed in an error.
    async listOAuthProviders(principal) {
      authorize(principal, 'oauth_provider.read');
      return oauthProviderViews(
        await translating(() => store.listOAuthProviders()),
      );
    },

    // `client_id` is required; `client_secret` is required the first time and optional after (omitted keeps the stored one).
    // `scopes` must be allowed for the provider (the baseline openid and email is always added); omitted keeps the stored scopes. `enabled` is ignored: integration access is the only switch.
    async setOAuthProvider(principal, provider, input) {
      authorize(principal, 'oauth_provider.set');
      parseOAuthProvider(provider);
      if (input === null || typeof input !== 'object' || Array.isArray(input))
        throw new AdminError('invalid_input', 'Body must be a JSON object');
      const clientId = parseText(input.client_id, 'client_id', 200);
      const clientSecret =
        input.client_secret === undefined
          ? undefined
          : parseText(input.client_secret, 'client_secret', 1000);
      const existing = (
        await translating(() => store.listOAuthProviders())
      ).find((row) => row.provider === provider);
      if (clientSecret === undefined && !existing)
        throw new AdminError(
          'invalid_input',
          'client_secret is required the first time a provider is configured',
        );
      let scopes;
      try {
        scopes = parseScopes(provider, input.scopes ?? existing?.scopes ?? []);
      } catch (error) {
        throw new AdminError('invalid_input', error.message);
      }
      await translating(() =>
        audit(principal).setOAuthProvider(provider, {
          clientId,
          clientSecret,
          scopes,
          enabled: true,
        }),
      );
      return oauthProviderViews(
        await translating(() => store.listOAuthProviders()),
      ).find((view) => view.id === provider);
    },

    // A workspace's own OAuth apps, one entry per OAuth provider. `connections` counts the active connections made with the saved app.
    async listWorkspaceOAuthApps(principal, workspaceId) {
      await allow(principal, 'workspace.oauth_app.read', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      return workspaceOAuthAppViews(
        await translating(() => store.listWorkspaceOAuthApps(workspace.id)),
      );
    },

    // Body as the Gori app's: `client_id`, `client_secret` (required the first time, omitted keeps it), `scopes`. A different client id
    // marks the connections made with the old one needs_reauth; the answer's `reconnect` says how many.
    async setWorkspaceOAuthApp(principal, workspaceId, provider, input) {
      await allow(principal, 'workspace.oauth_app.set', workspaceId);
      parseOAuthProvider(provider);
      const workspace = await requireWorkspace(workspaceId);
      if (input === null || typeof input !== 'object' || Array.isArray(input))
        throw new AdminError('invalid_input', 'Body must be a JSON object');
      const clientId = parseText(input.client_id, 'client_id', 200);
      const clientSecret =
        input.client_secret === undefined
          ? undefined
          : parseText(input.client_secret, 'client_secret', 1000);
      const existing = (
        await translating(() => store.listWorkspaceOAuthApps(workspace.id))
      ).find((row) => row.provider === provider);
      if (clientSecret === undefined && !existing)
        throw new AdminError(
          'invalid_input',
          'client_secret is required the first time an app is configured',
        );
      let scopes;
      try {
        scopes = parseScopes(provider, input.scopes ?? existing?.scopes ?? []);
      } catch (error) {
        throw new AdminError('invalid_input', error.message);
      }
      const { reconnect, expired = [] } = await translating(() =>
        audit(principal).setWorkspaceOAuthApp(workspace.id, provider, {
          clientId,
          clientSecret,
          scopes,
        }),
      );
      for (const connectionId of expired)
        await emitConnectionEvent(
          store,
          workspace.id,
          connectionId,
          'connection.expired',
        );
      const view = workspaceOAuthAppViews(
        await translating(() => store.listWorkspaceOAuthApps(workspace.id)),
      ).find((entry) => entry.id === provider);
      return { ...view, reconnect };
    },

    async deleteWorkspaceOAuthApp(principal, workspaceId, provider) {
      await allow(principal, 'workspace.oauth_app.delete', workspaceId);
      parseOAuthProvider(provider);
      const workspace = await requireWorkspace(workspaceId);
      const result = await translating(() =>
        audit(principal).deleteWorkspaceOAuthApp(workspace.id, provider),
      );
      if (!result)
        throw new AdminError(
          'not_found',
          'This workspace has no app for that provider',
        );
      for (const connectionId of result.expired ?? [])
        await emitConnectionEvent(
          store,
          workspace.id,
          connectionId,
          'connection.expired',
        );
      return { provider, reconnect: result.reconnect };
    },

    async deleteOAuthProvider(principal, provider) {
      authorize(principal, 'oauth_provider.delete');
      parseOAuthProvider(provider);
      await translating(() => audit(principal).deleteOAuthProvider(provider));
      return { provider };
    },

    async listConnections(principal, workspaceId) {
      await allow(principal, 'connection.read', workspaceId);
      await requireWorkspace(workspaceId);
      return (await translating(() => store.listConnections(workspaceId))).map(
        ({
          id,
          user_id,
          provider,
          integration,
          label,
          account_ref,
          status,
          status_reason,
          scopes,
          last_error_code,
          expires_at,
          oauth_app,
          approval_signin,
          created_at,
        }) => ({
          id,
          user_id,
          provider,
          integration,
          label,
          account_ref,
          status,
          status_reason,
          scopes,
          last_error_code,
          expires_at,
          oauth_app: oauth_app ?? null,
          approval_signin,
          created_at,
        }),
      );
    },

    // Returns the provider URL the person's browser must visit, and the pending connection that the callback settles.
    async startConnection(principal, workspaceId, input) {
      await allow(principal, 'connection.start', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const body =
        input !== null && typeof input === 'object' && !Array.isArray(input)
          ? input
          : {};
      // Same rule as the public start route: no consent screen for an integration this workspace may not use.
      const integration = connectionTarget(body.provider)?.integration;
      if (
        integration &&
        !(await allowedIntegrations(store, workspace.id)).includes(integration)
      )
        throw new AdminError(
          'integration_not_enabled',
          `${integration} is not enabled for this workspace`,
        );
      try {
        const { authorizeUrl, connectionId, expiresAt } = await translating(
          () =>
            startAuthorization({
              store,
              env,
              workspaceId,
              provider: body.provider,
              scopes: body.scopes,
              label: body.label,
              reconnectId: body.connection_id,
              oauthApp: body.oauth_app,
              source: principal.kind === 'member' ? 'member' : 'dashboard',
            }),
        );
        return {
          authorize_url: authorizeUrl,
          connection_id: connectionId,
          expires_at: expiresAt,
        };
      } catch (error) {
        if (error instanceof OAuthError)
          throw new AdminError(error.code, error.message);
        throw error;
      }
    },

    // Body { label?, scopes? }: renames the connection, narrows its scopes (each already held, at least one of its integration's
    // permissions left; integrations.js narrowScopes), or both. Everything is checked before anything is written.
    async updateConnection(principal, workspaceId, connectionId, input) {
      const body =
        input !== null && typeof input === 'object' && !Array.isArray(input)
          ? input
          : {};
      await allow(principal, 'connection.rename', workspaceId);
      if (body.scopes !== undefined)
        await allow(principal, 'connection.scopes.set', workspaceId);
      parseId(connectionId);
      const keys = Object.keys(body);
      if (
        !keys.length ||
        keys.some((key) => key !== 'label' && key !== 'scopes')
      )
        throw new AdminError('invalid_input', 'Send label, scopes or both');
      const label = 'label' in body ? parseName(body.label) : undefined;
      await requireWorkspace(workspaceId);
      const found = (await store.listConnections(workspaceId)).find(
        (connection) => connection.id === connectionId,
      );
      if (!found) throw new AdminError('not_found', 'Connection not found');
      const scopes =
        'scopes' in body
          ? narrowScopes(found.integration, found.scopes, body.scopes)
          : undefined;
      if (scopes === null)
        throw new AdminError(
          'invalid_input',
          "scopes must be ones the connection holds, with at least one of its integration's permissions",
        );
      try {
        if (label !== undefined)
          await translating(() =>
            audit(principal).renameConnection(workspaceId, connectionId, label),
          );
        if (
          scopes &&
          !(await translating(() =>
            audit(principal).narrowConnectionScopes({
              workspaceId,
              connectionId,
              scopes,
            }),
          ))
        )
          throw new TypeError('Connection not found');
      } catch (error) {
        if (
          error instanceof TypeError &&
          error.message === 'Label already used'
        )
          throw new AdminError(
            'label_taken',
            'Another connection already has that label',
          );
        if (
          error instanceof TypeError &&
          error.message === 'Connection not found'
        )
          throw new AdminError('not_found', 'Connection not found');
        throw error;
      }
      return {
        id: connectionId,
        ...(label !== undefined ? { label } : {}),
        ...(scopes ? { scopes } : {}),
      };
    },

    // Built-in write tools with the workspace's effective approval setting.
    async getToolPolicies(principal, workspaceId) {
      await allow(principal, 'workspace.approval_policy.read', workspaceId);
      await requireWorkspace(workspaceId);
      const stored = await translating(() =>
        store.getToolPolicies(workspaceId),
      );
      const instance = instanceApprovalDefault(env);
      return {
        policies: catalog
          .filter((tool) => accessOf(tool) === 'write')
          .map((tool) => ({
            tool_id: tool.id,
            default: stored['*'] ?? instance ?? tool.approval ?? 'required',
            approval: approvalOf(tool, stored, instance),
            approver: approverOf(tool),
          })),
        workspace_default: stored['*'] ?? null,
        instance_default: instance ?? null,
      };
    },

    // Body { approval }: 'required', 'none', or null to follow the instance default. Stored as the '*' policy row.
    async setApprovalDefault(principal, workspaceId, input) {
      await allow(principal, 'workspace.approval_policy.set', workspaceId);
      await requireWorkspace(workspaceId);
      const approval = input?.approval;
      if (!(
        approval === null ||
        approval === 'required' ||
        approval === 'none'
      ))
        throw new AdminError(
          'invalid_input',
          'approval must be required, none or null',
        );
      await translating(() =>
        audit(principal).setToolPolicy(workspaceId, '*', approval),
      );
      return { approval };
    },

    // Body { approval }: 'required', 'none', or null to follow the tool's default.
    async setToolPolicy(principal, workspaceId, toolId, input) {
      await allow(principal, 'workspace.approval_policy.set', workspaceId);
      await requireWorkspace(workspaceId);
      const approval = input?.approval;
      if (!(
        approval === null ||
        approval === 'required' ||
        approval === 'none'
      ))
        throw new AdminError(
          'invalid_input',
          'approval must be required, none or null',
        );
      const tool = catalog.find(
        (entry) => entry.id === toolId && accessOf(entry) === 'write',
      );
      if (!tool) throw new AdminError('invalid_input', 'Not a write tool');
      if (approval === 'required' && !approvable(tool))
        throw new AdminError('invalid_input', 'This tool cannot be approved');
      await translating(() =>
        audit(principal).setToolPolicy(workspaceId, toolId, approval),
      );
      return { tool_id: toolId, approval };
    },

    // Member approvals (#77): writes on the workspace's saved keys, decided by a signed-in member. The admin key never sees them.
    async listApprovals(
      principal,
      workspaceId,
      { status = 'pending', limit, cursor } = {},
    ) {
      const { labels } = await approvalAccess(
        principal,
        'workspace.approval.read',
        workspaceId,
      );
      if (status !== 'pending' && status !== 'all')
        throw new AdminError(
          'invalid_input',
          "status must be 'pending' or 'all'",
        );
      const max = parseLimit(limit);
      const after = decodeCursor(cursor, 'approvals');
      const rows = await translating(() =>
        store.listApprovals(workspaceId, {
          status: status === 'pending' ? 'pending' : undefined,
          limit: max,
          before: after && { createdAt: after.t, id: after.id },
        }),
      );
      const last = rows.length === max ? rows.at(-1) : null;
      // A pending row past its expiry reads as expired, so it is not pending (the page may then hold fewer than `limit`).
      const shown = rows
        .map((row) => approvalView(row, labels))
        .filter((view) => status === 'all' || view.status === 'pending');
      return {
        approvals: shown,
        next_cursor: last
          ? encodeCursor({ t: last.createdAt, id: last.id }, 'approvals')
          : null,
      };
    },

    // One member approval; its input only while it is pending (settling erases it). Settles an expired one on the way.
    async getApproval(principal, workspaceId, approvalId) {
      const { labels } = await approvalAccess(
        principal,
        'workspace.approval.read',
        workspaceId,
      );
      const row = await memberApproval(workspaceId, approvalId);
      const pending = (await expireIfDue(store, row)) === 'pending';
      const input = pending
        ? await translating(() => store.getApprovalInput(workspaceId, row.id))
        : null;
      return {
        ...approvalView(
          pending ? row : await store.getApproval(workspaceId, row.id),
          labels,
        ),
        ...(input ? { input } : {}),
      };
    },

    // `decision` 'approve' or 'deny'. Only the caller that wins the compare-and-set decides; anyone else gets 409 approval_settled.
    // Approving runs the write at once, on the key the agent's call pinned, with the agent's API key (runApproved in app.js).
    async decideApproval(principal, workspaceId, approvalId, decision) {
      const { labels } = await approvalAccess(
        principal,
        'workspace.approval.decide',
        workspaceId,
      );
      const row = await memberApproval(workspaceId, approvalId);
      const settled = () =>
        new AdminError('approval_settled', 'This approval is already settled');
      if ((await expireIfDue(store, row)) !== 'pending') throw settled();
      const record = async (action) => {
        try {
          await store.recordAuditEvent({
            workspaceId,
            action,
            targetId: row.id,
            actor: principal.actor,
            details: {
              approval_id: row.id,
              tool_id: row.toolId,
              decided_by: principal.userId,
            },
          });
        } catch {
          /* best effort, as other approval audits */
        }
      };
      if (decision === 'deny') {
        if (
          !(await store.settleApproval(workspaceId, row.id, {
            from: 'pending',
            to: 'denied',
            decidedBy: principal.userId,
          }))
        )
          throw settled();
        await record('approval.denied');
        await emitApprovalEvent(store, workspaceId, row.id);
      } else {
        const ran = await runApproved(row, {
          store,
          env,
          fetcher,
          catalog,
          recordExecution: (event) => store.recordExecution(event),
          audit: record,
          decidedBy: principal.userId,
        });
        if (ran.outcome === 'settled') throw settled();
        if (ran.outcome === 'invalid')
          throw new AdminError('approval_not_found', 'Approval not found');
      }
      return approvalView(await store.getApproval(workspaceId, row.id), labels);
    },

    // Body { approval_signin }: 'restricted' or 'quick'. Built-in providers only; a custom MCP server's connection is refused.
    async setConnectionApprovalSignin(
      principal,
      workspaceId,
      connectionId,
      input,
    ) {
      await allow(principal, 'connection.approval_signin.set', workspaceId);
      parseId(connectionId);
      const value = input?.approval_signin;
      if (value !== 'restricted' && value !== 'quick')
        throw new AdminError(
          'invalid_input',
          'approval_signin must be restricted or quick',
        );
      await requireWorkspace(workspaceId);
      const found = (await store.listConnections(workspaceId)).find(
        (connection) => connection.id === connectionId,
      );
      if (!found) throw new AdminError('not_found', 'Connection not found');
      if (mcpServerOf(found.provider))
        throw new AdminError(
          'invalid_input',
          'Custom servers have no approval sign-in',
        );
      await translating(() =>
        audit(principal).setConnectionApprovalSignin(
          workspaceId,
          connectionId,
          value,
        ),
      );
      return { id: connectionId, approval_signin: value };
    },

    // A workspace's own remote MCP servers (#51). Saving one connects to it and caches its tools, so a server that does not
    // answer as MCP is refused before anything is stored. `skipped` counts tools whose names Gori cannot offer.
    // Members manage them too. Adding or changing one needs the mcp integration enabled for the workspace; listing and removing never do.
    async listMcpServers(principal, workspaceId) {
      await allow(principal, 'workspace.mcp_server.read', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      return (
        await translating(() => store.listCustomMcpServers(workspace.id))
      ).map(mcpServerView);
    },

    async createMcpServer(principal, workspaceId, input) {
      await allow(principal, 'workspace.mcp_server.set', workspaceId);
      const workspace = await requireMcpEnabled(workspaceId);
      const settings = parseMcpServerInput(input, null);
      const existing = await translating(() =>
        store.listCustomMcpServers(workspace.id),
      );
      if (existing.some((row) => row.name === settings.name))
        throw new AdminError(
          'name_taken',
          'Another MCP server in this workspace has that name',
        );
      // The slug is chosen before discovery, which checks tool name lengths with it; the store adds a number only if a concurrent save took it.
      const base = slugBase(settings.name);
      let slug = base;
      for (let n = 2; existing.some((row) => row.slug === slug); n += 1)
        slug = `${base}${n}`;
      const found = await discover(settings, slug);
      const { id } = await savingMcpServer(() =>
        audit(principal).createCustomMcpServer(workspace.id, {
          ...saveInput(settings, found),
          slugBase: slug,
        }),
      );
      return {
        ...mcpServerView(await findMcpServer(workspace.id, id)),
        skipped: found.skipped,
      };
    },

    // Every field is optional; an empty body reconnects and refreshes the tools.
    async updateMcpServer(principal, workspaceId, serverId, input) {
      await allow(principal, 'workspace.mcp_server.set', workspaceId);
      parseId(serverId);
      const workspace = await requireMcpEnabled(workspaceId);
      const existing = await translating(() =>
        store.getCustomMcpServer(workspace.id, serverId),
      );
      if (!existing) throw new AdminError('not_found', 'MCP server not found');
      const settings = parseMcpServerInput(input, existing);
      // A DCR server with the same URL keeps its registration, tools and connections (a rename); a new URL registers again, and its
      // connections, made with the old client, need reconnecting.
      const kept =
        settings.auth === 'dcr_oauth' &&
        existing.auth === 'dcr_oauth' &&
        settings.url === existing.url &&
        existing.oauth;
      const found = kept
        ? {
            tools: existing.tools,
            skipped: 0,
            oauth: existing.oauth,
            clientSecret: existing.apiKey,
          }
        : await discover(settings, existing.slug);
      // Registering again lists no tools (that needs a token): the cached ones stay, so a call answers connection_expired, not unknown_tool,
      // until an account reconnects and refreshes them.
      if (!kept && settings.auth === 'dcr_oauth') found.tools = existing.tools;
      const save = saveInput(settings, found);
      // Unchanged, the stored secret is kept rather than written again.
      if (kept) delete save.apiKey;
      const result = await savingMcpServer(() =>
        audit(principal).updateCustomMcpServer(workspace.id, serverId, save),
      );
      if (!result) throw new AdminError('not_found', 'MCP server not found');
      return {
        ...mcpServerView(await findMcpServer(workspace.id, serverId)),
        skipped: found.skipped,
      };
    },

    async deleteMcpServer(principal, workspaceId, serverId) {
      await allow(principal, 'workspace.mcp_server.delete', workspaceId);
      parseId(serverId);
      const workspace = await requireWorkspace(workspaceId);
      if (
        !(await translating(() =>
          audit(principal).deleteCustomMcpServer(workspace.id, serverId),
        ))
      )
        throw new AdminError('not_found', 'MCP server not found');
      return { id: serverId };
    },

    // The workspace's webhook (#37). The secret is returned only by create and rotate.
    async getWebhook(principal, workspaceId) {
      await allow(principal, 'webhook.read', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const subscription = await translating(() =>
        store.getWebhookSubscription(workspace.id),
      );
      if (!subscription)
        throw new AdminError(
          'webhook_not_found',
          'This workspace has no webhook',
        );
      return subscription;
    },

    // Every trigger instance of the workspace, for every end user (#13), with the triggers it may use.
    async listTriggers(principal, workspaceId) {
      await allow(principal, 'trigger.read', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const instances = await translating(() =>
        store.listTriggerInstances(workspace.id),
      );
      return {
        triggers: availableTriggers(
          await allowedIntegrations(store, workspace.id),
        ),
        instances: instances.map(triggerView),
      };
    },

    // Body: { enabled }. Enabling takes a new baseline; a disable made here has the reason `disabled_by_user`.
    async setTriggerStatus(principal, workspaceId, instanceId, input) {
      await allow(principal, 'trigger.set', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const { enabled, ...rest } = input ?? {};
      if (typeof enabled !== 'boolean' || Object.keys(rest).length > 0)
        throw new AdminError('invalid_input', 'enabled must be true or false');
      const found =
        typeof instanceId === 'string' &&
        (await translating(() =>
          store.getTriggerInstance(workspace.id, instanceId),
        ));
      if (!found)
        throw new AdminError(
          'trigger_instance_not_found',
          'Trigger instance not found',
        );
      await translating(() =>
        audit(principal).setTriggerInstanceStatus(
          workspace.id,
          found.id,
          enabled ? 'enabled' : 'disabled',
          enabled ? null : 'disabled_by_user',
        ),
      );
      return triggerView(
        await translating(() =>
          store.getTriggerInstance(workspace.id, found.id),
        ),
      );
    },

    // Body: `url`, `events`, optional `enabled` (default true, or the current value on an update).
    async setWebhook(principal, workspaceId, input) {
      await allow(principal, 'webhook.set', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const existing = await translating(() =>
        store.getWebhookSubscription(workspace.id),
      );
      let parsed;
      try {
        parsed = parseWebhookInput(input, existing);
      } catch (error) {
        if (error instanceof RangeError)
          throw new AdminError('invalid_input', error.message);
        throw error;
      }
      const secret = generateWebhookSecret();
      const { subscription, created } = await translating(() =>
        audit(principal).setWebhookSubscription(workspace.id, {
          ...parsed,
          secret,
        }),
      );
      return created ? { ...subscription, secret } : subscription;
    },

    async rotateWebhookSecret(principal, workspaceId) {
      await allow(principal, 'webhook.rotate', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      const secret = generateWebhookSecret();
      if (
        !(await translating(() =>
          audit(principal).rotateWebhookSecret(workspace.id, secret),
        ))
      )
        throw new AdminError(
          'webhook_not_found',
          'This workspace has no webhook',
        );
      return { secret };
    },

    async deleteWebhook(principal, workspaceId) {
      await allow(principal, 'webhook.delete', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      if (
        !(await translating(() =>
          audit(principal).deleteWebhookSubscription(workspace.id),
        ))
      )
        throw new AdminError(
          'webhook_not_found',
          'This workspace has no webhook',
        );
    },

    // Enqueues a webhook.test delivery and attempts it at once (claimed like any other, so the background job never sends it twice).
    async testWebhook(principal, workspaceId) {
      await allow(principal, 'webhook.test', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      return translating(async () => {
        const deliveryId = await store.enqueueWebhookEvent({
          workspaceId: workspace.id,
          type: TEST_EVENT,
          payload: {
            type: TEST_EVENT,
            timestamp: new Date().toISOString(),
            data: { workspace_id: workspace.id },
          },
        });
        if (!deliveryId)
          throw new AdminError(
            'webhook_not_found',
            'This workspace has no webhook',
          );
        // Read after the enqueue: the row is due from the store's own clock, so an earlier time would miss it.
        const now = Date.now();
        const [row] = await store.claimWebhookDeliveries({
          nowIso: new Date(now).toISOString(),
          untilIso: new Date(now + CLAIM_MS).toISOString(),
          deliveryId,
        });
        if (row) await attemptDelivery({ store, row, fetcher, now });
        const delivery = await store.getWebhookDelivery(
          workspace.id,
          deliveryId,
        );
        return {
          delivery_id: deliveryId,
          status: delivery.status,
          last_status: delivery.last_status,
          last_error: delivery.last_error,
        };
      });
    },

    async listWebhookDeliveries(principal, workspaceId, { limit } = {}) {
      await allow(principal, 'webhook.read', workspaceId);
      const workspace = await requireWorkspace(workspaceId);
      return translating(() =>
        store.listWebhookDeliveries(workspace.id, {
          limit: parseLimit(limit, { fallback: 20, max: 100 }),
        }),
      );
    },

    // Revokes the grant at the provider first (best effort, and only for the last copy of the account), then deletes the connection.
    async deleteConnection(principal, workspaceId, connectionId) {
      await allow(principal, 'connection.delete', workspaceId);
      parseId(connectionId);
      await requireWorkspace(workspaceId);
      const found = await disconnectConnection({
        store,
        workspaceId,
        connectionId,
        fetcher,
        deleteRow: () =>
          translating(() =>
            audit(principal).deleteConnection(workspaceId, connectionId),
          ),
      });
      if (!found) throw new AdminError('not_found', 'Connection not found');
      return { id: connectionId };
    },

    // Members and open invites. An invite's link is shown again from its stored (encrypted) token.
    async listMembers(principal, workspaceId) {
      await allow(principal, 'member.read', workspaceId);
      await requireWorkspace(workspaceId);
      const invites = await translating(() => store.listInvites(workspaceId));
      const members = await store.listMembers(workspaceId);
      const view = {
        members,
        invites: invites.map(({ id, email, name, token, expires_at }) => ({
          id,
          email,
          name,
          url: inviteUrl(token),
          expires_at,
        })),
      };
      if (principal.kind !== 'admin') return view;
      // The operator reads sign-in codes out when email is off; members never see them.
      authorize(principal, 'member.code.read');
      for (const row of [...view.members, ...view.invites])
        row.code = await store.currentSignInCode(row.email);
      return view;
    },

    // Adds the email to the workspace at once, with no invite: the operator's (members invite by email; a plugin may let them add,
    // through its own route, by declaring member.add a member action).
    async addMember(principal, workspaceId, input) {
      await allow(principal, 'member.add', workspaceId);
      const email = parseEmail(input?.email);
      const name = parseUserName(input?.name, { optional: true });
      const workspace = await requireWorkspace(workspaceId);
      await requireMemberRoom(workspace, email);
      await addingMember(
        { workspaceId: workspace.id, email, name, actor: principal.actor },
        store,
      );
      const { user } = await translating(() =>
        audit(principal).addMember(workspace.id, email, { name }),
      );
      return { user_id: user.id, email: user.email, name: user.name };
    },

    // Replaces the email's open invite to this workspace. The caller sends the email; the token is only in the url.
    async createInvite(principal, workspaceId, input) {
      await allow(principal, 'member.invite', workspaceId);
      const email = parseEmail(input?.email);
      const name = parseUserName(input?.name, { optional: true });
      const workspace = await requireWorkspace(workspaceId);
      requirePublicUrl();
      await requireMemberRoom(workspace, email);
      // Each invite sends an email from the operator's address, so a member's are counted per workspace and (UTC) day, in the table
      // that counts sign-in requests. The operator's are not.
      if (
        principal.kind === 'member' &&
        (await store.noteSignInRequest(
          `invite:${workspace.id}`,
          new Date().toISOString().slice(0, 10),
        )) > INVITE_DAILY_LIMIT
      )
        throw new AdminError(
          'invite_limit_reached',
          'This workspace has sent its invites for today',
          429,
        );
      const { id, token, expires_at } = await translating(() =>
        audit(principal).createInvite(workspace.id, email, { name }),
      );
      return { id, email, name, url: inviteUrl(token), expires_at };
    },

    async revokeInvite(principal, workspaceId, inviteId) {
      await allow(principal, 'member.invite', workspaceId);
      parseId(inviteId);
      await requireWorkspace(workspaceId);
      if (!(await audit(principal).revokeInvite(workspaceId, inviteId)))
        throw new AdminError('not_found', 'Invite not found');
      return { id: inviteId };
    },

    // A member cannot empty the workspace; the operator can.
    // shortcut: count-then-delete, so two members removing each other at once can both succeed; make it one statement if that matters.
    async removeMember(principal, workspaceId, userId) {
      await allow(principal, 'member.remove', workspaceId);
      parseId(userId);
      await requireWorkspace(workspaceId);
      const members = await store.listMembers(workspaceId);
      if (!members.some((member) => member.user_id === userId))
        throw new AdminError('not_found', 'Member not found');
      if (principal.kind === 'member' && members.length === 1)
        throw new AdminError(
          'last_member',
          'A workspace keeps at least one member',
        );
      await audit(principal).removeMember(workspaceId, userId);
      return { user_id: userId };
    },

    // The operator renames any workspace.
    async renameWorkspace(principal, workspaceId, input) {
      authorize(principal, 'workspace.rename');
      const workspace = await requireWorkspace(workspaceId);
      const name = parseName(input?.name);
      await translating(() =>
        audit(principal).renameWorkspace(workspace.id, name),
      );
      return { id: workspace.id, name };
    },

    async usageSummary(principal, { workspaceId, since, until, groupBy } = {}) {
      authorize(principal, 'usage.read');
      const filter = {
        workspaceId: workspaceFilter(workspaceId),
        ...range({ since, until }),
        groupBy: parseGroupBy(groupBy),
      };
      return translating(() => store.summarizeUsage(filter));
    },

    // One workspace's usage summary, for whoever may read its executions (a member of it, or the operator).
    async workspaceUsage(
      principal,
      workspaceId,
      { since, until, groupBy } = {},
    ) {
      await allow(principal, 'execution.read', workspaceId);
      await requireWorkspace(workspaceId);
      return translating(() =>
        store.summarizeUsage({
          workspaceId,
          ...range({ since, until }),
          groupBy: parseGroupBy(groupBy),
        }),
      );
    },

    // `id` finds one call (an execution_id a client was given), whatever its age: the time range is ignored with it.
    async listExecutions(
      principal,
      { workspaceId, since, until, limit, cursor, id } = {},
    ) {
      await allow(principal, 'execution.read', workspaceId);
      const filter =
        id === undefined
          ? {
              workspaceId: workspaceFilter(workspaceId),
              ...range({ since, until }),
            }
          : { workspaceId: workspaceFilter(workspaceId), id: parseId(id) };
      return page(
        bound('executions', filter.workspaceId),
        (options) => store.listExecutions({ ...compact(filter), ...options }),
        parseLimit(limit),
        'started_at',
        cursor,
      );
    },

    async listAuditEvents(
      principal,
      { workspaceId, since, until, limit, cursor } = {},
    ) {
      authorize(principal, 'audit.read');
      const filter = {
        workspaceId: workspaceFilter(workspaceId),
        ...range({ since, until }),
      };
      return page(
        bound('audit', filter.workspaceId),
        (options) => store.listAuditEvents({ ...compact(filter), ...options }),
        parseLimit(limit),
        'created_at',
        cursor,
      );
    },
  };
}
