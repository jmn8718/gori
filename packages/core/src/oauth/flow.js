import { oauthProviders, isOAuthProvider, baseScopesOf } from './providers.js';
import { OAuthError } from './errors.js';
import {
  chooseTarget,
  clientAuth,
  mcpServerOf,
  recordedTarget,
} from './targets.js';
import { discoverTools, readCapped } from '../custom-mcp.js';
import { atConnectionLimit } from '../limits.js';
import { emitConnectionEvent } from '../webhooks.js';
import {
  integrations,
  oauthProviderOf,
  connectionTarget,
  connectableScopes,
  clipScopes,
  integrationScopes,
} from '../integrations.js';

export const STATE_TTL_MS = 10 * 60 * 1000;
// Abandoned and failed connections are deleted at the next start (and by the daily background task) once this old, so an app can still poll them as expired or failed for a day.
export const STALE_CONNECTION_MS = 24 * 60 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;
// A custom MCP server's token without expires_in has no expiry (null) and stays valid until the server refuses it.
const stillValid = (tokens, now) =>
  tokens.expiresAt === null ||
  Date.parse(tokens.expiresAt) - REFRESH_MARGIN_MS > now;
// Instagram's long-lived token lasts 60 days and can be refreshed once it is 24 hours old: refresh well before it ends.
const INSTAGRAM_REFRESH_MARGIN_MS = 30 * 24 * 60 * 60 * 1000;
const INSTAGRAM_GRAPH = 'https://graph.instagram.com';
const FORM = {
  'content-type': 'application/x-www-form-urlencoded',
  accept: 'application/json',
};

export const base64url = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
export const random = () =>
  base64url(crypto.getRandomValues(new Uint8Array(32)));
export const sha256 = async (text) =>
  new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  );
export const hex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// The redirect URI registered with the provider: GORI_PUBLIC_URL (an http(s) origin, no path) plus the callback path. null when unset or invalid.
export function redirectUri(env = {}) {
  try {
    const url = new URL(env.GORI_PUBLIC_URL);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      return null;
    return `${url.origin}/v1/oauth/callback`;
  } catch {
    return null;
  }
}

