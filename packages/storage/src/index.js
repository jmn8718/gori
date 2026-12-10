import { CredentialUnavailableError } from './crypto.js';
import {
  base64url,
  changed,
  emailOf,
  ensureUser,
  hash,
  nameOf,
  plain,
  text,
  userNameOf,
} from './helpers.js';

const now = () => new Date().toISOString();
// A stored scope that cannot be read as a list of strings allows nothing (fail closed), never everything.
function scopeOf(stored) {
  if (stored === null || stored === undefined) return null;
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) &&
      parsed.every((entry) => typeof entry === 'string')
      ? parsed
      : [];
  } catch {
    return [];
  }
}
const id = () => crypto.randomUUID();
function secretsOf(value) {
  const entries =
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value)
      : [];
  if (
    !entries.length ||
    entries.some(([, secret]) => typeof secret !== 'string' || !secret)
  ) {
    throw new TypeError('Credentials must be an object of non-empty strings');
  }
  return Object.fromEntries(entries);
}
const PRINCIPALS = ['operator', 'workspace'];
const OUTCOMES = ['success', 'error'];
const CHANNELS = ['http', 'mcp'];
// A usage summary by `client` returns at most this many groups: a client is the caller's own User-Agent, so they are not bounded.
const MAX_USAGE_GROUPS = 1000;
const GROUPS = {
  day: 'substr(started_at, 1, 10)',
  tool: 'tool_id',
  outcome: 'outcome',
  workspace: "COALESCE(workspace_id, 'operator')",
  client: "COALESCE(client, 'unknown')",
};
const integer = (value, label) => {
  if (!Number.isInteger(value))
    throw new TypeError(`${label} must be an integer`);
  return value;
};
const optionalText = (value) =>
  typeof value === 'string' && value ? value : null;
const limitOf = (value) =>
  Number.isFinite(value) ? Math.min(1000, Math.max(1, Math.trunc(value))) : 50;
// workspaceId: undefined = all rows, null = operator rows, string = that workspace. since is inclusive, until exclusive.
// `cursor` is { t, id }: the timestamp and id of the last row already seen. Rows are ordered newest first by (timestamp, id).
function filterOf(timeColumn, { id, workspaceId, since, until, cursor }) {
  const clauses = [];
  const values = [];
  if (id !== undefined) {
    clauses.push('id = ?');
    values.push(id);
  }
  if (workspaceId === null) clauses.push('workspace_id IS NULL');
  else if (workspaceId !== undefined) {
    clauses.push('workspace_id = ?');
    values.push(workspaceId);
  }
  if (since !== undefined) {
    clauses.push(`${timeColumn} >= ?`);
    values.push(since);
  }
  if (until !== undefined) {
    clauses.push(`${timeColumn} < ?`);
    values.push(until);
  }
  if (cursor) {
    clauses.push(`(${timeColumn} < ? OR (${timeColumn} = ? AND id < ?))`);
    values.push(cursor.t, cursor.t, cursor.id);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    values,
  };
}
const providerAad = (provider) => `gori:oauth_providers:v1:${provider}`;
const connectionAad = (workspaceId, id) =>
  `gori:oauth_connections:v1:${workspaceId}:${id}`;
const stateAad = (stateHash) => `gori:oauth_states:v1:${stateHash}`;
const workspaceOAuthAppAad = (workspaceId, provider) =>
  `gori:workspace_oauth_apps:v1:${workspaceId}:${provider}`;
const signInCodeAad = (email) => `gori:sign_in_codes:v1:${email}`;
const workspaceInviteAad = (inviteId) =>
  `gori:workspace_invites:v1:${inviteId}`;
const DAY = 86400000;
const CODE_TTL = 10 * 60000;
const MAX_CODE_ATTEMPTS = 5;
const INVITE_TTL = 7 * DAY;
const SESSION_IDLE = 14 * DAY;
const SESSION_MAX = 30 * DAY;
const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
const APPROVAL_PURGE_MS = 24 * 3600 * 1000;
const approvalAad = (workspaceId, approvalId) =>
  `gori:approval:v1:${workspaceId}:${approvalId}`;
const APPROVAL_COLUMNS =
  'id, workspace_id, user_id, api_key_id, tool_id, connection_id, account_ref, status, expires_at, execution_id, http_status, error_code, created_at, approver, decided_by';
const approvalOf = (row) =>
  row && {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    apiKeyId: row.api_key_id,
    toolId: row.tool_id,
    connectionId: row.connection_id,
    accountRef: row.account_ref,
    status: row.status,
    expiresAt: row.expires_at,
    executionId: row.execution_id,
    httpStatus: row.http_status,
    errorCode: row.error_code,
    createdAt: row.created_at,
    approver: row.approver ?? 'owner',
    decidedBy: row.decided_by ?? null,
  };
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const later = (ms) => new Date(Date.now() + ms).toISOString();
const webhookAad = (workspaceId) =>
  `gori:webhook_subscriptions:v1:${workspaceId}`;
const WEBHOOK_DELIVERY_COLUMNS =
  'id, event_type, status, attempts, next_attempt_at, last_status, last_error, created_at, delivered_at';
const webhookDeliveryOf = (row) =>
  row && {
    id: row.id,
    event_type: row.event_type,
    status: row.status,
    attempts: Number(row.attempts),
    next_attempt_at: row.next_attempt_at,
    last_status: optionalNumber(row.last_status),
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    delivered_at: row.delivered_at ?? null,
  };
const TRIGGER_COLUMNS =
  'id, workspace_id, user_id, trigger_id, credential_id, connection_id, config, interval_minutes, poll_cursor, status, status_reason, last_error_code, last_polled_at, next_poll_at, created_at, updated_at';