// Returns the URL to send the person's browser to. The state is random and stored only as a hash; the PKCE verifier is stored encrypted.
// `source` is 'api' (a workspace key; the URL is usually handed to a person who is not a dashboard user), 'dashboard' (an admin; the browser
// returns to /admin) or 'member' (a workspace member; the browser returns to /dashboard).
// `provider` is the connection's name: an oauth integration (gmail, youtube, kakao…) or `mcp:<server id>`; never the provider an
// integration borrows ('google'). `scopes` are the integration's permissions to ask for (default: every one the OAuth app allows); the
// provider's base scopes are always added. A custom MCP server asks for its own scopes and takes none.
// `userId` is the end user the connection belongs to; '' (the default) is a workspace account.
// The connection exists at once as `pending`, so the caller can poll it by the returned connectionId.
// A custom MCP server (`mcp:<server id>`) cannot say who signed in, so its connections need a label, and a label in use is refused.
// At the connection limit (a plugin's `admit`) only a reconnect starts: `reconnectId` names one of this user's usable connections to the
// same integration. A custom server's connection cannot be reconnected in place, so it never qualifies.
export async function startAuthorization({
  store,
  env,
  workspaceId,
  provider: name,
  scopes,
  label,
  source = 'api',
  userId = '',
  reconnectId,
  oauthApp,
}) {
  if (!['api', 'dashboard', 'member'].includes(source))
    throw new OAuthError(
      'invalid_input',
      'source must be api, dashboard or member',
    );
  const named = connectionTarget(name);
  if (!named || (named.integration === 'mcp' && !mcpServerOf(name))) {
    throw new OAuthError(
      'invalid_input',
      `Unknown provider; expected one of: ${Object.keys(integrations).filter(oauthProviderOf).join(', ')}, or mcp:<server id>`,
    );
  }
  const { integration, provider } = named;
  if (
    label !== undefined &&
    (typeof label !== 'string' ||
      [...label.trim()].length > 100 ||
      /\p{Cc}/u.test(label.trim()))
  )
    throw new OAuthError(
      'invalid_input',
      'label must be text of at most 100 characters without control characters',
    );
  const custom = mcpServerOf(provider) !== null;
  if (custom && !label?.trim())
    throw new OAuthError(
      'invalid_input',
      'label is required for a custom MCP server connection',
    );
  if (
    scopes !== undefined &&
    (custom ||
      !Array.isArray(scopes) ||
      !scopes.every((scope) => typeof scope === 'string'))
  ) {
    throw new OAuthError(
      'invalid_input',
      custom
        ? 'scopes are not accepted for a custom MCP server connection'
        : 'scopes must be an array of strings',
    );
  }
  if (
    reconnectId !== undefined &&
    (typeof reconnectId !== 'string' || !reconnectId)
  )
    throw new OAuthError(
      'invalid_input',
      'connection_id must be a connection id',
    );
  if (oauthApp !== undefined && oauthApp !== 'platform' && oauthApp !== 'own')
    throw new OAuthError('invalid_input', 'oauth_app must be platform or own');
  if (await atConnectionLimit(store, workspaceId)) {
    if (reconnectId === undefined)
      throw new OAuthError(
        'connection_limit_reached',
        'This workspace has reached its connection limit',
      );
    const known =
      !custom &&
      (await store.listConnections(workspaceId, { userId })).some(
        (row) =>
          row.id === reconnectId &&
          row.provider === provider &&
          row.integration === integration &&
          (row.status === 'active' || row.status === 'needs_reauth'),
      );
    if (!known)
      throw new OAuthError(
        'invalid_input',
        "connection_id must name one of this user's connections to that integration",
      );
  }
  const redirect = redirectUri(env);
  if (!redirect)
    throw new OAuthError(
      'oauth_not_configured',
      'GORI_PUBLIC_URL is not set on this deployment',
    );
  const target = await chooseTarget({ store, workspaceId, provider, oauthApp });
  const allowed = custom
    ? target.scopes
    : connectableScopes(integration, target.scopes);
  const chosen = scopes ?? allowed;
  const outside = chosen.find((scope) => !allowed.includes(scope));
  if (outside !== undefined)
    throw new OAuthError(
      'invalid_input',
      `Scope not allowed for ${integration} by this OAuth app: ${outside.slice(0, 100)}`,
    );
  // A connection holds at least one of its integration's permissions, when the integration has any (Naver's list is empty).
  if (!custom && !chosen.length && integrationScopes(integration).length)
    throw new OAuthError(
      'invalid_input',
      `Choose at least one of ${integration}'s permissions this OAuth app allows`,
    );
  const requested = custom
    ? chosen
    : [...new Set([...baseScopesOf(provider), ...chosen])];
  if (
    custom &&
    (await store.listConnections(workspaceId, { userId })).some(
      (row) => row.provider === provider && row.label === label.trim(),
    )
  ) {
    throw new OAuthError(
      'label_taken',
      "Another of this user's connections to that server has the label",
    );
  }
  const recorded = target.recorded;
  const state = random();
  const verifier = random();
  const now = Date.now();
  const expiresAt = new Date(now + STATE_TTL_MS).toISOString();
  await store.pruneStaleConnections(
    workspaceId,
    new Date(now - STALE_CONNECTION_MS).toISOString(),
  );
  const { id: connectionId } = await store.createPendingConnection({
    workspaceId,
    userId,
    provider,
    integration,
    requestedLabel: (label ?? '').trim() || null,
    expiresAt,
    ...recorded,
  });
  await store.createOAuthState({
    stateHash: hex(await sha256(state)),
    workspaceId,
    provider,
    integration,
    scopes: requested,
    label: (label ?? '').trim(),
    source,
    verifier,
    expiresAt,
    connectionId,
    ...recorded,
  });
  return {
    authorizeUrl: await authorizeUrlOf(target, {
      redirect,
      scopes: requested,
      state,
      verifier,
    }),
    connectionId,
    expiresAt,
  };
}

// The provider's authorization URL for one flow: connecting and an approval's sign-in (verify.js) build the same one. `extra` are
// the flow's own parameters, set last. Keeps any query the authorization endpoint already has.
export async function authorizeUrlOf(
  target,
  { redirect, scopes, state, verifier, extra },
) {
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
    ...extra,
  }))
    url.searchParams.set(key, value);
  return url.href;
}

// A provider's text cut to what a label may hold (100 characters, no control characters); '' when nothing is left.
const labelFrom = (value) =>
  [...(value ?? '').replace(/\p{Cc}/gu, '')].slice(0, 100).join('').trim();

// Posts a form to a provider endpoint. Returns { status, body } and never throws: a transport failure is { status: 0 }.
// Provider bodies are parsed for known fields only and are never logged, returned or put in an error.
async function postForm(url, values, fetcher, headers = {}) {
  try {
    const response = await fetcher(url, {
      method: 'POST',
      headers: { ...FORM, ...headers },
      body: new URLSearchParams(values).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    let body = null;
    try {
      body = JSON.parse(await readCapped(response));
    } catch {
      /* not JSON, or larger than the cap */
    }
    return {
      status: response.status,
      ok: response.ok,
      body: body && typeof body === 'object' ? body : null,
    };
  } catch {
    return { status: 0, ok: false, body: null };
  }
}
const expiryOf = (expiresIn, now) =>
  new Date(
    now +
      (Number.isFinite(Number(expiresIn)) && Number(expiresIn) > 0
        ? Number(expiresIn)
        : 3600) *
        1000,
  ).toISOString();
// A GET to a provider endpoint. Same contract as postForm, plus the raw `text`. The URL may carry secrets: never log it.
async function getJson(url, fetcher, headers = {}) {
  try {
    const response = await fetcher(url, {
      headers: { accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return {
      status: response.status,
      ok: response.ok,
      body: body && typeof body === 'object' ? body : null,
      text,
    };
  } catch {
    return { status: 0, ok: false, body: null, text: '' };
  }
}
const nonEmpty = (value) => (typeof value === 'string' && value ? value : null);
const invalidGrant = (answered) =>
  answered.status === 400 && answered.body?.error === 'invalid_grant';
// What differs between the code-and-refresh-token providers: how the account is read from the user-info answer ({ body, text }),
// extra exchange values, and which refresh answers mean the grant is gone. Accounts are always strings.
const STYLES = {
  oidc: {
    account: ({ body }) => ({
      account: nonEmpty(body?.email) ?? nonEmpty(body?.sub),
      label: null,
    }),
    rejected: invalidGrant,
  },
  // Kakao's id is a Long: its digits come from the text, never through a JS number.
  // shortcut: a regex over the JSON text, guarded by a top-level numeric id; upgrade if Kakao ever puts another "id" before it.
  kakao: {
    account: ({ body, text }) => ({
      account:
        typeof body?.id === 'number'
          ? (/"id"\s*:\s*(\d{1,30})/.exec(text)?.[1] ?? null)
          : null,
      label: nonEmpty(body?.kakao_account?.profile?.nickname),
    }),
    rejected: invalidGrant,
  },
  // Naver requires the state on the exchange, and its refresh failure shape is undocumented: invalid_grant at any status is rejected.
  naver: {
    account: ({ body }) => ({
      account: nonEmpty(body?.response?.id),
      label:
        nonEmpty(body?.response?.nickname) ?? nonEmpty(body?.response?.email),
    }),
    exchange: (state) => ({ state }),
    rejected: (answered) => answered.body?.error === 'invalid_grant',
  },
};
const styleOf = (target) => STYLES[target.style] ?? STYLES.oidc;

// Meta wraps some answers in `data: [ ... ]`.
const unwrap = (body) =>
  (Array.isArray(body?.data) ? body.data[0] : body) ?? null;

// Instagram Login (#35): the code gives a short-lived token, swapped for a long-lived one; the account comes from /me.
// Returns { accessToken, expiresIn, account, username, scopes } (scopes null when Meta lists none) or { failed: <step> }. No refresh token exists.
async function instagramGrant(target, code, redirect, fetcher) {
  const exchanged = await tokenRequest(
    target,
    { grant_type: 'authorization_code', code, redirect_uri: redirect },
    fetcher,
  );
  const short = unwrap(exchanged.body);
  if (!exchanged.ok || typeof short?.access_token !== 'string')
    return { failed: 'exchange' };
  const swap = new URL(`${INSTAGRAM_GRAPH}/access_token`);
  for (const [key, value] of Object.entries({
    grant_type: 'ig_exchange_token',
    client_secret: target.clientSecret,
    access_token: short.access_token,
  }))
    swap.searchParams.set(key, value);
  const long = await getJson(swap, fetcher);
  if (!long.ok || typeof long.body?.access_token !== 'string')
    return { failed: 'long_lived' };
  const me = await getJson(
    `${INSTAGRAM_GRAPH}/v27.0/me?fields=user_id,username`,
    fetcher,
    { Authorization: `Bearer ${long.body.access_token}` },
  );
  // Instagram ids exceed 2^53, so the digits are read from the text, never through a JS number.
  // shortcut: a regex over the JSON text; upgrade if Meta ever nests another user_id in this answer.
  const account = me.ok
    ? /"user_id"\s*:\s*"?(\d{1,30})"?/.exec(me.text)?.[1]
    : undefined;
  if (!account) return { failed: 'me' };
  const username = unwrap(me.body)?.username;
  const permissions =
    typeof short.permissions === 'string'
      ? short.permissions
          .split(',')
          .map((scope) => scope.trim())
          .filter(Boolean)
      : [];
  return {
    accessToken: long.body.access_token,
    expiresIn: long.body.expires_in,
    account,
    username: typeof username === 'string' && username ? username : null,
    scopes: permissions.length ? permissions : null,
  };
}

// A token request to the target's token endpoint, with its client credentials.
const tokenRequest = (target, values, fetcher) => {
  const auth = clientAuth(target);
  return postForm(
    target.tokenUrl,
    { ...values, ...target.tokenParams, ...auth.values },
    fetcher,
    auth.headers,
  );
};

// Turns a successful callback into an active connection. Returns { saved: { id, label, reconnected }, userId }.
// An account this user already has: a flow started with a key keeps the pending id the app is polling (the old row goes, its label stays);
// a dashboard flow keeps the old id agents already use (updated in place) and drops the pending row. Each is two statements, ordered so a
// crash between them leaves something the person can recover by connecting again.
async function settle({
  store,
  row,
  account,
  defaultLabel,
  scopes,
  tokens,
  recorded,
}) {
  const { workspaceId, provider, integration } = row;
  const pending = await store.getConnectionSummary(
    workspaceId,
    row.connectionId,
  );
  // The app deleted the flow before the person approved: connect nothing, and never fall back to another user's rows.
  if (
    !pending ||
    (pending.status !== 'pending' && pending.status !== 'expired')
  )
    return { saved: null, userId: null };
  const userId = pending.user_id;
  // Without an account (custom MCP servers) nothing can be recognised as already connected: every flow is a new connection.
  const existing =
    account === null
      ? null
      : await store.findConnectionByAccount({
          workspaceId,
          userId,
          provider,
          integration,
          accountRef: account,
        });
  if (existing && (row.source === 'dashboard' || row.source === 'member')) {
    const saved = await store.upsertConnection({
      workspaceId,
      provider,
      integration,
      label: existing.label,
      accountRef: account,
      scopes,
      tokens,
      ...recorded,
    });
    await store.deleteConnection(workspaceId, row.connectionId);
    return { saved, userId };
  }
  if (existing) {
    await store.deleteConnection(workspaceId, existing.id);
    const saved = await store.activateConnection({
      workspaceId,
      connectionId: row.connectionId,
      accountRef: account,
      scopes,
      tokens,
      label: existing.label,
    });
    return { saved: saved && { ...saved, reconnected: true }, userId };
  }
  // A new connection: the limit may have filled since the flow started.
  if (await atConnectionLimit(store, workspaceId))
    return { saved: null, userId, refused: true };
  // A label taken since the flow started is numbered rather than failing a sign-in the person already approved.
  const label = await store.chooseLabel({
    workspaceId,
    userId,
    provider,
    integration,
    // The default is the provider's text for the account: cut to what a label may be, so a long one cannot fail the sign-in.
    base: row.label || labelFrom(defaultLabel) || labelFrom(account),
  });
  return {
    saved: await store.activateConnection({
      workspaceId,
      connectionId: row.connectionId,
      accountRef: account,
      scopes,
      tokens,
      label,
    }),
    userId,
  };
}

// The code exchange and user-info step shared by connecting and verifying. Returns { account, defaultLabel, scopes, tokens } or { failed }.
// `scopes` is what the provider says it granted, null when it does not say.
// `requireRefresh`: Google must issue a refresh token (Gori asks for offline access); a custom server may not, and verifying never needs one.
async function identify({
  target,
  provider,
  code,
  redirect,
  state,
  verifier,
  fetcher,
  log,
  requireRefresh,
}) {
  const custom = Boolean(target.serverId);
  const now = Date.now();
  let accessToken,
    refreshToken,
    expiresAt,
    scopes,
    account = null,
    defaultLabel = null;
  if (target.style === 'instagram') {
    const grant = await instagramGrant(target, code, redirect, fetcher);
    if (grant.failed) {
      log(`oauth_exchange_failed provider=${provider} step=${grant.failed}`);
      return { failed: true };
    }
    ({ accessToken, account, scopes } = grant);
    defaultLabel = grant.username;
    expiresAt = expiryOf(grant.expiresIn, now);
  } else {
    const style = styleOf(target);
    const exchanged = await tokenRequest(
      target,
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirect,
        ...style.exchange?.(state),
        ...(target.pkce === false ? {} : { code_verifier: verifier }),
      },
      fetcher,
    );
    const token = exchanged.body;
    if (
      !exchanged.ok ||
      typeof token?.access_token !== 'string' ||
      (requireRefresh && typeof token.refresh_token !== 'string')
    ) {
      log(
        `oauth_exchange_failed provider=${provider} status=${exchanged.status}`,
      );
      return { failed: true };
    }
    if (!custom) {
      const info = await getJson(target.userinfoUrl, fetcher, {
        Authorization: `Bearer ${token.access_token}`,
      });
      if (info.ok) ({ account, label: defaultLabel } = style.account(info));
      if (!account) {
        log(`oauth_userinfo_failed provider=${provider}`);
        return { failed: true };
      }
    }
    accessToken = token.access_token;
    scopes =
      typeof token.scope === 'string' && token.scope
        ? token.scope.split(' ')
        : null;
    refreshToken =
      typeof token.refresh_token === 'string' && token.refresh_token
        ? token.refresh_token
        : undefined;
    // A custom server's token without expires_in has no known expiry (null): it is used until the server refuses it.
    expiresAt =
      custom && !(Number(token.expires_in) > 0)
        ? null
        : expiryOf(token.expires_in, now);
  }
  return {
    account,
    defaultLabel,
    scopes,
    tokens: {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      expiresAt,
    },
  };
}

// A verify sign-in (approvals): only proves who signed in. No token is kept, no connection changes, nothing is revoked (that would unlink the app
// at the provider) and nothing is audited here; the caller compares accountRef with the approval's and audits.
async function completeVerification({
  store,
  env,
  row,
  code,
  state,
  error,
  fetcher,
  log,
}) {
  const outcome = (result, accountRef = null) => ({
    workspaceId: row.workspaceId,
    purpose: 'verify',
    approvalId: row.approvalId,
    connectionId: row.connectionId,
    accountRef,
    result,
  });
  if (error) return outcome('denied');
  const redirect = redirectUri(env);
  const { target } = await recordedTarget({
    store,
    workspaceId: row.workspaceId,
    provider: row.provider,
    oauthApp: row.oauthApp,
    oauthClientId: row.oauthClientId,
  });
  if (typeof code !== 'string' || !code || !redirect || !target)
    return outcome('failed');
  const identified = await identify({
    target,
    provider: row.provider,
    code,
    redirect,
    state,
    verifier: row.verifier,
    fetcher,
    log,
    requireRefresh: false,
  });
  return identified.failed || !identified.account
    ? outcome('failed')
    : outcome('verified', identified.account);
}

// Handles the browser's return from the provider. Never throws on provider trouble: the result says what happened.
// The workspace comes only from the stored state, never from the request.
export async function completeAuthorization({
  store,
  env,
  code,
  state,
  error,
  fetcher = fetch,
  log = console.error,
}) {
  if (typeof state !== 'string' || !state)
    return { workspaceId: null, result: 'invalid_state' };
  const row = await store.consumeOAuthState(
    hex(await sha256(state)),
    new Date().toISOString(),
  );
  if (!row) return { workspaceId: null, result: 'invalid_state' };
  if (row.purpose === 'verify')
    return completeVerification({
      store,
      env,
      row,
      code,
      state,
      error,
      fetcher,
      log,
    });
  const outcome = (result) => ({
    workspaceId: row.workspaceId,
    provider: row.provider,
    integration: row.integration,
    result,
    source: row.source,
  });
  // A state from before end-user connections has no pending row to mark (it has no integration either, so it fails below).
  const fail = async (reason) => {
    if (row.connectionId)
      await store.failConnection(row.workspaceId, row.connectionId, reason);
    return outcome(
      reason === 'denied' || reason === 'connection_limit_reached'
        ? reason
        : 'failed',
    );
  };
  // A state made before per-integration connections does not say which integration the connection is for.
  if (!row.integration) return fail('exchange_failed');
  if (error) return fail('denied');
  const redirect = redirectUri(env);
  // The client the sign-in started with; one replaced or removed since then fails the flow instead of exchanging with another client.
  const { target } = await recordedTarget({
    store,
    workspaceId: row.workspaceId,
    provider: row.provider,
    oauthApp: row.oauthApp,
    oauthClientId: row.oauthClientId,
  });
  if (typeof code !== 'string' || !code || !redirect || !target)
    return fail('exchange_failed');
  const recorded = row.oauthApp
    ? { oauthApp: row.oauthApp, oauthClientId: row.oauthClientId }
    : {};
  const custom = Boolean(target.serverId);
  // A custom server's flow is always a new connection, so at the limit no token is requested at all.
  if (custom && (await atConnectionLimit(store, row.workspaceId)))
    return fail('connection_limit_reached');
  const identified = await identify({
    target,
    provider: row.provider,
    code,
    redirect,
    state,
    verifier: row.verifier,
    fetcher,
    log,
    requireRefresh: !custom,
  });
  if (identified.failed) return fail('exchange_failed');
  const { account, defaultLabel, tokens } = identified;
  // A Google grant can carry scopes granted earlier to the same app (another integration's, or ones this connection deselected): only those
  // this integration asked for in this flow are kept. A custom server keeps what it reports: its requested list can be empty, and gates no tool.
  const granted = clipScopes(row.integration, identified.scopes ?? row.scopes);
  const scopes = custom
    ? granted
    : granted.filter((scope) => row.scopes.includes(scope));
  const accessToken = tokens.accessToken;
  let settled;
  try {
    settled = await settle({
      store,
      row,
      account,
      defaultLabel,
      scopes,
      tokens,
      recorded,
    });
  } catch (error) {
    // Two callbacks racing on the same account or label: the loser's flow fails instead of answering 500 and staying pending.
    log(
      `oauth_settle_failed provider=${row.provider} error=${error?.name ?? 'Error'}`,
    );
    return fail('exchange_failed');
  }
  const { saved, userId, refused } = settled;
  if (refused) {
    // Best effort, like disconnecting; a Google revoke ends the grant everywhere, so only when no other connection uses the account.
    // shortcut: a custom server refused here (its limit filled after the check above) keeps its grant; revoke it if that shows up.
    if (
      !custom &&
      (await store.countAccountCopies({
        provider: row.provider,
        accountRef: account,
        exceptId: row.connectionId,
      })) === 0
    ) {
      await revokeAtProvider({
        provider: row.provider,
        tokens,
        target,
        fetcher,
      });
    }
    return fail('connection_limit_reached');
  }
  if (!saved) return outcome('failed');
  await emitConnectionEvent(
    store,
    row.workspaceId,
    saved.id,
    'connection.activated',
    log,
  );
  // A custom server's tools can only be listed with a token: each new connection refreshes them (best effort).
  if (custom) {
    try {
      const server = await store.getCustomMcpServer(
        row.workspaceId,
        target.serverId,
      );
      const { tools } = await discoverTools(
        {
          url: server.url,
          auth: 'api_key',
          headerName: 'Authorization',
          headerPrefix: 'Bearer',
          apiKey: accessToken,
        },
        server.slug,
        fetcher,
      );
      await store.setCustomMcpServerTools(
        row.workspaceId,
        target.serverId,
        tools,
      );
    } catch (error) {
      log(
        `mcp_tools_refresh_failed server=${target.serverId} error=${error?.reason ?? error?.name ?? 'Error'}`,
      );
    }
  }
  try {
    const details = {
      provider: row.provider,
      integration: row.integration,
      label: saved.label,
      user_id: userId,
    };
    await store.recordAuditEvent({
      workspaceId: row.workspaceId,
      action: saved.reconnected ? 'connection.reconnect' : 'connection.create',
      targetId: saved.id,
      actor: 'oauth',
      details,
    });
  } catch {
    log(`oauth_audit_failed provider=${row.provider}`);
  }
  return outcome(saved.reconnected ? 'reconnected' : 'connected');
}

// Returns a usable access token for a connection, refreshing it when it expires within a minute (Instagram: within 30 days).
// Callers in one process share a single refresh (the `inflight` map); callers in different processes are settled by the store's compare and set,
// and the loser uses the winner's tokens. Failures are { error }: `connection_expired` (the grant is gone: the connection is marked needs_reauth)
// or `provider_unavailable` (anything transient, or the app is missing or disabled: nothing is changed).
export function createTokenRefresher() {
  const inflight = new Map();

  async function refreshOnce({
    store,
    workspaceId,
    connection,
    fetcher,
    now,
    log,
  }) {
    const found = await recordedTarget({
      store,
      workspaceId,
      provider: connection.provider,
      oauthApp: connection.oauth_app,
      oauthClientId: connection.oauth_client_id,
    });
    if (found.changed) {
      if (await store.markConnectionAppChanged(workspaceId, connection.id))
        await emitConnectionEvent(
          store,
          workspaceId,
          connection.id,
          'connection.expired',
          log,
        );
      return { error: 'connection_expired' };
    }
    if (found.missing) return { error: 'provider_unavailable' };
    const instagram = found.target.style === 'instagram';
    // Instagram has no refresh token: the long-lived token renews itself. Meta code 190 means the token is dead (removed app, password change).
    // A custom server that issued no refresh token: the expired grant cannot be renewed.
    const grantGone =
      !instagram && !connection.tokens.refreshToken ? 'no_refresh_token' : null;
    const answered = grantGone
      ? null
      : instagram
        ? await getJson(
            `${INSTAGRAM_GRAPH}/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: connection.tokens.accessToken })}`,
            fetcher,
          )
        : await tokenRequest(
            found.target,
            {
              grant_type: 'refresh_token',
              refresh_token: connection.tokens.refreshToken,
            },
            fetcher,
          );
    const rejected = instagram
      ? answered.body?.error?.code === 190
      : Boolean(answered) && styleOf(found.target).rejected(answered);
    if (grantGone || rejected) {
      // Only while the connection still holds the refused token version: another caller may have refreshed (or the person reconnected) since.
      const marked = await store.markConnection(
        workspaceId,
        connection.id,
        'needs_reauth',
        grantGone ?? 'invalid_grant',
        connection.token_version,
      );
      if (!marked) {
        const current = await store.getConnection(workspaceId, connection.id);
        if (
          current?.status === 'active' &&
          current.token_version !== connection.token_version
        )
          return stillValid(current.tokens, now)
            ? { accessToken: current.tokens.accessToken }
            : { error: 'provider_unavailable' };
      }
      if (marked)
        await emitConnectionEvent(
          store,
          workspaceId,
          connection.id,
          'connection.expired',
          log,
        );
      try {
        await store.recordAuditEvent({
          workspaceId,
          action: 'connection.reauth_required',
          targetId: connection.id,
          actor: 'oauth',
          details: { provider: connection.provider, label: connection.label },
        });
      } catch {
        log(`oauth_audit_failed provider=${connection.provider}`);
      }
      return { error: 'connection_expired' };
    }
    if (!answered.ok || typeof answered.body?.access_token !== 'string') {
      log(
        `oauth_refresh_failed provider=${connection.provider} status=${answered.status}`,
      );
      // An early Instagram refresh that failed for a passing reason: the stored token still works, and the next call tries again.
      if (
        instagram &&
        Date.parse(connection.tokens.expiresAt) - REFRESH_MARGIN_MS > now
      )
        return { accessToken: connection.tokens.accessToken };
      return { error: 'provider_unavailable' };
    }
    const tokens = instagram
      ? {
          accessToken: answered.body.access_token,
          expiresAt: expiryOf(answered.body.expires_in, now),
        }
      : {
          accessToken: answered.body.access_token,
          refreshToken:
            typeof answered.body.refresh_token === 'string' &&
            answered.body.refresh_token
              ? answered.body.refresh_token
              : connection.tokens.refreshToken,
          expiresAt:
            found.target.serverId && !(Number(answered.body.expires_in) > 0)
              ? null
              : expiryOf(answered.body.expires_in, now),
        };
    if (
      await store.saveRefreshedTokens(
        workspaceId,
        connection.id,
        connection.token_version,
        tokens,
      )
    )
      return { accessToken: tokens.accessToken };
    // Another caller refreshed first: use what they stored.
    const current = await store.getConnection(workspaceId, connection.id);
    if (!current || current.status !== 'active')
      return { error: 'connection_expired' };
    return stillValid(current.tokens, now)
      ? { accessToken: current.tokens.accessToken }
      : { error: 'provider_unavailable' };
  }

  return {
    async freshAccessToken({
      store,
      workspaceId,
      connection,
      fetcher = fetch,
      now = Date.now(),
      log = console.error,
    }) {
      // No expiry (a custom server's token without expires_in): used as is.
      const margin =
        oauthProviders[connection.provider]?.style === 'instagram'
          ? INSTAGRAM_REFRESH_MARGIN_MS
          : REFRESH_MARGIN_MS;
      if (
        connection.tokens.expiresAt === null ||
        Date.parse(connection.tokens.expiresAt) - margin > now
      )
        return { accessToken: connection.tokens.accessToken };
      const key = `${workspaceId}:${connection.id}`;
      if (!inflight.has(key)) {
        inflight.set(
          key,
          refreshOnce({
            store,
            workspaceId,
            connection,
            fetcher,
            now,
            log,
          }).finally(() => inflight.delete(key)),
        );
      }
      return inflight.get(key);
    },
  };
}
export const { freshAccessToken } = createTokenRefresher();

// Best effort: a provider that cannot be reached must not block disconnecting. `target` (the connection's client) is needed by Kakao
// and Naver only; without it they skip revoking.
export async function revokeAtProvider({
  provider,
  tokens,
  target,
  fetcher = fetch,
}) {
  if (!isOAuthProvider(provider) || !oauthProviders[provider].revokeUrl) return;
  const { style, revokeUrl } = oauthProviders[provider];
  if (style === 'kakao') {
    // Unlink takes a live access token: an expired one is refreshed first, and the new tokens are not saved (the row is about to go).
    if (!target || !tokens?.accessToken) return;
    let accessToken = tokens.accessToken;
    if (!(Date.parse(tokens.expiresAt) - REFRESH_MARGIN_MS > Date.now())) {
      if (!tokens.refreshToken) return;
      const answered = await tokenRequest(
        target,
        { grant_type: 'refresh_token', refresh_token: tokens.refreshToken },
        fetcher,
      );
      if (!answered.ok || typeof answered.body?.access_token !== 'string')
        return;
      accessToken = answered.body.access_token;
    }
    await postForm(revokeUrl, {}, fetcher, {
      Authorization: `Bearer ${accessToken}`,
    });
    return;
  }
  if (!tokens?.refreshToken) return;
  // Naver: revoking the refresh token revokes the pair.
  if (style === 'naver') {
    if (target)
      await postForm(
        revokeUrl,
        {
          ...clientAuth(target).values,
          token: tokens.refreshToken,
          token_type_hint: 'refresh_token',
        },
        fetcher,
      );
    return;
  }
  await postForm(revokeUrl, { token: tokens.refreshToken }, fetcher);
}
// A custom server's grant (RFC 7009), when it offers a revocation endpoint: the refresh token if there is one, else the access token.
async function revokeAtServer({ store, workspaceId, connection, fetcher }) {
  const { target } = await recordedTarget({
    store,
    workspaceId,
    provider: connection.provider,
    oauthApp: connection.oauth_app,
    oauthClientId: connection.oauth_client_id,
  });
  const token =
    connection.tokens?.refreshToken ?? connection.tokens?.accessToken;
  if (!target?.revokeUrl || !token) return;
  const auth = clientAuth(target);
  await postForm(
    target.revokeUrl,
    { token, ...auth.values },
    fetcher,
    auth.headers,
  );
}

// Disconnects one connection: revokes the grant at the provider (best effort), then calls `deleteRow` (the caller's audited delete).
// A provider revoke cancels the whole grant for that account and app, so it is skipped while any other workspace or user still uses the account.
// Returns false when the connection does not exist in this workspace.
export async function disconnectConnection({
  store,
  workspaceId,
  connectionId,
  fetcher = fetch,
  deleteRow,
}) {
  const summary = await store.getConnectionSummary(workspaceId, connectionId);
  if (!summary) return false;
  // Every custom server connection is its own grant, so it is always revoked.
  if (mcpServerOf(summary.provider)) {
    let connection = null;
    try {
      connection = await store.getConnection(workspaceId, connectionId);
    } catch (error) {
      if (error?.name !== 'CredentialUnavailableError') throw error;
    }
    if (connection)
      await revokeAtServer({ store, workspaceId, connection, fetcher }).catch(
        () => {},
      );
  } else if (
    summary.account_ref &&
    (await store.countAccountCopies({
      provider: summary.provider,
      accountRef: summary.account_ref,
      exceptId: connectionId,
    })) === 0
  ) {
    let connection = null;
    try {
      connection = await store.getConnection(workspaceId, connectionId);
    } catch (error) {
      if (error?.name !== 'CredentialUnavailableError') throw error;
    }
    // Kakao and Naver revoke with the connection's own client: none when it is gone or changed.
    const target =
      connection &&
      ['kakao', 'naver'].includes(oauthProviders[summary.provider]?.style)
        ? (
            await recordedTarget({
              store,
              workspaceId,
              provider: summary.provider,
              oauthApp: connection.oauth_app,
              oauthClientId: connection.oauth_client_id,
            }).catch(() => ({}))
          ).target
        : undefined;
    await revokeAtProvider({
      provider: summary.provider,
      tokens: connection?.tokens ?? null,
      target,
      fetcher,
    });
  }
  await deleteRow();
  return true;
}