const triggerInstanceOf = (row) =>
  row && {
    id: row.id,
    workspace_id: row.workspace_id,
    user_id: row.user_id,
    trigger_id: row.trigger_id,
    credential_id: row.credential_id ?? null,
    connection_id: row.connection_id ?? null,
    config: JSON.parse(row.config),
    interval_minutes: Number(row.interval_minutes),
    cursor: row.poll_cursor ?? null,
    status: row.status,
    status_reason: row.status_reason ?? null,
    last_error_code: row.last_error_code ?? null,
    last_polled_at: row.last_polled_at ?? null,
    next_poll_at: row.next_poll_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
const webhookSubscriptionOf = (row) =>
  row && {
    url: row.url,
    events: splitScopes(row.events),
    enabled: Number(row.enabled) === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
const mcpServerAad = (workspaceId, serverId) =>
  `gori:custom_mcp_servers:v1:${workspaceId}:${serverId}`;
// Stored tools that cannot be read as a list are none, never an error on the call path.
const toolsOf = (stored) => {
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
// What may be shown of a custom MCP server: never its key, only whether it has one.
const mcpServerOf = (row) => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  url: row.url,
  auth: row.auth,
  header_name: row.header_name ?? null,
  header_prefix: row.header_prefix ?? null,
  has_key:
    row.auth === 'api_key' && row.key_id !== null && row.key_id !== undefined,
  oauth_client_id: oauthOf(row.oauth)?.clientId ?? null,
  tools: toolsOf(row.tools),
  created_at: row.created_at,
  updated_at: row.updated_at,
});
// 'mcp' is a custom MCP server's registered client (DCR OAuth); its connections' provider is `mcp:<server id>`.
const OAUTH_APPS = ['platform', 'workspace', 'mcp'];
const oauthOf = (stored) => {
  try {
    const parsed = JSON.parse(stored);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
};
// The app a connection or state records: 'platform' or 'workspace' with its client id, or both null.
const appOf = (oauthApp, oauthClientId) => {
  if (oauthApp === undefined || oauthApp === null) return [null, null];
  if (!OAUTH_APPS.includes(oauthApp))
    throw new TypeError('oauthApp must be platform or workspace');
  return [oauthApp, text(oauthClientId, 'oauthClientId')];
};
const splitScopes = (value) => (value ? value.split(' ') : []);
const optionalNumber = (value) =>
  value === null || value === undefined ? null : Number(value);
// Part of the stored encryption format: saved keys are sealed with this label as associated data, so changing or removing an
// entry makes every key already saved under it impossible to decrypt. Kakao Search keeps the label `kakao` it had before it was renamed.
const AAD_PROVIDER = { kakao_search: 'kakao' };
const aadOf = (workspaceId, provider) =>
  `gori:provider_credentials:v1:${workspaceId}:${AAD_PROVIDER[provider] ?? provider}`;
const platformAad = (provider) =>
  `gori:platform_credentials:v1:${AAD_PROVIDER[provider] ?? provider}`;
const KEY_SOURCES = ['platform', 'own'];
// Connection fields safe to return (never tokens). `expired` is reported, never stored: a pending row past its deadline.
const SUMMARY =
  'id, user_id, provider, integration, label, account_ref, status, status_reason, scopes, last_error_code, expires_at, oauth_app, oauth_client_id, approval_signin, created_at, updated_at';
const summaryOf = (row) => ({
  ...row,
  status:
    row.status === 'pending' && row.expires_at < new Date().toISOString()
      ? 'expired'
      : row.status,
  scopes: splitScopes(row.scopes),
});

// Adapters expose parameterized async run(sql, values), first(sql, values) and all(sql, values),
// plus optional ping() and close(). Every store has async ping() and close().
// Credential methods need a key ring (see crypto.js) and throw without one.
// `extend(adapter, { keyRing })` returns extra methods (over the same run/first/all, sealing with the same key ring) merged onto the
// store; it may not replace one.
export function createStore(adapter, { keyRing, extend } = {}) {
  const ring = () => {
    if (!keyRing) throw new TypeError('Encryption keys are not configured');
    return keyRing;
  };
  const credentialClash = (workspaceId, provider, label, except = '') =>
    adapter.first(
      'SELECT id FROM provider_credentials WHERE workspace_id = ? AND provider = ? AND label = ? AND id <> ?',
      [workspaceId, provider, label, except],
    );
  // Deletes the email's sign-in code when `code` is the one stored; true when it was. The stored code is decrypted to compare: a hash
  // of so short a code could be reversed by anyone who can read the table. Deleting by the ciphertext read makes one caller win.
  const deleteSignInCode = async (address, code) => {
    const row = await adapter.first(
      'SELECT key_id, code_ciphertext FROM sign_in_codes WHERE email = ?',
      [address],
    );
    if (!row) return false;
    // A code sealed with a key no longer in the ring matches nothing: a wrong code, not a failed request. It expires on its own.
    let stored;
    try {
      stored = await ring().decrypt(
        { keyId: row.key_id, ciphertext: row.code_ciphertext },
        signInCodeAad(address),
      );
    } catch (error) {
      if (error?.name !== 'CredentialUnavailableError') throw error;
      return false;
    }
    // Hashed so the comparison takes the same time wherever the two differ.
    if ((await hash(stored)) !== (await hash(code))) return false;
    return (
      changed(
        await adapter.run(
          'DELETE FROM sign_in_codes WHERE email = ? AND code_ciphertext = ?',
          [address, row.code_ciphertext],
        ),
      ) > 0
    );
  };
  const prune = async (sql, before) => {
    text(before, 'before');
    return changed(await adapter.run(sql, [before]));
  };
  const callUsage = async (workspaceId, period) => {
    const row = await adapter.first(
      'SELECT used FROM workspace_usage WHERE workspace_id = ? AND period = ?',
      [workspaceId, period],
    );
    return row ? Number(row.used) : 0;
  };
  // Marks a workspace app's connections needs_reauth: all of them (keep null) or those not made with `keep`. Returns the ids that changed,
  // each moved by its own compare-and-set so the list is exactly the connections this call expired (one webhook event each).
  const markWorkspaceApp = async (workspaceId, provider, keep) => {
    // The UPDATE repeats the whole condition, so a connection reconnected with the new app after the SELECT is left alone.
    const made = `provider = ? AND oauth_app = 'workspace' AND status = 'active'${keep === null ? '' : ' AND oauth_client_id <> ?'}`;
    const values = [provider, ...(keep === null ? [] : [keep])];
    const rows = await adapter.all(
      `SELECT id FROM oauth_connections WHERE workspace_id = ? AND ${made}`,
      [workspaceId, ...values],
    );
    const expired = [];
    for (const { id: connectionId } of rows) {
      if (
        changed(
          await adapter.run(
            `UPDATE oauth_connections SET status = 'needs_reauth', status_reason = 'oauth_app_changed', updated_at = ? WHERE workspace_id = ? AND id = ? AND ${made}`,
            [now(), workspaceId, connectionId, ...values],
          ),
        )
      )
        expired.push(connectionId);
    }
    return expired;
  };
  const activeKey = async (column, value) => {
    const row = await adapter.first(
      `SELECT api_keys.id, api_keys.workspace_id, api_keys.name, api_keys.scope, workspaces.monthly_call_limit FROM api_keys
      JOIN workspaces ON workspaces.id = api_keys.workspace_id WHERE api_keys.${column} = ? AND api_keys.revoked_at IS NULL
      AND (api_keys.expires_at IS NULL OR api_keys.expires_at > ?)`,
      [value, now()],
    );
    return (
      row && {
        ...plain(row),
        monthly_call_limit: optionalNumber(row.monthly_call_limit),
        scope: scopeOf(row.scope),
      }
    );
  };
  const OPEN_INVITE =
    'accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?';
  const store = {
    ping:
      adapter.ping ??
      (async () => {
        await adapter.first('SELECT 1', []);
      }),
    close: adapter.close ?? (async () => {}),
    async createWorkspace(name) {
      const workspace = { id: id(), name: nameOf(name), created_at: now() };
      await adapter.run(
        'INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)',
        [workspace.id, workspace.name, workspace.created_at],
      );
      return workspace;
    },
    async renameWorkspace(workspaceId, name) {
      const current = await adapter.first(
        'SELECT name FROM workspaces WHERE id = ?',
        [workspaceId],
      );
      if (!current) return null;
      await adapter.run('UPDATE workspaces SET name = ? WHERE id = ?', [
        nameOf(name),
        workspaceId,
      ]);
      return { previous: current.name };
    },
    async getWorkspace(workspaceId) {
      if (typeof workspaceId !== 'string') return null;
      const row = await adapter.first(
        'SELECT id, name, created_at, monthly_call_limit FROM workspaces WHERE id = ?',
        [workspaceId],
      );
      return (
        row && {
          ...plain(row),
          monthly_call_limit: optionalNumber(row.monthly_call_limit),
        }
      );
    },
    // `scope` is an already validated list of tool entries or null (all tools); `expiresAt` an ISO timestamp or null.
    async createApiKey(
      workspaceId,
      name,
      { scope = null, expiresAt = null } = {},
    ) {
      const key = {
        id: id(),
        workspace_id: workspaceId,
        name: nameOf(name),
        created_at: now(),
        scope,
        expires_at: expiresAt,
      };
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const token = `gori_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
      await adapter.run(
        'INSERT INTO api_keys (id, workspace_id, name, token_hash, created_at, scope, expires_at, token_last4) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          key.id,
          workspaceId,
          key.name,
          await hash(token),
          key.created_at,
          scope === null ? null : JSON.stringify(scope),
          expiresAt,
          token.slice(-4),
        ],
      );
      return { ...key, token };
    },
    // An expired key is rejected like a revoked one: the comparison is strict, so a key is invalid at its expiry instant.
    async authenticate(token) {
      if (typeof token !== 'string' || !/^gori_[a-f0-9]{64}$/.test(token))
        return null;
      return activeKey('token_hash', await hash(token));
    },
    // The same row as authenticate, by key id: null when the key is revoked or expired.
    async getActiveApiKey(keyId) {
      return typeof keyId === 'string' ? activeKey('id', keyId) : null;
    },
    // Newest first. `cursor` ({ t, id } of the last workspace seen) continues after it.
    // Monthly call counter. `period` is a UTC month such as '2026-12'. One atomic statement either takes a unit or is refused.
    async reserveCall(workspaceId, period, limit) {
      if (!(limit > 0))
        return { allowed: false, used: await callUsage(workspaceId, period) };
      const row = await adapter.first(
        `INSERT INTO workspace_usage (workspace_id, period, used) VALUES (?, ?, 1)
        ON CONFLICT (workspace_id, period) DO UPDATE SET used = workspace_usage.used + 1 WHERE workspace_usage.used < ? RETURNING used`,
        [workspaceId, period, limit],
      );
      return row
        ? { allowed: true, used: Number(row.used) }
        : { allowed: false, used: await callUsage(workspaceId, period) };
    },
    // Per-minute counter for one workspace and provider (one row per pair). A strictly newer minute resets it; the same or an
    // older minute (a server whose clock lags) only counts up while under the limit, so a stale request never reopens a window.
    async reserveRate(workspaceId, provider, minute, limit) {
      const row = await adapter.first(
        `INSERT INTO workspace_rate (workspace_id, provider, minute, used) VALUES (?, ?, ?, 1)
        ON CONFLICT (workspace_id, provider) DO UPDATE SET
          used = CASE WHEN excluded.minute > workspace_rate.minute THEN 1 ELSE workspace_rate.used + 1 END,
          minute = CASE WHEN excluded.minute > workspace_rate.minute THEN excluded.minute ELSE workspace_rate.minute END
        WHERE excluded.minute > workspace_rate.minute OR workspace_rate.used < ? RETURNING used`,
        [workspaceId, provider, minute, limit],
      );
      if (row) return { allowed: true, used: Number(row.used) };
      const current = await adapter.first(
        'SELECT used FROM workspace_rate WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      return { allowed: false, used: Number(current?.used ?? 0) };
    },
    async getRateUsage(workspaceId, minute) {
      const rows = await adapter.all(
        'SELECT provider, used FROM workspace_rate WHERE workspace_id = ? AND minute = ?',
        [workspaceId, minute],
      );
      return Object.fromEntries(
        rows.map((row) => [row.provider, Number(row.used)]),
      );
    },
    async releaseCall(workspaceId, period) {
      await adapter.run(
        'UPDATE workspace_usage SET used = used - 1 WHERE workspace_id = ? AND period = ? AND used > 0',
        [workspaceId, period],
      );
    },
    getCallUsage: callUsage,
    async setMonthlyCallLimit(workspaceId, limit) {
      if (
        limit !== null &&
        !(Number.isInteger(limit) && limit >= 0 && limit <= 2147483647)
      )
        throw new TypeError(
          'monthly call limit must be a non-negative integer or null',
        );
      const current = await adapter.first(
        'SELECT monthly_call_limit FROM workspaces WHERE id = ?',
        [workspaceId],
      );
      if (!current) throw new TypeError('Workspace not found');
      await adapter.run(
        'UPDATE workspaces SET monthly_call_limit = ? WHERE id = ?',
        [limit, workspaceId],
      );
      return { previous: current.monthly_call_limit ?? null, limit };
    },
    async listWorkspaces({ limit = 50, cursor } = {}) {
      const { where, values } = filterOf('created_at', { cursor });
      return adapter.all(
        `SELECT id, name, created_at FROM workspaces ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...values, limitOf(limit)],
      );
    },
    async listApiKeys(workspaceId) {
      const rows = await adapter.all(
        'SELECT id, name, created_at, revoked_at, scope, expires_at, token_last4 FROM api_keys WHERE workspace_id = ? ORDER BY created_at, id',
        [workspaceId],
      );
      return rows.map((row) => ({ ...row, scope: scopeOf(row.scope) }));
    },
    // A workspace's own provider keys: any number per provider, each a labelled connection. Ciphertext stays bound to
    // (workspace, provider), as before connections had ids, so keys migrated from one-per-provider still decrypt.
    async addProviderCredentials(workspaceId, provider, label, secrets) {
      const keys = ring();
      const name = nameOf(label);
      const { keyId, ciphertext } = await keys.encrypt(
        JSON.stringify(secretsOf(secrets)),
        aadOf(workspaceId, provider),
      );
      if (await credentialClash(workspaceId, provider, name))
        throw new TypeError('Label already used');
      const row = {
        id: id(),
        provider,
        label: name,
        key_id: keyId,
        created_at: now(),
      };
      row.updated_at = row.created_at;
      try {
        await adapter.run(
          'INSERT INTO provider_credentials (id, workspace_id, provider, label, key_id, ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            row.id,
            workspaceId,
            provider,
            name,
            keyId,
            ciphertext,
            row.created_at,
            row.updated_at,
          ],
        );
      } catch (error) {
        // Two saves racing to the same label: the loser hits the unique constraint.
        if (await credentialClash(workspaceId, provider, name))
          throw new TypeError('Label already used');
        throw error;
      }
      return row;
    },
    // Renames ({ label }) and/or replaces the key ({ secrets }). Null when the workspace has no such connection.
    async updateProviderCredentials(
      workspaceId,
      credentialId,
      { label, secrets } = {},
    ) {
      const current = await adapter.first(
        'SELECT provider, label FROM provider_credentials WHERE workspace_id = ? AND id = ?',
        [workspaceId, credentialId],
      );
      if (!current) return null;
      const name = label === undefined ? undefined : nameOf(label);
      const sealed =
        secrets === undefined
          ? null
          : await ring().encrypt(
              JSON.stringify(secretsOf(secrets)),
              aadOf(workspaceId, current.provider),
            );
      const clash = () =>
        name !== undefined &&
        credentialClash(workspaceId, current.provider, name, credentialId);
      if (await clash()) throw new TypeError('Label already used');
      // Only the fields being changed are written, so a key replaced during a rename never restores the old label.
      const set = [
        ...(name === undefined ? [] : [['label', name]]),
        ['updated_at', now()],
        ...(sealed
          ? [
              ['key_id', sealed.keyId],
              ['ciphertext', sealed.ciphertext],
            ]
          : []),
      ];
      try {
        await adapter.run(
          `UPDATE provider_credentials SET ${set.map(([column]) => `${column} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`,
          [...set.map(([, value]) => value), workspaceId, credentialId],
        );
      } catch (error) {
        if (await clash()) throw new TypeError('Label already used');
        throw error;
      }
      const row = await adapter.first(
        'SELECT id, provider, label, key_id, created_at, updated_at FROM provider_credentials WHERE workspace_id = ? AND id = ?',
        [workspaceId, credentialId],
      );
      // A secrets-only change reports no rename, even if one landed meanwhile; that rename audited itself.
      return (
        row && {
          ...row,
          previous_label: name === undefined ? row.label : current.label,
        }
      );
    },
    async getProviderCredentials(workspaceId, credentialId) {
      const keys = ring();
      if (typeof workspaceId !== 'string' || typeof credentialId !== 'string')
        return null;
      const row = await adapter.first(
        'SELECT provider, key_id, ciphertext FROM provider_credentials WHERE workspace_id = ? AND id = ?',
        [workspaceId, credentialId],
      );
      if (!row) return null;
      return JSON.parse(
        await keys.decrypt(
          { keyId: row.key_id, ciphertext: row.ciphertext },
          aadOf(workspaceId, row.provider),
        ),
      );
    },
    // The removed connection's { provider, label }, or null when there was none.
    async deleteProviderCredentials(workspaceId, credentialId) {
      const row = await adapter.first(
        'SELECT provider, label FROM provider_credentials WHERE workspace_id = ? AND id = ?',
        [workspaceId, credentialId],
      );
      if (!row) return null;
      await adapter.run(
        'DELETE FROM provider_credentials WHERE workspace_id = ? AND id = ?',
        [workspaceId, credentialId],
      );
      return { provider: row.provider, label: row.label };
    },
    async listProviderCredentials(workspaceId) {
      return adapter.all(
        'SELECT id, provider, label, key_id, created_at, updated_at FROM provider_credentials WHERE workspace_id = ? ORDER BY provider, created_at, id',
        [workspaceId],
      );
    },
    // The platform keys the operator has set. Who may use an integration is the startup config's (gori.config.js), not stored.
    async listIntegrations() {
      const rows = await adapter.all(
        'SELECT provider, key_id, updated_at FROM integrations ORDER BY provider',
        [],
      );
      return rows.map((row) => ({
        provider: row.provider,
        platform_configured: row.key_id !== null,
        updated_at: row.updated_at,
      }));
    },
    async setPlatformCredentials(provider, secrets) {
      const keys = ring();
      text(provider, 'provider');
      const { keyId, ciphertext } = await keys.encrypt(
        JSON.stringify(secretsOf(secrets)),
        platformAad(provider),
      );
      const stamp = now();
      await adapter.run(
        `INSERT INTO integrations (provider, key_id, secrets_ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (provider) DO UPDATE SET key_id = excluded.key_id, secrets_ciphertext = excluded.secrets_ciphertext, updated_at = excluded.updated_at`,
        [provider, keyId, ciphertext, stamp, stamp],
      );
      return { provider, key_id: keyId, updated_at: stamp };
    },
    async getPlatformCredentials(provider) {
      const keys = ring();
      if (typeof provider !== 'string') return null;
      const row = await adapter.first(
        'SELECT key_id, secrets_ciphertext FROM integrations WHERE provider = ? AND key_id IS NOT NULL',
        [provider],
      );
      if (!row) return null;
      return JSON.parse(
        await keys.decrypt(
          { keyId: row.key_id, ciphertext: row.secrets_ciphertext },
          platformAad(provider),
        ),
      );
    },
    async deletePlatformCredentials(provider) {
      const result = await adapter.run(
        'UPDATE integrations SET key_id = NULL, secrets_ciphertext = NULL, updated_at = ? WHERE provider = ? AND key_id IS NOT NULL',
        [now(), provider],
      );
      return changed(result) > 0;
    },
    // `keySource` is 'platform', 'own', or null to go back to automatic (own key if set, else the platform key).
    async setWorkspaceKeySource(workspaceId, provider, keySource) {
      if (keySource !== null && !KEY_SOURCES.includes(keySource))
        throw new TypeError(
          `key_source must be one of: ${KEY_SOURCES.join(', ')}, or null`,
        );
      const before = await adapter.first(
        'SELECT key_source FROM workspace_integrations WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      if (keySource === null)
        await adapter.run(
          'DELETE FROM workspace_integrations WHERE workspace_id = ? AND provider = ?',
          [workspaceId, provider],
        );
      else {
        await adapter.run(
          `INSERT INTO workspace_integrations (workspace_id, provider, key_source) VALUES (?, ?, ?)
          ON CONFLICT (workspace_id, provider) DO UPDATE SET key_source = excluded.key_source`,
          [workspaceId, provider, keySource],
        );
      }
      return { previous: before?.key_source ?? null, key_source: keySource };
    },
    async listWorkspaceIntegrations(workspaceId) {
      const rows = await adapter.all(
        'SELECT provider, key_source FROM workspace_integrations WHERE workspace_id = ? ORDER BY provider',
        [workspaceId],
      );
      return rows.map(({ provider, key_source }) => ({ provider, key_source }));
    },
    // The key a workspace's call uses: its chosen source only, never the other as a fallback; with no choice, own then platform.
    // `name` picks one of the workspace's own connections by label or id; without it, the only one is used. Returns
    // { secrets }, { error: 'connection_not_found' }, { error: 'connection_required', connections: [labels] }, or null when there is no key.
    async resolveCredentials(workspaceId, provider, name) {
      const picked = await store.credentialRef(workspaceId, provider, name);
      if (!picked || picked.error) return picked;
      if (picked.id !== 'platform')
        return {
          secrets: await store.getProviderCredentials(workspaceId, picked.id),
        };
      const secrets = await store.getPlatformCredentials(provider);
      return secrets && { secrets };
    },
    // Which key resolveCredentials would use, without decrypting it: { id } (a provider_credentials id, or 'platform' while a platform
    // key is set), { error, connections? }, or null. An approval held for members pins this id (#77).
    async credentialRef(workspaceId, provider, name) {
      if (typeof workspaceId !== 'string' || typeof provider !== 'string')
        return null;
      const platform = async () =>
        (await adapter.first(
          'SELECT 1 FROM integrations WHERE provider = ? AND key_id IS NOT NULL',
          [provider],
        ))
          ? { id: 'platform' }
          : null;
      const choice = await adapter.first(
        'SELECT key_source FROM workspace_integrations WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      // A name always means one of the workspace's own keys, which a platform pin never uses.
      if (choice?.key_source === 'platform')
        return name === undefined
          ? platform()
          : { error: 'connection_not_found' };
      const own = (await store.listProviderCredentials(workspaceId)).filter(
        (row) => row.provider === provider,
      );
      let chosen;
      if (name !== undefined) {
        chosen =
          own.find((row) => row.label === name) ??
          own.find((row) => row.id === name);
        if (!chosen) return { error: 'connection_not_found' };
      } else if (own.length > 1) {
        return {
          error: 'connection_required',
          connections: own.map((row) => row.label).sort(),
        };
      } else chosen = own[0];
      if (chosen) return { id: chosen.id };
      return choice?.key_source === 'own' ? null : platform();
    },
    // Re-encrypts rows not under the primary key: provider credentials, OAuth provider apps and OAuth connections.
    // Rows that cannot be decrypted are reported with their kind, never skipped silently.
    async rotateCredentials() {
      const keys = ring();
      const targets = [
        {
          kind: 'credential',
          select:
            'SELECT id, workspace_id, provider, key_id, ciphertext AS sealed FROM provider_credentials WHERE key_id <> ? ORDER BY workspace_id, provider, id',
          aad: (row) => aadOf(row.workspace_id, row.provider),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE provider_credentials SET key_id = ?, ciphertext = ?, updated_at = ? WHERE id = ? AND key_id = ?',
              [sealed.keyId, sealed.ciphertext, now(), row.id, row.key_id],
            ),
        },
        {
          kind: 'platform_credential',
          select:
            'SELECT provider, key_id, secrets_ciphertext AS sealed FROM integrations WHERE key_id IS NOT NULL AND key_id <> ? ORDER BY provider',
          aad: (row) => platformAad(row.provider),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE integrations SET key_id = ?, secrets_ciphertext = ?, updated_at = ? WHERE provider = ? AND key_id = ?',
              [
                sealed.keyId,
                sealed.ciphertext,
                now(),
                row.provider,
                row.key_id,
              ],
            ),
        },
        {
          kind: 'oauth_provider',
          select:
            'SELECT provider, key_id, client_secret_ciphertext AS sealed FROM oauth_providers WHERE key_id <> ? ORDER BY provider',
          aad: (row) => providerAad(row.provider),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE oauth_providers SET key_id = ?, client_secret_ciphertext = ?, updated_at = ? WHERE provider = ? AND key_id = ?',
              [
                sealed.keyId,
                sealed.ciphertext,
                now(),
                row.provider,
                row.key_id,
              ],
            ),
        },
        {
          kind: 'workspace_oauth_app',
          select:
            'SELECT workspace_id, provider, key_id, client_secret_ciphertext AS sealed FROM workspace_oauth_apps WHERE key_id <> ? ORDER BY workspace_id, provider',
          aad: (row) => workspaceOAuthAppAad(row.workspace_id, row.provider),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE workspace_oauth_apps SET key_id = ?, client_secret_ciphertext = ?, updated_at = ? WHERE workspace_id = ? AND provider = ? AND key_id = ?',
              [
                sealed.keyId,
                sealed.ciphertext,
                now(),
                row.workspace_id,
                row.provider,
                row.key_id,
              ],
            ),
        },
        {
          kind: 'sign_in_code',
          select:
            'SELECT email, key_id, code_ciphertext AS sealed FROM sign_in_codes WHERE key_id <> ? ORDER BY email',
          aad: (row) => signInCodeAad(row.email),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE sign_in_codes SET key_id = ?, code_ciphertext = ? WHERE email = ? AND key_id = ? AND code_ciphertext = ?',
              [
                sealed.keyId,
                sealed.ciphertext,
                row.email,
                row.key_id,
                row.sealed,
              ],
            ),
        },
        {
          kind: 'workspace_invite',
          select:
            'SELECT id, workspace_id, key_id, token_ciphertext AS sealed FROM workspace_invites WHERE key_id <> ? ORDER BY id',
          aad: (row) => workspaceInviteAad(row.id),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE workspace_invites SET key_id = ?, token_ciphertext = ? WHERE id = ? AND key_id = ? AND token_ciphertext = ?',
              [sealed.keyId, sealed.ciphertext, row.id, row.key_id, row.sealed],
            ),
        },
        {
          kind: 'mcp_server',
          select:
            'SELECT id, workspace_id, key_id, secret_ciphertext AS sealed FROM custom_mcp_servers WHERE key_id IS NOT NULL AND key_id <> ? ORDER BY workspace_id, id',
          aad: (row) => mcpServerAad(row.workspace_id, row.id),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE custom_mcp_servers SET key_id = ?, secret_ciphertext = ?, updated_at = ? WHERE id = ? AND key_id = ?',
              [sealed.keyId, sealed.ciphertext, now(), row.id, row.key_id],
            ),
        },
        {
          kind: 'webhook_secret',
          select:
            'SELECT workspace_id, key_id, secret_ciphertext AS sealed FROM webhook_subscriptions WHERE key_id <> ? ORDER BY workspace_id',
          aad: (row) => webhookAad(row.workspace_id),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE webhook_subscriptions SET key_id = ?, secret_ciphertext = ? WHERE workspace_id = ? AND key_id = ? AND secret_ciphertext = ?',
              [
                sealed.keyId,
                sealed.ciphertext,
                row.workspace_id,
                row.key_id,
                row.sealed,
              ],
            ),
        },
        {
          kind: 'connection',
          select:
            'SELECT id, workspace_id, provider, key_id, tokens_ciphertext AS sealed FROM oauth_connections WHERE key_id <> ? ORDER BY workspace_id, id',
          aad: (row) => connectionAad(row.workspace_id, row.id),
          update: (row, sealed) =>
            adapter.run(
              'UPDATE oauth_connections SET key_id = ?, tokens_ciphertext = ?, updated_at = ? WHERE id = ? AND key_id = ?',
              [sealed.keyId, sealed.ciphertext, now(), row.id, row.key_id],
            ),
        },
      ];
      let rotated = 0;
      const failed = [];
      for (const target of targets) {
        for (const row of await adapter.all(target.select, [
          keys.primaryKeyId,
        ])) {
          const aad = target.aad(row);
          let plaintext;
          try {
            plaintext = await keys.decrypt(
              { keyId: row.key_id, ciphertext: row.sealed },
              aad,
            );
          } catch (error) {
            if (!(error instanceof CredentialUnavailableError)) throw error;
            failed.push({
              kind: target.kind,
              workspace_id: row.workspace_id ?? null,
              provider: row.provider ?? null,
              key_id: row.key_id,
            });
            continue;
          }
          // A row replaced since it was read no longer matches, and is left alone.
          rotated +=
            changed(
              await target.update(row, await keys.encrypt(plaintext, aad)),
            ) > 0
              ? 1
              : 0;
        }
      }
      return { rotated, failed };
    },
    // OAuth provider apps (global, configured by an admin). The client secret is encrypted; reads for display never include it.
    async setOAuthProvider(
      provider,
      { clientId, clientSecret, scopes, enabled },
    ) {
      const keys = ring();
      text(provider, 'provider');
      text(clientId, 'clientId');
      if (
        !Array.isArray(scopes) ||
        scopes.some(
          (scope) => typeof scope !== 'string' || !scope || scope.includes(' '),
        )
      )
        throw new TypeError('scopes must be an array of strings');
      if (typeof enabled !== 'boolean')
        throw new TypeError('enabled must be a boolean');
      const existing = await adapter.first(
        'SELECT key_id, client_secret_ciphertext FROM oauth_providers WHERE provider = ?',
        [provider],
      );
      let sealed = existing && {
        keyId: existing.key_id,
        ciphertext: existing.client_secret_ciphertext,
      };
      if (clientSecret !== undefined) {
        sealed = await keys.encrypt(
          text(clientSecret, 'clientSecret'),
          providerAad(provider),
        );
      } else if (!existing) throw new TypeError('client secret is required');
      const stamp = now();
      await adapter.run(
        `INSERT INTO oauth_providers (provider, client_id, key_id, client_secret_ciphertext, scopes, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (provider) DO UPDATE SET client_id = excluded.client_id, key_id = excluded.key_id, client_secret_ciphertext = excluded.client_secret_ciphertext,
          scopes = excluded.scopes, enabled = excluded.enabled, updated_at = excluded.updated_at`,
        [
          provider,
          clientId,
          sealed.keyId,
          sealed.ciphertext,
          scopes.join(' '),
          enabled ? 1 : 0,
          stamp,
          stamp,
        ],
      );
      return { provider, updated_at: stamp };
    },
    // A workspace's own OAuth app. Saving a different client id, or deleting, marks the connections made with the old one needs_reauth
    // after the app write; a crash between the two is caught when such a connection is next used (it no longer matches the app).
    async setWorkspaceOAuthApp(
      workspaceId,
      provider,
      { clientId, clientSecret, scopes },
    ) {
      const keys = ring();
      text(workspaceId, 'workspaceId');
      text(provider, 'provider');
      text(clientId, 'clientId');
      if (
        !Array.isArray(scopes) ||
        scopes.some(
          (scope) => typeof scope !== 'string' || !scope || scope.includes(' '),
        )
      )
        throw new TypeError('scopes must be an array of strings');
      const existing = await adapter.first(
        'SELECT client_id, key_id, client_secret_ciphertext FROM workspace_oauth_apps WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      let sealed = existing && {
        keyId: existing.key_id,
        ciphertext: existing.client_secret_ciphertext,
      };
      if (clientSecret !== undefined)
        sealed = await keys.encrypt(
          text(clientSecret, 'clientSecret'),
          workspaceOAuthAppAad(workspaceId, provider),
        );
      else if (!existing) throw new TypeError('client secret is required');
      const stamp = now();
      await adapter.run(
        `INSERT INTO workspace_oauth_apps (workspace_id, provider, client_id, key_id, client_secret_ciphertext, scopes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, provider) DO UPDATE SET client_id = excluded.client_id, key_id = excluded.key_id, client_secret_ciphertext = excluded.client_secret_ciphertext,
          scopes = excluded.scopes, updated_at = excluded.updated_at`,
        [
          workspaceId,
          provider,
          clientId,
          sealed.keyId,
          sealed.ciphertext,
          scopes.join(' '),
          stamp,
          stamp,
        ],
      );
      const expired =
        existing && existing.client_id !== clientId
          ? await markWorkspaceApp(workspaceId, provider, clientId)
          : [];
      return {
        previous: existing ? { client_id: existing.client_id } : null,
        reconnect: expired.length,
        expired,
      };
    },
    async getWorkspaceOAuthApp(workspaceId, provider) {
      if (typeof workspaceId !== 'string' || typeof provider !== 'string')
        return null;
      const row = await adapter.first(
        'SELECT provider, client_id, key_id, client_secret_ciphertext, scopes FROM workspace_oauth_apps WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      if (!row) return null;
      const clientSecret = await ring().decrypt(
        { keyId: row.key_id, ciphertext: row.client_secret_ciphertext },
        workspaceOAuthAppAad(workspaceId, provider),
      );
      return {
        provider: row.provider,
        clientId: row.client_id,
        clientSecret,
        scopes: splitScopes(row.scopes),
      };
    },
    // `connections`: the active connections made with this app (same client id).
    async listWorkspaceOAuthApps(workspaceId) {
      const rows = await adapter.all(
        `SELECT a.provider, a.client_id, a.scopes, a.updated_at,
        (SELECT COUNT(*) FROM oauth_connections c WHERE c.workspace_id = a.workspace_id AND c.provider = a.provider AND c.oauth_app = 'workspace' AND c.oauth_client_id = a.client_id AND c.status = 'active') AS connections
        FROM workspace_oauth_apps a WHERE a.workspace_id = ? ORDER BY a.provider`,
        [workspaceId],
      );
      return rows.map((row) => ({
        provider: row.provider,
        client_id: row.client_id,
        scopes: splitScopes(row.scopes),
        connections: Number(row.connections),
        updated_at: row.updated_at,
      }));
    },
    async deleteWorkspaceOAuthApp(workspaceId, provider) {
      const result = await adapter.run(
        'DELETE FROM workspace_oauth_apps WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      if (!changed(result)) return null;
      const expired = await markWorkspaceApp(workspaceId, provider, null);
      return { reconnect: expired.length, expired };
    },
    // A workspace's own remote MCP servers. `slugBase` ([a-z0-9]) becomes the slug, with a number added when taken; the slug never changes.
    // `apiKey` is the server's secret, encrypted: its API key, or for dcr_oauth its registered client secret. On update undefined keeps it
    // and null removes it. `tools` is the cached tools/list and `oauth` the DCR settings (or null), stored as given.
    async createCustomMcpServer(
      workspaceId,
      {
        slugBase,
        name,
        url,
        auth,
        headerName = null,
        headerPrefix = null,
        apiKey,
        tools,
        oauth = null,
      },
    ) {
      text(workspaceId, 'workspaceId');
      text(slugBase, 'slugBase');
      text(url, 'url');
      text(auth, 'auth');
      const label = nameOf(name);
      if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
      const nameTaken = async () =>
        Boolean(
          await adapter.first(
            'SELECT id FROM custom_mcp_servers WHERE workspace_id = ? AND name = ?',
            [workspaceId, label],
          ),
        );
      if (await nameTaken()) throw new TypeError('Name already used');
      const slugs = new Set(
        (
          await adapter.all(
            'SELECT slug FROM custom_mcp_servers WHERE workspace_id = ?',
            [workspaceId],
          )
        ).map((row) => row.slug),
      );
      let slug = slugBase;
      for (let n = 2; slugs.has(slug); n += 1) slug = `${slugBase}${n}`;
      const serverId = id();
      const sealed =
        apiKey === undefined || apiKey === null
          ? null
          : await ring().encrypt(
              text(apiKey, 'apiKey'),
              mcpServerAad(workspaceId, serverId),
            );
      const stamp = now();
      try {
        await adapter.run(
          `INSERT INTO custom_mcp_servers (id, workspace_id, slug, name, url, auth, header_name, header_prefix, key_id, secret_ciphertext, tools, oauth, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            serverId,
            workspaceId,
            slug,
            label,
            url,
            auth,
            headerName,
            headerPrefix,
            sealed?.keyId ?? null,
            sealed?.ciphertext ?? null,
            JSON.stringify(tools),
            oauth ? JSON.stringify(oauth) : null,
            stamp,
            stamp,
          ],
        );
      } catch (error) {
        // Two saves racing to the same name: the loser reports the name as taken.
        if (await nameTaken()) throw new TypeError('Name already used');
        throw error;
      }
      return { id: serverId, slug };
    },
    async updateCustomMcpServer(
      workspaceId,
      serverId,
      {
        name,
        url,
        auth,
        headerName = null,
        headerPrefix = null,
        apiKey,
        tools,
        oauth = null,
      },
    ) {
      text(url, 'url');
      text(auth, 'auth');
      const label = nameOf(name);
      if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
      const current = await adapter.first(
        'SELECT name, url, auth, key_id, secret_ciphertext FROM custom_mcp_servers WHERE workspace_id = ? AND id = ?',
        [workspaceId, serverId],
      );
      if (!current) return null;
      const nameTaken = async () =>
        Boolean(
          await adapter.first(
            'SELECT id FROM custom_mcp_servers WHERE workspace_id = ? AND name = ? AND id <> ?',
            [workspaceId, label, serverId],
          ),
        );
      if (await nameTaken()) throw new TypeError('Name already used');
      let sealed =
        current.key_id === null || current.key_id === undefined
          ? null
          : { keyId: current.key_id, ciphertext: current.secret_ciphertext };
      if (apiKey === null) sealed = null;
      else if (apiKey !== undefined)
        sealed = await ring().encrypt(
          text(apiKey, 'apiKey'),
          mcpServerAad(workspaceId, serverId),
        );
      try {
        await adapter.run(
          `UPDATE custom_mcp_servers SET name = ?, url = ?, auth = ?, header_name = ?, header_prefix = ?, key_id = ?, secret_ciphertext = ?, tools = ?, oauth = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?`,
          [
            label,
            url,
            auth,
            headerName,
            headerPrefix,
            sealed?.keyId ?? null,
            sealed?.ciphertext ?? null,
            JSON.stringify(tools),
            oauth ? JSON.stringify(oauth) : null,
            now(),
            workspaceId,
            serverId,
          ],
        );
      } catch (error) {
        if (await nameTaken()) throw new TypeError('Name already used');
        throw error;
      }
      return {
        previous: { name: current.name, url: current.url, auth: current.auth },
      };
    },
    // With its key decrypted, to call it. null when it is not one of this workspace's servers.
    async getCustomMcpServer(workspaceId, serverId) {
      if (typeof workspaceId !== 'string' || typeof serverId !== 'string')
        return null;
      const row = await adapter.first(
        'SELECT * FROM custom_mcp_servers WHERE workspace_id = ? AND id = ?',
        [workspaceId, serverId],
      );
      if (!row) return null;
      const apiKey =
        row.key_id === null || row.key_id === undefined
          ? undefined
          : await ring().decrypt(
              { keyId: row.key_id, ciphertext: row.secret_ciphertext },
              mcpServerAad(workspaceId, serverId),
            );
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        url: row.url,
        auth: row.auth,
        headerName: row.header_name ?? null,
        headerPrefix: row.header_prefix ?? null,
        apiKey,
        tools: toolsOf(row.tools),
        oauth: oauthOf(row.oauth),
      };
    },
    // The tools a DCR OAuth server listed for a newly connected account. false when the server is gone.
    async setCustomMcpServerTools(workspaceId, serverId, tools) {
      if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
      return (
        changed(
          await adapter.run(
            'UPDATE custom_mcp_servers SET tools = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
            [JSON.stringify(tools), now(), workspaceId, serverId],
          ),
        ) > 0
      );
    },
    async listCustomMcpServers(workspaceId) {
      return (
        await adapter.all(
          'SELECT id, slug, name, url, auth, header_name, header_prefix, key_id, tools, oauth, created_at, updated_at FROM custom_mcp_servers WHERE workspace_id = ? ORDER BY name, id',
          [workspaceId],
        )
      ).map(mcpServerOf);
    },
    async deleteCustomMcpServer(workspaceId, serverId) {
      const current = await adapter.first(
        'SELECT name FROM custom_mcp_servers WHERE workspace_id = ? AND id = ?',
        [workspaceId, serverId],
      );
      if (!current) return null;
      const result = await adapter.run(
        'DELETE FROM custom_mcp_servers WHERE workspace_id = ? AND id = ?',
        [workspaceId, serverId],
      );
      if (!changed(result)) return null;
      // Its OAuth connections and sign-ins in progress go with it: nothing could use them.
      const provider = `mcp:${serverId}`;
      const connections = changed(
        await adapter.run(
          'DELETE FROM oauth_connections WHERE workspace_id = ? AND provider = ?',
          [workspaceId, provider],
        ),
      );
      await adapter.run(
        'DELETE FROM oauth_states WHERE workspace_id = ? AND provider = ?',
        [workspaceId, provider],
      );
      return { name: current.name, connections };
    },
    async getOAuthProvider(provider) {
      const keys = ring();
      if (typeof provider !== 'string') return null;
      const row = await adapter.first(
        'SELECT provider, client_id, key_id, client_secret_ciphertext, scopes, enabled FROM oauth_providers WHERE provider = ?',
        [provider],
      );
      if (!row) return null;
      const clientSecret = await keys.decrypt(
        { keyId: row.key_id, ciphertext: row.client_secret_ciphertext },
        providerAad(provider),
      );
      return {
        provider: row.provider,
        clientId: row.client_id,
        clientSecret,
        scopes: splitScopes(row.scopes),
        enabled: Number(row.enabled) === 1,
      };
    },
    async listOAuthProviders() {
      const rows = await adapter.all(
        'SELECT provider, client_id, scopes, enabled, updated_at FROM oauth_providers ORDER BY provider',
        [],
      );
      return rows.map((row) => ({
        provider: row.provider,
        client_id: row.client_id,
        scopes: splitScopes(row.scopes),
        enabled: Number(row.enabled) === 1,
        updated_at: row.updated_at,
      }));
    },
    async deleteOAuthProvider(provider) {
      await adapter.run('DELETE FROM oauth_providers WHERE provider = ?', [
        provider,
      ]);
    },
    // One-use authorization state. Only the hash of the state is stored; the PKCE verifier is encrypted.
    // `source` says who started the flow: 'api' (a workspace key, the URL handed to a person), 'dashboard' (the admin dashboard) or 'member' (the member dashboard).
    // `integration` and `scopes` (the scopes asked for) are null and [] for a state created before per-integration connections (migration 0002).
    async createOAuthState({
      stateHash,
      workspaceId,
      provider,
      label,
      verifier,
      expiresAt,
      source = 'api',
      connectionId = null,
      oauthApp = null,
      oauthClientId = null,
      purpose = null,
      approvalId = null,
      integration = null,
      scopes = [],
    }) {
      const keys = ring();
      if (!['api', 'dashboard', 'member'].includes(source))
        throw new TypeError('source must be api, dashboard or member');
      await adapter.run('DELETE FROM oauth_states WHERE expires_at < ?', [
        now(),
      ]);
      const sealed = await keys.encrypt(
        text(verifier, 'verifier'),
        stateAad(text(stateHash, 'stateHash')),
      );
      await adapter.run(
        'INSERT INTO oauth_states (state_hash, workspace_id, provider, label, source, key_id, verifier_ciphertext, expires_at, connection_id, oauth_app, oauth_client_id, purpose, approval_id, integration, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          stateHash,
          workspaceId,
          provider,
          label,
          source,
          sealed.keyId,
          sealed.ciphertext,
          text(expiresAt, 'expiresAt'),
          optionalText(connectionId),
          ...appOf(oauthApp, oauthClientId),
          optionalText(purpose),
          optionalText(approvalId),
          optionalText(integration),
          scopes.join(' '),
        ],
      );
    },
    // Deletes the row whatever happens, so a state works once.
    async consumeOAuthState(stateHash, nowIso) {
      const keys = ring();
      if (typeof stateHash !== 'string') return null;
      const row = await adapter.first(
        'DELETE FROM oauth_states WHERE state_hash = ? RETURNING workspace_id, provider, label, source, key_id, verifier_ciphertext, expires_at, connection_id, oauth_app, oauth_client_id, purpose, approval_id, integration, scopes',
        [stateHash],
      );
      if (!row || row.expires_at < nowIso) return null;
      const verifier = await keys.decrypt(
        { keyId: row.key_id, ciphertext: row.verifier_ciphertext },
        stateAad(stateHash),
      );
      // connectionId is null for a state created before end-user connections (migration 0010).
      return {
        workspaceId: row.workspace_id,
        provider: row.provider,
        label: row.label,
        verifier,
        source: row.source,
        connectionId: row.connection_id ?? null,
        oauthApp: row.oauth_app ?? null,
        oauthClientId: row.oauth_client_id ?? null,
        purpose: row.purpose ?? null,
        approvalId: row.approval_id ?? null,
        integration: row.integration ?? null,
        scopes: splitScopes(row.scopes),
      };
    },
    // Connects an account: an account already connected in this workspace for this integration is refreshed (tokens and scopes replaced, status active, label kept);
    // a new one takes `label`, or `label 2`, `label 3`… when taken. Two connects racing on the same account or label are settled by the unique
    // constraints: the loser looks again and retries once, so neither fails.
    async upsertConnection({
      workspaceId,
      provider,
      integration,
      label,
      accountRef,
      scopes,
      tokens,
      oauthApp = null,
      oauthClientId = null,
    }) {
      const keys = ring();
      text(accountRef, 'accountRef');
      text(integration, 'integration');
      const app = appOf(oauthApp, oauthClientId);
      const seal = (connectionId, value) =>
        keys.encrypt(
          JSON.stringify(value),
          connectionAad(workspaceId, connectionId),
        );
      // Only workspace accounts (user ''): dashboard flows and states from before end-user connections.
      const lookup = () =>
        adapter.first(
          "SELECT id, label FROM oauth_connections WHERE workspace_id = ? AND user_id = '' AND provider = ? AND integration = ? AND account_ref = ?",
          [workspaceId, provider, integration, accountRef],
        );
      const reconnect = async (existing) => {
        const sealed = await seal(existing.id, tokens);
        await adapter.run(
          `UPDATE oauth_connections SET status = 'active', last_error_code = NULL, scopes = ?, key_id = ?, tokens_ciphertext = ?, access_expires_at = ?,
          token_version = token_version + 1, status_reason = NULL, oauth_app = ?, oauth_client_id = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`,
          [
            scopes.join(' '),
            sealed.keyId,
            sealed.ciphertext,
            tokens.expiresAt ?? null,
            ...app,
            now(),
            existing.id,
            workspaceId,
          ],
        );
        return { id: existing.id, label: existing.label, reconnected: true };
      };
      const insertNew = async () => {
        const chosen = await store.chooseLabel({
          workspaceId,
          userId: '',
          provider,
          integration,
          base: label,
        });
        const connectionId = id();
        const sealed = await seal(connectionId, tokens);
        const stamp = now();
        await adapter.run(
          `INSERT INTO oauth_connections (id, workspace_id, provider, integration, label, account_ref, status, scopes, key_id, tokens_ciphertext, access_expires_at, token_version, oauth_app, oauth_client_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          [
            connectionId,
            workspaceId,
            provider,
            integration,
            chosen,
            accountRef,
            scopes.join(' '),
            sealed.keyId,
            sealed.ciphertext,
            tokens.expiresAt ?? null,
            ...app,
            stamp,
            stamp,
          ],
        );
        return { id: connectionId, label: chosen, reconnected: false };
      };
      const existing = await lookup();
      if (existing) return reconnect(existing);
      try {
        return await insertNew();
      } catch (error) {
        const raced = await lookup();
        if (raced) return reconnect(raced);
        return insertNew();
      }
    },
    // `userId` undefined lists every user's connections (admin); '' is the workspace accounts.
    async listConnections(workspaceId, { userId } = {}) {
      const byUser = userId === undefined ? '' : ' AND user_id = ?';
      const rows = await adapter.all(
        `SELECT ${SUMMARY} FROM oauth_connections WHERE workspace_id = ?${byUser} ORDER BY provider, integration, user_id, label`,
        userId === undefined ? [workspaceId] : [workspaceId, userId],
      );
      return rows.map(summaryOf);
    },
    async getConnectionSummary(workspaceId, connectionId) {
      const row = await adapter.first(
        `SELECT ${SUMMARY} FROM oauth_connections WHERE workspace_id = ? AND id = ?`,
        [workspaceId, connectionId],
      );
      return row ? summaryOf(row) : null;
    },
    async createPendingConnection({
      workspaceId,
      userId,
      provider,
      integration,
      requestedLabel,
      expiresAt,
      oauthApp = null,
      oauthClientId = null,
    }) {
      const connectionId = id();
      const stamp = now();
      await adapter.run(
        `INSERT INTO oauth_connections (id, workspace_id, user_id, provider, integration, requested_label, status, scopes, expires_at, oauth_app, oauth_client_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, ?, ?)`,
        [
          connectionId,
          workspaceId,
          userId,
          provider,
          text(integration, 'integration'),
          optionalText(requestedLabel),
          text(expiresAt, 'expiresAt'),
          ...appOf(oauthApp, oauthClientId),
          stamp,
          stamp,
        ],
      );
      return { id: connectionId };
    },
    async pruneStaleConnections(workspaceId, beforeIso) {
      return changed(
        await adapter.run(
          "DELETE FROM oauth_connections WHERE workspace_id = ? AND status IN ('pending', 'failed') AND created_at < ?",
          [workspaceId, beforeIso],
        ),
      );
    },
    // `label` is final: the caller chose it with chooseLabel. `accountRef` is null when the provider cannot say who signed in (custom MCP servers).
    async activateConnection({
      workspaceId,
      connectionId,
      accountRef,
      scopes,
      tokens,
      label,
    }) {
      const sealed = await ring().encrypt(
        JSON.stringify(tokens),
        connectionAad(workspaceId, connectionId),
      );
      const result = await adapter.run(
        `UPDATE oauth_connections SET status = 'active', status_reason = NULL, last_error_code = NULL, expires_at = NULL, label = ?, account_ref = ?, scopes = ?,
        key_id = ?, tokens_ciphertext = ?, access_expires_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`,
        [
          nameOf(label),
          optionalText(accountRef),
          scopes.join(' '),
          sealed.keyId,
          sealed.ciphertext,
          tokens.expiresAt ?? null,
          now(),
          workspaceId,
          connectionId,
        ],
      );
      // null: the pending row was deleted meanwhile, so nothing was connected.
      return changed(result)
        ? { id: connectionId, label: nameOf(label), reconnected: false }
        : null;
    },
    async failConnection(workspaceId, connectionId, reason) {
      await adapter.run(
        "UPDATE oauth_connections SET status = 'failed', status_reason = ?, expires_at = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?",
        [text(reason, 'reason'), now(), workspaceId, connectionId],
      );
    },
    // `base`, else `base 2`, `base 3`…: unique within one user, provider and integration.
    async chooseLabel({ workspaceId, userId, provider, integration, base }) {
      const taken = new Set(
        (
          await adapter.all(
            'SELECT label FROM oauth_connections WHERE workspace_id = ? AND user_id = ? AND provider = ? AND integration = ? AND label IS NOT NULL',
            [workspaceId, userId, provider, integration],
          )
        ).map((row) => row.label),
      );
      const name = nameOf(base);
      let chosen = name;
      for (let n = 2; taken.has(chosen); n += 1) chosen = `${name} ${n}`;
      return chosen;
    },
    async findConnectionByAccount({
      workspaceId,
      userId,
      provider,
      integration,
      accountRef,
    }) {
      const row = await adapter.first(
        'SELECT id, label FROM oauth_connections WHERE workspace_id = ? AND user_id = ? AND provider = ? AND integration = ? AND account_ref = ?',
        [workspaceId, userId, provider, integration, accountRef],
      );
      return row ? { id: row.id, label: row.label } : null;
    },
    // Usable copies of one provider account in any workspace: a grant is revoked only when none is left.
    async countAccountCopies({ provider, accountRef, exceptId }) {
      const row = await adapter.first(
        "SELECT COUNT(*) AS n FROM oauth_connections WHERE provider = ? AND account_ref = ? AND id <> ? AND status IN ('active', 'needs_reauth')",
        [provider, accountRef, exceptId],
      );
      return Number(row?.n ?? 0);
    },
    async getConnection(workspaceId, connectionId) {
      const keys = ring();
      if (typeof workspaceId !== 'string' || typeof connectionId !== 'string')
        return null;
      const row = await adapter.first(
        `SELECT id, user_id, provider, integration, label, account_ref, status, scopes, last_error_code, oauth_app, oauth_client_id, approval_signin, created_at, updated_at, key_id, tokens_ciphertext, token_version
        FROM oauth_connections WHERE workspace_id = ? AND id = ?`,
        [workspaceId, connectionId],
      );
      if (!row) return null;
      const { key_id, tokens_ciphertext, ...rest } = row;
      // Pending and failed rows have no tokens yet.
      const tokens = tokens_ciphertext
        ? JSON.parse(
            await keys.decrypt(
              { keyId: key_id, ciphertext: tokens_ciphertext },
              connectionAad(workspaceId, connectionId),
            ),
          )
        : null;
      return {
        ...rest,
        scopes: splitScopes(rest.scopes),
        token_version: Number(rest.token_version),
        tokens,
      };
    },
    async renameConnection(workspaceId, connectionId, label) {
      const current = await adapter.first(
        'SELECT provider, integration, user_id, label FROM oauth_connections WHERE workspace_id = ? AND id = ?',
        [workspaceId, connectionId],
      );
      if (!current) throw new TypeError('Connection not found');
      const next = nameOf(label);
      const clash = await adapter.first(
        'SELECT id FROM oauth_connections WHERE workspace_id = ? AND user_id = ? AND provider = ? AND integration = ? AND label = ? AND id <> ?',
        [
          workspaceId,
          current.user_id,
          current.provider,
          current.integration,
          next,
          connectionId,
        ],
      );
      if (clash) throw new TypeError('Label already used');
      try {
        await adapter.run(
          'UPDATE oauth_connections SET label = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
          [next, now(), workspaceId, connectionId],
        );
      } catch (error) {
        // A rename racing another to the same label loses on the unique constraint: report it as the label being taken.
        const taken = await adapter.first(
          'SELECT id FROM oauth_connections WHERE workspace_id = ? AND user_id = ? AND provider = ? AND integration = ? AND label = ? AND id <> ?',
          [
            workspaceId,
            current.user_id,
            current.provider,
            current.integration,
            next,
            connectionId,
          ],
        );
        if (taken) throw new TypeError('Label already used');
        throw error;
      }
      return { previous: current.label };
    },
    // Replaces the stored scopes (for when an integration stops using some); false when there is no such connection.
    async narrowConnectionScopes({ workspaceId, connectionId, scopes }) {
      return (
        changed(
          await adapter.run(
            'UPDATE oauth_connections SET scopes = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
            [scopes.join(' '), now(), workspaceId, connectionId],
          ),
        ) > 0
      );
    },
    async deleteConnection(workspaceId, connectionId) {
      const current = await adapter.first(
        'SELECT provider, integration, label FROM oauth_connections WHERE workspace_id = ? AND id = ?',
        [workspaceId, connectionId],
      );
      if (!current) return null;
      await adapter.run(
        'DELETE FROM oauth_connections WHERE workspace_id = ? AND id = ?',
        [workspaceId, connectionId],
      );
      return {
        provider: current.provider,
        integration: current.integration,
        label: current.label,
      };
    },
    // Both return true only for the caller that changed the status, so one caller reports the transition (audit, webhook).
    // With `tokenVersion` the status changes only while the connection still holds that token version, so a refresh that saved in between wins.
    async markConnection(
      workspaceId,
      connectionId,
      status,
      errorCode,
      tokenVersion,
    ) {
      const versioned = tokenVersion !== undefined;
      return (
        changed(
          await adapter.run(
            `UPDATE oauth_connections SET status = ?, last_error_code = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND status <> ?${versioned ? ' AND token_version = ?' : ''}`,
            [
              text(status, 'status'),
              optionalText(errorCode),
              now(),
              workspaceId,
              connectionId,
              status,
              ...(versioned ? [tokenVersion] : []),
            ],
          ),
        ) > 0
      );
    },
    async markConnectionAppChanged(workspaceId, connectionId) {
      return (
        changed(
          await adapter.run(
            "UPDATE oauth_connections SET status = 'needs_reauth', status_reason = 'oauth_app_changed', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'active'",
            [now(), workspaceId, connectionId],
          ),
        ) > 0
      );
    },
    // Compare and set: only the caller that saw `expectedVersion` writes; everyone else re-reads. A save reactivates a connection, except one
    // an app change expired (status_reason oauth_app_changed): that needs a reconnect, which clears the reason.
    async saveRefreshedTokens(
      workspaceId,
      connectionId,
      expectedVersion,
      tokens,
    ) {
      const keys = ring();
      const sealed = await keys.encrypt(
        JSON.stringify(tokens),
        connectionAad(workspaceId, connectionId),
      );
      const result = await adapter.run(
        `UPDATE oauth_connections SET status = CASE WHEN status_reason = 'oauth_app_changed' THEN status ELSE 'active' END, last_error_code = CASE WHEN status_reason = 'oauth_app_changed' THEN last_error_code ELSE NULL END, key_id = ?, tokens_ciphertext = ?, access_expires_at = ?, token_version = token_version + 1, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND token_version = ?`,
        [
          sealed.keyId,
          sealed.ciphertext,
          tokens.expiresAt ?? null,
          now(),
          connectionId,
          workspaceId,
          expectedVersion,
        ],
      );
      return changed(result) > 0;
    },
    async recordExecution(event) {
      if (!PRINCIPALS.includes(event?.principal))
        throw new TypeError('principal must be operator or workspace');
      if (!OUTCOMES.includes(event.outcome))
        throw new TypeError('outcome must be success or error');
      const channel = event.channel ?? 'http';
      if (!CHANNELS.includes(channel))
        throw new TypeError('channel must be http or mcp');
      // The caller may choose the id, so it can return it with the call's result.
      const row = {
        id: event.id === undefined ? id() : text(event.id, 'id'),
        toolId: text(event.toolId, 'toolId'),
        startedAt: text(event.startedAt, 'startedAt'),
      };
      await adapter.run(
        `INSERT INTO executions (id, schema_version, principal, workspace_id, api_key_id, tool_id, outcome, error_code, http_status, provider_attempts, duration_ms, started_at, channel, connection_id, client)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          event.principal,
          optionalText(event.workspaceId),
          optionalText(event.apiKeyId),
          row.toolId,
          event.outcome,
          optionalText(event.errorCode),
          integer(event.httpStatus, 'httpStatus'),
          integer(event.providerAttempts, 'providerAttempts'),
          integer(event.durationMs, 'durationMs'),
          row.startedAt,
          channel,
          optionalText(event.connectionId),
          optionalText(event.client)?.slice(0, 200) ?? null,
        ],
      );
      return { id: row.id };
    },
    async recordAuditEvent(event) {
      const row = {
        id: id(),
        action: text(event?.action, 'action'),
        actor: text(event.actor, 'actor'),
      };
      await adapter.run(
        'INSERT INTO audit_events (id, workspace_id, action, target_id, actor, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          row.id,
          optionalText(event.workspaceId),
          row.action,
          optionalText(event.targetId),
          row.actor,
          event.details == null ? null : JSON.stringify(event.details),
          now(),
        ],
      );
      return { id: row.id };
    },
    // Write idempotency keys: 24 hour claims on (workspace, key). Only a fingerprint and the outcome's ids are kept.
    async claimIdempotencyKey({ workspaceId, key, fingerprint, toolId }) {
      await adapter.run(
        'DELETE FROM idempotency_keys WHERE workspace_id = ? AND created_at < ?',
        [text(workspaceId, 'workspaceId'), ago(IDEMPOTENCY_TTL_MS)],
      );
      const result = await adapter.run(
        `INSERT INTO idempotency_keys (workspace_id, key, fingerprint, tool_id, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, key) DO NOTHING`,
        [
          workspaceId,
          text(key, 'key'),
          text(fingerprint, 'fingerprint'),
          text(toolId, 'toolId'),
          now(),
        ],
      );
      if (changed(result)) return { claimed: true };
      return {
        claimed: false,
        existing: await store.getIdempotencyKey(workspaceId, key),
      };
    },
    async getIdempotencyKey(workspaceId, key) {
      const row = await adapter.first(
        'SELECT * FROM idempotency_keys WHERE workspace_id = ? AND key = ? AND created_at >= ?',
        [workspaceId, key, ago(IDEMPOTENCY_TTL_MS)],
      );
      return (
        row && {
          key: row.key,
          fingerprint: row.fingerprint,
          toolId: row.tool_id,
          executionId: row.execution_id,
          httpStatus: row.http_status,
          errorCode: row.error_code,
          approvalId: row.approval_id ?? null,
          createdAt: row.created_at,
          finishedAt: row.finished_at,
        }
      );
    },
    async finishIdempotencyKey(
      workspaceId,
      key,
      {
        executionId = null,
        httpStatus = null,
        errorCode = null,
        approvalId = null,
      } = {},
    ) {
      await adapter.run(
        'UPDATE idempotency_keys SET execution_id = ?, http_status = ?, error_code = ?, approval_id = ?, finished_at = ? WHERE workspace_id = ? AND key = ? AND finished_at IS NULL',
        [
          executionId,
          httpStatus,
          errorCode,
          approvalId,
          now(),
          workspaceId,
          key,
        ],
      );
    },
    async releaseIdempotencyKey(workspaceId, key) {
      await adapter.run(
        'DELETE FROM idempotency_keys WHERE workspace_id = ? AND key = ? AND finished_at IS NULL',
        [workspaceId, key],
      );
    },
    // Write approvals. The input is sealed (AAD binds it to workspace and approval) and erased once the approval leaves 'pending'.
    // `approver` 'owner' (#21): null when the OAuth connection has no account_ref or is not in the workspace. 'members' (#77): `connectionId`
    // is the key connection the call resolved to (credentialRef's id) and there is no account_ref.
    async createApproval({
      workspaceId,
      userId,
      apiKeyId,
      toolId,
      connectionId,
      input,
      idempotencyKey,
      fingerprint,
      ttlMs,
      approver = 'owner',
    }) {
      const keys = ring();
      text(workspaceId, 'workspaceId');
      text(connectionId, 'connectionId');
      if (approver !== 'owner' && approver !== 'members')
        throw new TypeError('approver must be owner or members');
      const connection =
        approver === 'members'
          ? { account_ref: null }
          : await adapter.first(
              'SELECT account_ref FROM oauth_connections WHERE workspace_id = ? AND id = ?',
              [workspaceId, connectionId],
            );
      if (approver === 'owner' && !connection?.account_ref) return null;
      await adapter.run(
        "DELETE FROM approvals WHERE workspace_id = ? AND ((status <> 'pending' AND created_at < ?) OR (status = 'pending' AND expires_at < ?))",
        [workspaceId, ago(APPROVAL_PURGE_MS), ago(APPROVAL_PURGE_MS)],
      );
      const approvalId = `apr_${id()}`;
      const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
      const sealed = await keys.encrypt(
        JSON.stringify(input),
        approvalAad(workspaceId, approvalId),
      );
      const stamp = Date.now();
      const expiresAt = new Date(stamp + ttlMs).toISOString();
      await adapter.run(
        `INSERT INTO approvals (id, workspace_id, user_id, api_key_id, tool_id, connection_id, account_ref, key_id, input_ciphertext, idempotency_key, fingerprint, token_hash, status, created_at, expires_at, approver)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        [
          approvalId,
          workspaceId,
          typeof userId === 'string' ? userId : text(userId, 'userId'),
          text(apiKeyId, 'apiKeyId'),
          text(toolId, 'toolId'),
          connectionId,
          connection.account_ref,
          sealed.keyId,
          sealed.ciphertext,
          text(idempotencyKey, 'idempotencyKey'),
          text(fingerprint, 'fingerprint'),
          await hash(token),
          new Date(stamp).toISOString(),
          expiresAt,
          approver,
        ],
      );
      return { id: approvalId, token, expiresAt };
    },
    async getApproval(workspaceId, approvalId) {
      return approvalOf(
        await adapter.first(
          `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE workspace_id = ? AND id = ?`,
          [workspaceId, approvalId],
        ),
      );
    },
    async findApprovalByToken(approvalId, token) {
      if (typeof approvalId !== 'string' || typeof token !== 'string')
        return null;
      return approvalOf(
        await adapter.first(
          `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ? AND token_hash = ?`,
          [approvalId, await hash(token)],
        ),
      );
    },
    async getApprovalInput(workspaceId, approvalId) {
      const row = await adapter.first(
        'SELECT key_id, input_ciphertext FROM approvals WHERE workspace_id = ? AND id = ?',
        [workspaceId, approvalId],
      );
      if (!row?.input_ciphertext) return null;
      return JSON.parse(
        await ring().decrypt(
          { keyId: row.key_id, ciphertext: row.input_ciphertext },
          approvalAad(workspaceId, approvalId),
        ),
      );
    },
    // Compare-and-set: true only for the caller that moved the row from `from` to `to`. Any status other than 'pending' erases the input.
    // `decidedBy` (a member's user id) is written only when given, so a later outcome write keeps it.
    async settleApproval(
      workspaceId,
      approvalId,
      {
        from = 'pending',
        to,
        executionId = null,
        httpStatus = null,
        errorCode = null,
        decidedBy = null,
      },
    ) {
      const erase =
        to === 'pending' ? '' : ', key_id = NULL, input_ciphertext = NULL';
      const decided = decidedBy === null ? '' : ', decided_by = ?';
      return (
        changed(
          await adapter.run(
            `UPDATE approvals SET status = ?, execution_id = ?, http_status = ?, error_code = ?, settled_at = ?${erase}${decided} WHERE workspace_id = ? AND id = ? AND status = ?`,
            [
              to,
              executionId,
              httpStatus,
              errorCode,
              now(),
              ...(decidedBy === null ? [] : [text(decidedBy, 'decidedBy')]),
              workspaceId,
              approvalId,
              from,
            ],
          ),
        ) > 0
      );
    },
    // Newest first, never the input. `status` narrows to one stored status; `before` ({ createdAt, id }) continues a page.
    async listApprovals(
      workspaceId,
      { approver = 'members', status, limit = 50, before } = {},
    ) {
      const where = ['workspace_id = ?', 'approver = ?'];
      const values = [text(workspaceId, 'workspaceId'), approver];
      if (status !== undefined) {
        where.push('status = ?');
        values.push(status);
      }
      if (before) {
        where.push('(created_at < ? OR (created_at = ? AND id < ?))');
        values.push(before.createdAt, before.createdAt, before.id);
      }
      const rows = await adapter.all(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...values, Math.max(1, Math.min(200, Number(limit) || 50))],
      );
      return rows.map(approvalOf);
    },
    async getToolPolicies(workspaceId) {
      const rows = await adapter.all(
        'SELECT tool_id, approval FROM workspace_tool_policies WHERE workspace_id = ?',
        [workspaceId],
      );
      return Object.fromEntries(rows.map((row) => [row.tool_id, row.approval]));
    },
    // `approval`: 'required', 'none' or null (delete). Returns the previous value or null.
    async setToolPolicy(workspaceId, toolId, approval) {
      if (approval !== null && !['required', 'none'].includes(approval))
        throw new TypeError('approval must be required, none or null');
      const before = await adapter.first(
        'SELECT approval FROM workspace_tool_policies WHERE workspace_id = ? AND tool_id = ?',
        [workspaceId, text(toolId, 'toolId')],
      );
      if (approval === null)
        await adapter.run(
          'DELETE FROM workspace_tool_policies WHERE workspace_id = ? AND tool_id = ?',
          [workspaceId, toolId],
        );
      else
        await adapter.run(
          `INSERT INTO workspace_tool_policies (workspace_id, tool_id, approval, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace_id, tool_id) DO UPDATE SET approval = excluded.approval, updated_at = excluded.updated_at`,
          [workspaceId, toolId, approval, now()],
        );
      return before?.approval ?? null;
    },
    async setConnectionApprovalSignin(workspaceId, connectionId, value) {
      if (!['restricted', 'quick'].includes(value))
        throw new TypeError('approval sign-in must be restricted or quick');
      const before = await adapter.first(
        'SELECT approval_signin FROM oauth_connections WHERE workspace_id = ? AND id = ?',
        [workspaceId, connectionId],
      );
      if (!before) throw new TypeError('Connection not found');
      await adapter.run(
        'UPDATE oauth_connections SET approval_signin = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
        [value, now(), workspaceId, connectionId],
      );
      return before.approval_signin;
    },
    async listExecutions({ limit = 50, ...filter } = {}) {
      const { where, values } = filterOf('started_at', filter);
      return adapter.all(
        `SELECT * FROM executions ${where} ORDER BY started_at DESC, id DESC LIMIT ?`,
        [...values, limitOf(limit)],
      );
    },
    async summarizeUsage({ groupBy, ...filter } = {}) {
      if (!Object.hasOwn(GROUPS, groupBy))
        throw new TypeError(
          `groupBy must be one of: ${Object.keys(GROUPS).join(', ')}`,
        );
      const { where, values } = filterOf('started_at', filter);
      const rows = await adapter.all(
        `SELECT ${GROUPS[groupBy]} AS "key", COUNT(*) AS count,
        SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END) AS success,
        SUM(CASE WHEN outcome = 'success' THEN 0 ELSE 1 END) AS error,
        AVG(duration_ms) AS avg_duration_ms
        FROM executions ${where} ${where ? 'AND' : 'WHERE'} (error_code IS NULL OR error_code <> 'idempotent_replay') GROUP BY ${GROUPS[groupBy]} ORDER BY ${GROUPS[groupBy]}${groupBy === 'client' ? ` LIMIT ${MAX_USAGE_GROUPS}` : ''}`,
        values,
      );
      return rows.map((row) => ({
        key: row.key,
        count: Number(row.count),
        success: Number(row.success),
        error: Number(row.error),
        avg_duration_ms: Math.round(Number(row.avg_duration_ms)),
      }));
    },
    async listAuditEvents({ limit = 50, ...filter } = {}) {
      const { where, values } = filterOf('created_at', filter);
      const rows = await adapter.all(
        `SELECT * FROM audit_events ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
        [...values, limitOf(limit)],
      );
      return rows.map((row) => ({
        ...row,
        details: row.details == null ? null : JSON.parse(row.details),
      }));
    },
    async pruneExecutions(before) {
      return prune('DELETE FROM executions WHERE started_at < ?', before);
    },
    async pruneAuditEvents(before) {
      return prune('DELETE FROM audit_events WHERE created_at < ?', before);
    },
    // Pending and failed connection rows older than `beforeIso` in every workspace (the daily background task).
    async pruneAllStaleConnections(beforeIso) {
      return prune(
        "DELETE FROM oauth_connections WHERE status IN ('pending', 'failed') AND created_at < ?",
        beforeIso,
      );
    },
    // Pending approvals past their expiry, oldest first, for the background sweep (which settles each with a compare-and-set).
    async listExpiredApprovals(nowIso, limit = 50) {
      const rows = await adapter.all(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE status = 'pending' AND expires_at < ? ORDER BY expires_at, id LIMIT ?`,
        [text(nowIso, 'now'), limitOf(limit)],
      );
      return rows.map(approvalOf);
    },
    // A daily task's turn: true for the one caller that moves `name` past `dueIso` (the latest scheduled time), false when it already ran.
    async claimDailyRun(name, dueIso, nowIso) {
      await adapter.run(
        "INSERT INTO background_runs (name, last_run_at) VALUES (?, '') ON CONFLICT (name) DO NOTHING",
        [text(name, 'name')],
      );
      return (
        changed(
          await adapter.run(
            'UPDATE background_runs SET last_run_at = ? WHERE name = ? AND last_run_at < ?',
            [text(nowIso, 'now'), name, text(dueIso, 'due')],
          ),
        ) > 0
      );
    },
    // Webhooks (#37): one subscription per workspace. `events` is a list of event names, stored space-separated. The signing secret is
    // sealed (AAD binds it to the workspace) and only getWebhookSecret reads it back. The caller generates secrets.
    async getWebhookSubscription(workspaceId) {
      if (typeof workspaceId !== 'string') return null;
      return webhookSubscriptionOf(
        await adapter.first(
          'SELECT url, events, enabled, created_at, updated_at FROM webhook_subscriptions WHERE workspace_id = ?',
          [workspaceId],
        ),
      );
    },
    // Creates (sealing `secret`) or updates the subscription; an update keeps the secret. Returns { subscription, created, previous }.
    async putWebhookSubscription(
      workspaceId,
      { url, events, enabled = true, secret },
    ) {
      const keys = ring();
      text(workspaceId, 'workspaceId');
      text(url, 'url');
      if (
        !Array.isArray(events) ||
        !events.length ||
        events.some(
          (event) => typeof event !== 'string' || !event || event.includes(' '),
        )
      )
        throw new TypeError('events must be a non-empty array of names');
      const previous = await store.getWebhookSubscription(workspaceId);
      const stamp = now();
      let created = false;
      if (!previous) {
        const sealed = await keys.encrypt(
          text(secret, 'secret'),
          webhookAad(workspaceId),
        );
        created =
          changed(
            await adapter.run(
              `INSERT INTO webhook_subscriptions (workspace_id, url, events, enabled, key_id, secret_ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace_id) DO NOTHING`,
              [
                workspaceId,
                url,
                events.join(' '),
                enabled ? 1 : 0,
                sealed.keyId,
                sealed.ciphertext,
                stamp,
                stamp,
              ],
            ),
          ) > 0;
      }
      // Lost a race with another create: that one's secret stands, and this call is an update that returns none.
      if (!created)
        await adapter.run(
          'UPDATE webhook_subscriptions SET url = ?, events = ?, enabled = ?, updated_at = ? WHERE workspace_id = ?',
          [url, events.join(' '), enabled ? 1 : 0, stamp, workspaceId],
        );
      return {
        subscription: await store.getWebhookSubscription(workspaceId),
        created,
        previous,
      };
    },
    // Replaces the secret at once (no overlap). False when the workspace has no subscription.
    async rotateWebhookSecret(workspaceId, secret) {
      const sealed = await ring().encrypt(
        text(secret, 'secret'),
        webhookAad(text(workspaceId, 'workspaceId')),
      );
      return (
        changed(
          await adapter.run(
            'UPDATE webhook_subscriptions SET key_id = ?, secret_ciphertext = ?, updated_at = ? WHERE workspace_id = ?',
            [sealed.keyId, sealed.ciphertext, now(), workspaceId],
          ),
        ) > 0
      );
    },
    // The subscription with its unsealed secret, for signing only. Null when there is none.
    async getWebhookSecret(workspaceId) {
      const row = await adapter.first(
        'SELECT url, events, enabled, created_at, updated_at, key_id, secret_ciphertext FROM webhook_subscriptions WHERE workspace_id = ?',
        [workspaceId],
      );
      if (!row) return null;
      return {
        ...webhookSubscriptionOf(row),
        secret: await ring().decrypt(
          { keyId: row.key_id, ciphertext: row.secret_ciphertext },
          webhookAad(workspaceId),
        ),
      };
    },
    // Deletes the subscription and its pending deliveries. False when there was none.
    async deleteWebhookSubscription(workspaceId) {
      const deleted =
        changed(
          await adapter.run(
            'DELETE FROM webhook_subscriptions WHERE workspace_id = ?',
            [workspaceId],
          ),
        ) > 0;
      if (deleted)
        await adapter.run(
          "DELETE FROM webhook_deliveries WHERE workspace_id = ? AND status = 'pending'",
          [workspaceId],
        );
      return deleted;
    },
    // Adds an event to the outbox only when the workspace has an enabled subscription listing `type`, in one statement. `webhook.test` (the test
    // action) needs only a subscription: a disabled one then fails at send time. Returns the delivery id (the webhook-id), or null.
    async enqueueWebhookEvent({ workspaceId, type, payload }) {
      const deliveryId = `msg_${id().replaceAll('-', '')}`;
      const stamp = now();
      const result = await adapter.run(
        `INSERT INTO webhook_deliveries (id, workspace_id, event_type, payload, status, attempts, next_attempt_at, created_at)
        SELECT ?, ?, ?, ?, 'pending', 0, ?, ? WHERE EXISTS (SELECT 1 FROM webhook_subscriptions WHERE workspace_id = ? AND (? = 'webhook.test' OR (enabled = 1 AND (' ' || events || ' ') LIKE ?)))`,
        [
          deliveryId,
          text(workspaceId, 'workspaceId'),
          text(type, 'type'),
          JSON.stringify(payload),
          stamp,
          stamp,
          workspaceId,
          type,
          `% ${type} %`,
        ],
      );
      return changed(result) ? deliveryId : null;
    },
    // Claims up to `limit` due deliveries (or only `deliveryId`) until `untilIso` in one UPDATE ... RETURNING that re-checks the row is still due, so two
    // instances sharing one database never both send it. Returns { id, workspace_id, event_type, payload (the JSON text), attempts }.
    async claimWebhookDeliveries({
      nowIso,
      untilIso,
      limit = 20,
      deliveryId = null,
    }) {
      text(nowIso, 'now');
      text(untilIso, 'until');
      const due =
        "status = 'pending' AND next_attempt_at <= ? AND (claimed_until IS NULL OR claimed_until < ?)";
      const returning =
        'RETURNING id, workspace_id, event_type, payload, attempts';
      const rows =
        deliveryId === null
          ? await adapter.all(
              `UPDATE webhook_deliveries SET claimed_until = ? WHERE id IN (SELECT id FROM webhook_deliveries WHERE ${due} ORDER BY next_attempt_at, id LIMIT ?${adapter.skipLocked ?? ''}) AND ${due} ${returning}`,
              [untilIso, nowIso, nowIso, limitOf(limit), nowIso, nowIso],
            )
          : await adapter.all(
              `UPDATE webhook_deliveries SET claimed_until = ? WHERE id = ? AND ${due} ${returning}`,
              [untilIso, deliveryId, nowIso, nowIso],
            );
      return rows.map((row) => ({ ...row, attempts: Number(row.attempts) }));
    },
    // Stores one attempt's outcome and releases the claim. `status`: 'pending' (retry at nextAttemptAt), 'delivered' or 'failed'.
    async recordWebhookAttempt(
      deliveryId,
      { status, lastStatus = null, lastError = null, nextAttemptAt = null },
    ) {
      if (!['pending', 'delivered', 'failed'].includes(status))
        throw new TypeError('status must be pending, delivered or failed');
      const stamp = now();
      await adapter.run(
        `UPDATE webhook_deliveries SET status = ?, attempts = attempts + 1, last_status = ?, last_error = ?, next_attempt_at = ?, claimed_until = NULL, delivered_at = ?
        WHERE id = ?`,
        [
          status,
          lastStatus,
          lastError,
          nextAttemptAt ?? stamp,
          status === 'delivered' ? stamp : null,
          text(deliveryId, 'deliveryId'),
        ],
      );
    },
    async getWebhookDelivery(workspaceId, deliveryId) {
      return webhookDeliveryOf(
        await adapter.first(
          `SELECT ${WEBHOOK_DELIVERY_COLUMNS} FROM webhook_deliveries WHERE workspace_id = ? AND id = ?`,
          [workspaceId, deliveryId],
        ),
      );
    },
    // Newest first; never the payload.
    async listWebhookDeliveries(workspaceId, { limit = 20 } = {}) {
      const rows = await adapter.all(
        `SELECT ${WEBHOOK_DELIVERY_COLUMNS} FROM webhook_deliveries WHERE workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
        [workspaceId, Math.min(100, limitOf(limit))],
      );
      return rows.map(webhookDeliveryOf);
    },
    // Delivered and failed deliveries created before `before`; pending ones stay until they finish.
    async pruneWebhookDeliveries(before) {
      return prune(
        "DELETE FROM webhook_deliveries WHERE status IN ('delivered', 'failed') AND created_at < ?",
        before,
      );
    },
    // Polling triggers (#13). Core checks the trigger, its config and the binding (triggers.js); the store checks shapes only.
    // An instance is bound to exactly one of a saved key (`credentialId`: a provider_credentials id or 'platform') or an OAuth
    // connection (`connectionId`). It is due at once, so its first poll takes the baseline.
    async createTriggerInstance({
      workspaceId,
      userId = '',
      triggerId,
      credentialId = null,
      connectionId = null,
      config,
      intervalMinutes,
    }) {
      if ((credentialId === null) === (connectionId === null))
        throw new TypeError('exactly one of credentialId and connectionId');
      if (
        config === null ||
        typeof config !== 'object' ||
        Array.isArray(config)
      )
        throw new TypeError('config must be an object');
      if (integer(intervalMinutes, 'intervalMinutes') < 1)
        throw new TypeError('intervalMinutes must be at least 1');
      if (typeof userId !== 'string')
        throw new TypeError('userId must be a string');
      const instanceId = id();
      const stamp = now();
      await adapter.run(
        `INSERT INTO trigger_instances (id, workspace_id, user_id, trigger_id, credential_id, connection_id, config, interval_minutes, status, next_poll_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'enabled', ?, ?, ?)`,
        [
          instanceId,
          text(workspaceId, 'workspaceId'),
          userId,
          text(triggerId, 'triggerId'),
          credentialId === null ? null : text(credentialId, 'credentialId'),
          connectionId === null ? null : text(connectionId, 'connectionId'),
          JSON.stringify(config),
          intervalMinutes,
          stamp,
          stamp,
          stamp,
        ],
      );
      return store.getTriggerInstance(workspaceId, instanceId);
    },
    async getTriggerInstance(workspaceId, instanceId) {
      return triggerInstanceOf(
        await adapter.first(
          `SELECT ${TRIGGER_COLUMNS} FROM trigger_instances WHERE workspace_id = ? AND id = ?`,
          [workspaceId, instanceId],
        ),
      );
    },
    // Oldest first. `userId` limits the list to one end user's instances.
    async listTriggerInstances(workspaceId, { userId } = {}) {
      const rows = await adapter.all(
        `SELECT ${TRIGGER_COLUMNS} FROM trigger_instances WHERE workspace_id = ?${userId === undefined ? '' : ' AND user_id = ?'} ORDER BY created_at, id`,
        userId === undefined ? [workspaceId] : [workspaceId, userId],
      );
      return rows.map(triggerInstanceOf);
    },
    // A compare-and-set: true only when the status changed, so a disable is reported (one trigger.disabled event) once.
    // Enabling clears the cursor and makes the instance due, so it takes a new baseline instead of sending what it missed.
    async setTriggerInstanceStatus(
      workspaceId,
      instanceId,
      status,
      reason = null,
    ) {
      if (!['enabled', 'disabled'].includes(status))
        throw new TypeError('status must be enabled or disabled');
      const stamp = now();
      const result =
        status === 'enabled'
          ? await adapter.run(
              `UPDATE trigger_instances SET status = 'enabled', status_reason = NULL, last_error_code = NULL, poll_cursor = NULL, next_poll_at = ?,
              claimed_until = NULL, updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'disabled'`,
              [stamp, stamp, workspaceId, instanceId],
            )
          : await adapter.run(
              `UPDATE trigger_instances SET status = 'disabled', status_reason = ?, claimed_until = NULL, updated_at = ?
              WHERE workspace_id = ? AND id = ? AND status = 'enabled'`,
              [optionalText(reason), stamp, workspaceId, instanceId],
            );
      return changed(result) > 0;
    },
    async deleteTriggerInstance(workspaceId, instanceId) {
      return (
        changed(
          await adapter.run(
            'DELETE FROM trigger_instances WHERE workspace_id = ? AND id = ?',
            [workspaceId, instanceId],
          ),
        ) > 0
      );
    },
    // Claims up to `limit` enabled instances due at `nowIso`, oldest due first, until `untilIso`. Each is taken by a compare-and-set on
    // claimed_until, so two instances of Gori sharing a database never poll it twice. Instances past the limit wait for a later run.
    async claimDueTriggerInstances({ nowIso, untilIso, limit = 25 }) {
      text(nowIso, 'now');
      text(untilIso, 'until');
      const due =
        "status = 'enabled' AND next_poll_at <= ? AND (claimed_until IS NULL OR claimed_until < ?)";
      const candidates = await adapter.all(
        `SELECT id FROM trigger_instances WHERE ${due} ORDER BY next_poll_at, id LIMIT ?`,
        [nowIso, nowIso, limitOf(limit)],
      );
      const claimed = [];
      for (const candidate of candidates) {
        if (
          !changed(
            await adapter.run(
              `UPDATE trigger_instances SET claimed_until = ? WHERE id = ? AND ${due}`,
              [untilIso, candidate.id, nowIso, nowIso],
            ),
          )
        )
          continue;
        const row = await adapter.first(
          `SELECT ${TRIGGER_COLUMNS} FROM trigger_instances WHERE id = ?`,
          [candidate.id],
        );
        if (row) claimed.push(triggerInstanceOf(row));
      }
      return claimed;
    },
    // Stores one poll's outcome and releases the claim. `cursor` undefined keeps the stored one (a failed poll); `errorCode` is a
    // stable code, never a provider body. Only a claimed instance is written: enabling or disabling clears the claim, so a poll that
    // was running then cannot put its old cursor back. `claimedUntil` (the poll's own claim) also keeps it out once another poll has claimed.
    async recordTriggerPoll(
      instanceId,
      { cursor, nextPollAt, errorCode = null, claimedUntil },
    ) {
      const stamp = now();
      await adapter.run(
        `UPDATE trigger_instances SET ${cursor === undefined ? '' : 'poll_cursor = ?, '}last_error_code = ?, last_polled_at = ?, next_poll_at = ?,
        claimed_until = NULL, updated_at = ? WHERE id = ? AND claimed_until ${claimedUntil === undefined ? 'IS NOT NULL' : '= ?'}`,
        [
          ...(cursor === undefined ? [] : [optionalText(cursor)]),
          optionalText(errorCode),
          stamp,
          text(nextPollAt, 'nextPollAt'),
          stamp,
          text(instanceId, 'instanceId'),
          ...(claimedUntil === undefined ? [] : [claimedUntil]),
        ],
      );
    },
    // Member dashboard: users, memberships, invites, sign-in codes and sessions. Emails are trimmed and lowercased everywhere.
    async addMember(workspaceId, email, { addedBy, name }) {
      const user = await ensureUser(adapter, emailOf(email), userNameOf(name));
      const result = await adapter.run(
        "INSERT INTO workspace_members (workspace_id, user_id, role, added_by, created_at) VALUES (?, ?, 'admin', ?, ?) ON CONFLICT (workspace_id, user_id) DO NOTHING",
        [
          text(workspaceId, 'workspaceId'),
          user.id,
          text(addedBy, 'addedBy'),
          now(),
        ],
      );
      return { user, created: changed(result) > 0 };
    },
    async removeMember(workspaceId, userId) {
      return (
        changed(
          await adapter.run(
            'DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
            [workspaceId, userId],
          ),
        ) > 0
      );
    },
    async listMembers(workspaceId) {
      return (
        await adapter.all(
          `SELECT m.user_id, u.email, u.name, m.role, m.added_by, m.created_at, u.last_sign_in_at FROM workspace_members m
        JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at, u.email`,
          [workspaceId],
        )
      ).map(plain);
    },
    // The workspaces the user is on.
    async listUserWorkspaces(userId) {
      return (
        await adapter.all(
          `SELECT w.id, w.name FROM workspaces w
        WHERE w.id IN (SELECT workspace_id FROM workspace_members WHERE user_id = ?) ORDER BY w.name, w.id`,
          [userId],
        )
      ).map(plain);
    },
    async findUser(email) {
      return plain(
        await adapter.first(
          'SELECT id, email, name FROM users WHERE email = ?',
          [emailOf(email)],
        ),
      );
    },
    // Null clears the name. Returns null for an unknown user.
    async setUserName(userId, name) {
      await adapter.run('UPDATE users SET name = ? WHERE id = ?', [
        userNameOf(name),
        text(userId, 'userId'),
      ]);
      return plain(
        await adapter.first('SELECT id, email, name FROM users WHERE id = ?', [
          userId,
        ]),
      );
    },
    async isMember(workspaceId, userId) {
      return Boolean(
        await adapter.first(
          'SELECT 1 AS one FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
          [workspaceId, userId],
        ),
      );
    },
    async createInvite(workspaceId, email, { invitedBy, name }) {
      const keys = ring();
      const address = emailOf(email);
      const invite = {
        id: id(),
        email: address,
        name: userNameOf(name),
        token: base64url(crypto.getRandomValues(new Uint8Array(32))),
        expires_at: later(INVITE_TTL),
      };
      const sealed = await keys.encrypt(
        invite.token,
        workspaceInviteAad(invite.id),
      );
      const stamp = now();
      // Expired invites are revoked too: the unique index counts them as open.
      await adapter.run(
        'UPDATE workspace_invites SET revoked_at = ? WHERE workspace_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL',
        [stamp, workspaceId, address],
      );
      await adapter.run(
        `INSERT INTO workspace_invites (id, workspace_id, email, name, token_hash, key_id, token_ciphertext, invited_by, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invite.id,
          text(workspaceId, 'workspaceId'),
          address,
          invite.name,
          await hash(invite.token),
          sealed.keyId,
          sealed.ciphertext,
          text(invitedBy, 'invitedBy'),
          stamp,
          invite.expires_at,
        ],
      );
      return invite;
    },
    async listInvites(workspaceId) {
      const keys = ring();
      const rows = await adapter.all(
        `SELECT id, email, name, key_id, token_ciphertext, invited_by, created_at, expires_at FROM workspace_invites
        WHERE workspace_id = ? AND ${OPEN_INVITE} ORDER BY created_at, id`,
        [workspaceId, now()],
      );
      return Promise.all(
        rows.map(async ({ key_id, token_ciphertext, ...row }) => ({
          id: row.id,
          email: row.email,
          name: row.name,
          token: await keys.decrypt(
            { keyId: key_id, ciphertext: token_ciphertext },
            workspaceInviteAad(row.id),
          ),
          invited_by: row.invited_by,
          created_at: row.created_at,
          expires_at: row.expires_at,
        })),
      );
    },
    async revokeInvite(workspaceId, inviteId) {
      const stamp = now();
      return (
        changed(
          await adapter.run(
            `UPDATE workspace_invites SET revoked_at = ? WHERE workspace_id = ? AND id = ? AND ${OPEN_INVITE}`,
            [stamp, workspaceId, inviteId, stamp],
          ),
        ) > 0
      );
    },
    async findInvite(token) {
      if (typeof token !== 'string' || !token) return null;
      return plain(
        await adapter.first(
          `SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.expires_at FROM workspace_invites i
        JOIN workspaces w ON w.id = i.workspace_id WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?`,
          [await hash(token), now()],
        ),
      );
    },
    // Marks the invite used and adds the user, only when the user's email is the invited one. Otherwise null and the invite stays open.
    async acceptInvite(token, userId) {
      text(userId, 'userId');
      if (typeof token !== 'string' || !token) return null;
      const stamp = now();
      const tokenHash = await hash(token);
      // The conditional update is the gate: only one caller wins, and a revoked, expired or mismatched invite changes nothing.
      const invite = await adapter.first(
        `UPDATE workspace_invites SET accepted_at = ? WHERE token_hash = ? AND email = (SELECT email FROM users WHERE id = ?) AND ${OPEN_INVITE}
        RETURNING id, workspace_id, invited_by, name`,
        [stamp, tokenHash, userId, stamp],
      );
      if (!invite) return null;
      try {
        await adapter.run(
          "INSERT INTO workspace_members (workspace_id, user_id, role, added_by, created_at) VALUES (?, ?, 'admin', ?, ?) ON CONFLICT (workspace_id, user_id) DO NOTHING",
          [invite.workspace_id, userId, invite.invited_by, stamp],
        );
      } catch (error) {
        // The store has no transactions, so a failed insert reopens the invite by hand instead of using it up.
        await adapter.run(
          'UPDATE workspace_invites SET accepted_at = NULL WHERE id = ?',
          [invite.id],
        );
        throw error;
      }
      if (invite.name)
        await adapter.run(
          'UPDATE users SET name = ? WHERE id = ? AND name IS NULL',
          [invite.name, userId],
        );
      return { workspace_id: invite.workspace_id };
    },
    async hasOpenInvite(email) {
      const address = emailOf(email);
      const stamp = now();
      return Boolean(
        await adapter.first(
          `SELECT 1 AS one FROM workspace_invites WHERE email = ? AND ${OPEN_INVITE}`,
          [address, stamp],
        ),
      );
    },
    // Window starts are ISO times or dates (YYYY-MM-DD); any window older than a day, the longest one, is pruned.
    async noteSignInRequest(email, windowStart) {
      const address = emailOf(email);
      await adapter.run('DELETE FROM sign_in_requests WHERE window_start < ?', [
        ago(DAY),
      ]);
      await adapter.run(
        'INSERT INTO sign_in_requests (email, window_start, count) VALUES (?, ?, 1) ON CONFLICT (email, window_start) DO UPDATE SET count = sign_in_requests.count + 1',
        [address, text(windowStart, 'windowStart')],
      );
      return Number(
        (
          await adapter.first(
            'SELECT count FROM sign_in_requests WHERE email = ? AND window_start = ?',
            [address, windowStart],
          )
        ).count,
      );
    },
    // Creates a code only when none is usable (unexpired, attempts left) and returns it; null when one is, so concurrent requests cannot replace it.
    async createSignInCodeIfNone(email) {
      const keys = ring();
      const address = emailOf(email);
      const code = String(
        crypto.getRandomValues(new Uint32Array(1))[0] % 100000000,
      ).padStart(8, '0');
      const sealed = await keys.encrypt(code, signInCodeAad(address));
      const expires_at = later(CODE_TTL);
      await adapter.run('DELETE FROM sign_in_codes WHERE expires_at < ?', [
        now(),
      ]);
      const created = await adapter.run(
        `INSERT INTO sign_in_codes (email, code_hash, key_id, code_ciphertext, created_at, expires_at, attempts) VALUES (?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT (email) DO UPDATE SET code_hash = excluded.code_hash, key_id = excluded.key_id, code_ciphertext = excluded.code_ciphertext,
          created_at = excluded.created_at, expires_at = excluded.expires_at, attempts = 0
          WHERE sign_in_codes.expires_at <= ? OR sign_in_codes.attempts >= ?`,
        [
          address,
          // No hash of the code is kept (see deleteSignInCode); the column stays because an applied migration is never edited.
          '',
          sealed.keyId,
          sealed.ciphertext,
          now(),
          expires_at,
          now(),
          MAX_CODE_ATTEMPTS,
        ],
      );
      return changed(created) > 0 ? { code, expires_at } : null;
    },
    // Removes the code just created (a failed email), but not one that has replaced it since.
    async discardSignInCode(email, code) {
      await deleteSignInCode(emailOf(email), code);
    },
    async verifySignInCode(email, code) {
      if (typeof code !== 'string' || !code) return false;
      const address = emailOf(email);
      // Every attempt is counted before the code is compared, so guessing cannot outrun the limit.
      if (
        !changed(
          await adapter.run(
            'UPDATE sign_in_codes SET attempts = attempts + 1 WHERE email = ? AND attempts < ? AND expires_at > ?',
            [address, MAX_CODE_ATTEMPTS, now()],
          ),
        )
      )
        return false;
      return deleteSignInCode(address, code);
    },
    async currentSignInCode(email) {
      const keys = ring();
      const address = emailOf(email);
      const row = await adapter.first(
        'SELECT key_id, code_ciphertext, expires_at FROM sign_in_codes WHERE email = ? AND expires_at > ? AND attempts < ?',
        [address, now(), MAX_CODE_ATTEMPTS],
      );
      return (
        row && {
          code: await keys.decrypt(
            { keyId: row.key_id, ciphertext: row.code_ciphertext },
            signInCodeAad(address),
          ),
          expires_at: row.expires_at,
        }
      );
    },
    async signIn(email) {
      const user = await ensureUser(adapter, emailOf(email));
      const stamp = now();
      const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
      const expires_at = later(SESSION_MAX);
      await adapter.run(
        'DELETE FROM user_sessions WHERE expires_at < ? OR last_seen_at < ?',
        [stamp, ago(SESSION_IDLE)],
      );
      await adapter.run('UPDATE users SET last_sign_in_at = ? WHERE id = ?', [
        stamp,
        user.id,
      ]);
      await adapter.run(
        'INSERT INTO user_sessions (id, token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id(), await hash(token), user.id, stamp, stamp, expires_at],
      );
      return { user, token, expires_at };
    },
    async getSession(token) {
      if (typeof token !== 'string' || !token) return null;
      const row = await adapter.first(
        `SELECT s.id, u.id AS user_id, u.email, u.name, s.last_seen_at FROM user_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.last_seen_at > ? AND s.created_at > ? AND s.expires_at > ?`,
        [await hash(token), ago(SESSION_IDLE), ago(SESSION_MAX), now()],
      );
      if (!row) return null;
      // Refreshing on every request would write on every read.
      if (row.last_seen_at < ago(60000))
        await adapter.run(
          'UPDATE user_sessions SET last_seen_at = ? WHERE id = ?',
          [now(), row.id],
        );
      return {
        session_id: row.id,
        user: { id: row.user_id, email: row.email, name: row.name },
      };
    },
    async deleteSession(token) {
      if (typeof token === 'string' && token)
        await adapter.run('DELETE FROM user_sessions WHERE token_hash = ?', [
          await hash(token),
        ]);
    },
    async revokeApiKey(workspaceId, keyId) {
      await adapter.run(
        'UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL',
        [now(), workspaceId, keyId],
      );
    },
  };
  for (const [name, method] of Object.entries(
    extend?.(adapter, { keyRing }) ?? {},
  )) {
    if (name in store)
      throw new TypeError(`Store extension cannot replace ${name}`);
    store[name] = method;
  }
  return store;
}
