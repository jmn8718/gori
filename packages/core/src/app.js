import { principalFromKey, resolvePrincipal } from './principal.js';
import { runTool } from './run.js';
import { readFormBody, readJsonBody } from './body.js';
import { handleMcp } from './mcp.js';
import { effectiveLimit, nextPeriodStart } from './quota.js';
import { effectiveRateLimits } from './rate.js';
import { createConnectionResolver } from './connections.js';
import { OAuthError } from './oauth/errors.js';
import {
  completeAuthorization,
  disconnectConnection,
  random,
  redirectUri,
  startAuthorization,
} from './oauth/flow.js';
import { allowsConnections, allowsTool, visibleTools } from './scope.js';
import { connectionTarget, narrowScopes } from './integrations.js';
import { ADMIN_PATH, DASHBOARD_PATH } from './dashboard.js';
import { accessOf } from './idempotency.js';
import { loadCustomMcp, publicTool } from './custom-mcp.js';
import {
  APPROVAL_TTL_MS,
  approvalBody,
  expireIfDue,
  instanceApprovalDefault,
  pollApproval,
} from './approvals.js';
import { startVerification } from './oauth/verify.js';
import { renderApprovalPage, renderContinuePage } from './approval-page.js';
import { tools } from './tools.js';
import { limitsFor } from './plugins.js';
import { emitApprovalEvent, emitWebhook } from './webhooks.js';
import { approvalMessage } from './email/messages.js';
import { availableTriggers, prepareTrigger, triggerView } from './triggers.js';
const json = (data, status = 200, headers) =>
  Response.json(data, { status, headers });
const OAUTH_STATUS = {
  connection_limit_reached: 403,
  invalid_input: 400,
  oauth_not_configured: 409,
  provider_disabled: 409,
  oauth_app_not_configured: 409,
  label_taken: 409,
};

// The end user a request acts for: printable ASCII without spaces, 1-128 characters. No header means the workspace accounts ('').
const USER_ID = /^[\x21-\x7e]{1,128}$/;
export function parseUserId(request) {
  const value = request.headers.get('gori-user-id');
  if (value === null) return { userId: '' };
  return USER_ID.test(value) ? { userId: value } : { error: 'invalid_input' };
}

// What the person sees after approving (or refusing) at the provider, when the flow was started by an agent and they have no dashboard session.
// Fixed text per result: nothing from the request is ever echoed, and the page loads no scripts, styles or images from anywhere.
const RESULT_PAGE = {
  connected: ['Account connected.', '계정이 연결되었습니다.'],
  reconnected: ['Account reconnected.', '계정이 다시 연결되었습니다.'],
  denied: [
    'Access was denied. Nothing was connected.',
    '접근이 거부되었습니다. 연결된 것이 없습니다.',
  ],
  connection_limit_reached: [
    'This workspace has reached its connection limit. Nothing was connected.',
    '이 워크스페이스는 연결 한도에 도달했습니다. 연결된 것이 없습니다.',
  ],
  failed: [
    'Connecting failed. Nothing was connected. Try again from where you started.',
    '연결에 실패했습니다. 연결된 것이 없습니다. 시작한 곳에서 다시 시도하세요.',
  ],
};
function resultPage(result, headers) {
  const [en, ko] = RESULT_PAGE[result] ?? RESULT_PAGE.failed;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Gori</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;min-height:100vh;place-items:center;background:#0f172a;color:#e2e8f0}main{max-width:32rem;padding:2rem}h1{font-size:1.25rem}</style></head>
<body><main><h1>Gori</h1><p>${en}</p><p lang="ko">${ko}</p><p>You can close this tab. · 이 탭은 닫아도 됩니다.</p></main></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      ...headers,
      'content-type': 'text/html; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

// The provider sends the person's browser here. No API key is involved: the one-use state is the authority and fixes the workspace.
// A flow started from a dashboard (admin, or member) returns to that integration's page in that dashboard (a fixed destination; the workspace id and
// integration come from the stored state, not the request). A custom MCP server's flow returns to that server's page (`mcp:<id>`), and a state
// from before per-integration connections names only its provider. A flow started with a workspace key shows a self-contained result page instead.
async function handleOAuthCallback(
  request,
  env,
  { store, fetcher, log, recordExecution, catalog },
) {
  const headers = {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };
  const base = redirectUri(env);
  if (!base)
    return Response.json(
      { error: 'oauth_not_configured' },
      { status: 409, headers },
    );
  const query = new URL(request.url).searchParams;
  const completed = await completeAuthorization({
    store,
    env,
    code: query.get('code') ?? undefined,
    state: query.get('state') ?? undefined,
    error: query.get('error') ?? undefined,
    fetcher,
    log,
  });
  const { workspaceId, provider, integration, result, source } = completed;
  if (!workspaceId)
    return Response.json({ error: 'invalid_state' }, { status: 400, headers });
  if (completed.purpose === 'verify') {
    const name = verifyCookie(completed.approvalId);
    const page = await finishApproval(completed, env, {
      store,
      fetcher,
      log,
      recordExecution,
      catalog,
      sameBrowser:
        Boolean(query.get('state')) &&
        cookieOf(request, name) === query.get('state'),
    });
    page.headers.append(
      'set-cookie',
      cookie(env, name, '', {
        path: '/v1/oauth/callback',
        sameSite: 'Lax',
        maxAge: 0,
      }),
    );
    return page;
  }
  if (source !== 'dashboard' && source !== 'member')
    return resultPage(result, headers);
  const location = `${new URL(base).origin}${source === 'member' ? DASHBOARD_PATH : ADMIN_PATH}/#/workspaces/${encodeURIComponent(workspaceId)}/integrations/${encodeURIComponent(integration && integration !== 'mcp' ? integration : provider)}?oauth=${result}`;
  return new Response(null, { status: 302, headers: { ...headers, location } });
}

// Approve and the verify callback must come from the browser that opened the review page: the link token alone (which the agent holds)
// cannot skip the review. The review page sets a per-approval cookie that Approve must echo; Approve sets one holding the verify state.
// Both are per approval, so approving two in one browser keeps both bindings.
const verifyCookie = (approvalId) => `gori_verify_${approvalId}`;
const reviewCookie = (approvalId) => `gori_review_${approvalId}`;
function cookieOf(request, name) {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name)
      return part.slice(at + 1).trim();
  }
  return null;
}
const cookie = (env, name, value, { path, sameSite, maxAge }) =>
  `${name}=${value}; Path=${path}; Max-Age=${Math.max(0, Math.floor(maxAge))}; HttpOnly; SameSite=${sameSite}${redirectUri(env)?.startsWith('https:') ? '; Secure' : ''}`;
const secondsUntil = (iso) => (Date.parse(iso) - Date.now()) / 1000;

// The page a settled approval shows: its outcome, never the provider's data.
function settledPage(row) {
  if (row.status === 'denied' || row.status === 'expired')
    return renderApprovalPage(row.status);
  if (row.errorCode)
    return renderApprovalPage('approved_failed', { error: row.errorCode });
  return renderApprovalPage(
    row.status === 'approved' && row.executionId ? 'approved_ok' : 'settled',
  );
}
const linkDetails = (row, details) => ({
  approval_id: row.id,
  ...details,
  ...(row.userId ? { user_id: row.userId } : {}),
});
// Best effort, as other audits: a failed record is logged without detail and never changes the outcome.
async function linkAudit(store, log, row, action, details) {
  try {
    await store.recordAuditEvent({
      workspaceId: row.workspaceId,
      action,
      targetId: row.id,
      actor: 'link',
      details: linkDetails(row, details),
    });
  } catch {
    log(`audit_record_failed approval=${row.id}`);
  }
}

// The account owner's link: GET review, POST approve or deny. No API key: the link token is the authority, read from the query on review
// and from the form body on the posts. An unknown id or a wrong token is one generic page.
async function handleApprovalLink(
  request,
  env,
  { store, log, catalog = tools },
  approvalId,
  action,
) {
  const form = action === 'review' ? null : await readFormBody(request, 4096);
  const token =
    action === 'review'
      ? new URL(request.url).searchParams.get('t')
      : form?.get('t');
  const row = token ? await store.findApprovalByToken(approvalId, token) : null;
  // Members decide theirs on the dashboard (#77): the link opens and decides only an account owner's.
  if (!row || row.approver === 'members') return renderApprovalPage('invalid');
  if ((await expireIfDue(store, row)) !== 'pending')
    return settledPage({
      ...row,
      status: row.status === 'pending' ? 'expired' : row.status,
    });
  if (action === 'deny') {
    if (
      !(await store.settleApproval(row.workspaceId, row.id, {
        from: 'pending',
        to: 'denied',
      }))
    )
      return settledPage(await store.getApproval(row.workspaceId, row.id));
    await linkAudit(store, log, row, 'approval.denied', {
      tool_id: row.toolId,
    });
    await emitApprovalEvent(store, row.workspaceId, row.id, log);
    return renderApprovalPage('denied');
  }
  const connection = await store.getConnection(
    row.workspaceId,
    row.connectionId,
  );
  if (action === 'review') {
    let input;
    try {
      input = await store.getApprovalInput(row.workspaceId, row.id);
    } catch {
      log(`approval_input_unreadable approval=${row.id}`);
      return renderApprovalPage('invalid');
    }
    const review = random();
    const page = renderApprovalPage('review', {
      approval: row,
      tool: catalog.find((entry) => entry.id === row.toolId),
      connection,
      input,
      token,
      review,
    });
    page.headers.append(
      'set-cookie',
      cookie(env, reviewCookie(row.id), review, {
        path: `/v1/approvals/${row.id}`,
        sameSite: 'Strict',
        maxAge: secondsUntil(row.expiresAt),
      }),
    );
    return page;
  }
  const review = cookieOf(request, reviewCookie(row.id));
  if (!review || review !== form.get('r')) return renderApprovalPage('invalid');
  try {
    const { authorizeUrl, state, expiresAt } = await startVerification({
      store,
      env,
      workspaceId: row.workspaceId,
      connectionId: row.connectionId,
      approvalId: row.id,
      force: connection?.approval_signin !== 'quick',
    });
    const page = renderContinuePage(authorizeUrl, connection.provider);
    page.headers.append(
      'set-cookie',
      cookie(env, verifyCookie(row.id), state, {
        path: '/v1/oauth/callback',
        sameSite: 'Lax',
        maxAge: secondsUntil(expiresAt),
      }),
    );
    return page;
  } catch (error) {
    if (error instanceof OAuthError) return renderApprovalPage('invalid');
    throw error;
  }
}

// The verify sign-in came back. Only the connection's own account may approve, only while the approval is pending and unexpired, and only the
// caller that wins the pending -> approved compare-and-set runs the write, so it runs at most once.
async function finishApproval(
  { workspaceId, approvalId, accountRef, result },
  env,
  { store, fetcher, log, recordExecution, catalog, sameBrowser },
) {
  const row = await store.getApproval(workspaceId, approvalId);
  if (!row || row.approver === 'members') return renderApprovalPage('invalid');
  // Another sign-in (or the link) already settled it: this one changes nothing (and audits nothing).
  const status = await expireIfDue(store, row);
  if (status !== 'pending')
    return renderApprovalPage(status === 'expired' ? 'expired' : 'settled');
  // A sign-in started from another browser (for example a link the agent sent straight to the provider) approves nothing.
  if (!sameBrowser) {
    await linkAudit(store, log, row, 'approval.verify_failed', {
      reason: 'browser_mismatch',
    });
    return renderApprovalPage('pending');
  }
  if (result !== 'verified') return renderApprovalPage('pending');
  if (accountRef !== row.accountRef) {
    await linkAudit(store, log, row, 'approval.verify_failed', {
      tool_id: row.toolId,
    });
    return renderApprovalPage('mismatch');
  }
  const ran = await runApproved(row, {
    store,
    env,
    fetcher,
    log,
    recordExecution,
    catalog,
    audit: (action) =>
      linkAudit(store, log, row, action, { approver_account_ref: accountRef }),
  });
  if (ran.outcome === 'invalid' || ran.outcome === 'settled')
    return renderApprovalPage(ran.outcome);
  return ran.outcome === 'ran' && ran.status === 200
    ? renderApprovalPage('approved_ok')
    : renderApprovalPage('approved_failed', { error: ran.error ?? 'failed' });
}

// Approves a pending approval and runs its write at most once, for the owner's link (#21) and the members' dashboard (#77). Only the caller
// that wins the pending -> approved compare-and-set runs it; `decidedBy` (a member's user id) is stored with that settle. `audit(action)`
// records 'approval.approved' (best effort). Returns { outcome: 'invalid' } (sealed input unreadable), { outcome: 'settled' } (another caller
// won), { outcome: 'failed', error } (refused before the provider, or a throw), or { outcome: 'ran', status, executionId, error }.
export async function runApproved(
  row,
  {
    store,
    env,
    fetcher = fetch,
    log = console.error,
    recordExecution,
    catalog,
    audit,
    decidedBy = null,
  },
) {
  const { workspaceId } = row;
  // Read before the compare-and-set: settling erases the sealed input.
  let input;
  try {
    input = await store.getApprovalInput(workspaceId, row.id);
  } catch {
    log(`approval_input_unreadable approval=${row.id}`);
    return { outcome: 'invalid' };
  }
  if (
    !(await store.settleApproval(workspaceId, row.id, {
      from: 'pending',
      to: 'approved',
      decidedBy,
    }))
  )
    return { outcome: 'settled' };
  // From here every path stores an outcome: an `approved` row with none would read as success.
  const fail = async (errorCode) => {
    await store.settleApproval(workspaceId, row.id, {
      from: 'approved',
      to: 'failed',
      errorCode,
    });
    await emitApprovalEvent(store, workspaceId, row.id, log);
    return { outcome: 'failed', error: errorCode };
  };
  let sent = false;
  try {
    await audit('approval.approved');
    const key = await store.getActiveApiKey(row.apiKeyId);
    if (!key) return await fail('unauthorized');
    const principal = await principalFromKey(key, { store, log });
    const deps = await workspaceDeps({
      principal,
      store,
      env,
      userId: row.userId,
      fetcher,
      log,
    });
    sent = true;
    const run = await runTool({
      principal,
      toolId: row.toolId,
      input,
      channel: 'http',
      fetcher,
      log,
      recordExecution,
      ...deps,
      approved: {
        approvalId: row.id,
        accountRef: row.accountRef,
        connectionId: row.connectionId,
      },
      catalog,
    });
    // A refusal before the provider (quota, connection, scope) fails the approval; a provider answer keeps it approved, with its outcome.
    if (run.providerAttempts === 0 && run.status !== 200)
      return await fail(run.error ?? 'failed');
    await store.settleApproval(workspaceId, row.id, {
      from: 'approved',
      to: 'approved',
      executionId: run.executionId ?? null,
      httpStatus: run.status,
      errorCode: run.error ?? null,
    });
    await emitApprovalEvent(store, workspaceId, row.id, log);
    return {
      outcome: 'ran',
      status: run.status,
      executionId: run.executionId ?? null,
      error: run.error ?? null,
    };
  } catch {
    // Before runTool nothing was sent, so it failed; once runTool started a request may have gone out, so it stays approved. Never success.
    log(`approval_run_failed approval=${row.id}`);
    await store.settleApproval(workspaceId, row.id, {
      from: 'approved',
      to: sent ? 'approved' : 'failed',
      httpStatus: 500,
      errorCode: 'internal_error',
    });
    await emitApprovalEvent(store, workspaceId, row.id, log);
    return { outcome: 'failed', error: 'internal_error' };
  }
}

// Renames one of the header user's connections, narrows its scopes, or both. A pending one has no name or scopes to keep yet: the callback
// sets them. Everything is checked before anything is written.
async function updateConnection({
  request,
  store,
  workspaceId,
  userId,
  found,
}) {
  const body = await readJsonBody(request, 4096);
  if (body.error) return json({ error: body.error }, body.status);
  const input = body.input ?? {};
  const keys = Object.keys(input);
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!keys.length || keys.some((key) => key !== 'label' && key !== 'scopes'))
    return json({ error: 'invalid_input' }, 400);
  if (
    'label' in input &&
    (!label || [...label].length > 100 || /\p{Cc}/u.test(label))
  )
    return json({ error: 'invalid_input' }, 400);
  if (
    'scopes' in input &&
    !(
      Array.isArray(input.scopes) &&
      input.scopes.every((scope) => typeof scope === 'string')
    )
  )
    return json({ error: 'invalid_input' }, 400);
  if (found.status === 'pending')
    return json({ error: 'connection_pending' }, 409);
  const scopes =
    'scopes' in input
      ? narrowScopes(found.integration, found.scopes, input.scopes)
      : undefined;
  if (scopes === null) return json({ error: 'invalid_input' }, 400);
  try {
    if ('label' in input) {
      const { previous } = await store.renameConnection(
        workspaceId,
        found.id,
        label,
      );
      await store.recordAuditEvent({
        workspaceId,
        action: 'connection.rename',
        targetId: found.id,
        actor: 'api',
        details: { from: previous, to: label, user_id: userId },
      });
    }
    if (scopes) {
      if (
        !(await store.narrowConnectionScopes({
          workspaceId,
          connectionId: found.id,
          scopes,
        }))
      )
        throw new TypeError('Connection not found');
      await store.recordAuditEvent({
        workspaceId,
        action: 'connection.scopes.set',
        targetId: found.id,
        actor: 'api',
        details: { scopes, user_id: userId },
      });
    }
  } catch (error) {
    if (error instanceof TypeError && error.message === 'Label already used')
      return json({ error: 'label_taken' }, 409);
    if (error instanceof TypeError && error.message === 'Connection not found')
      return json({ error: 'connection_not_found' }, 404);
    throw error;
  }
  return json({
    id: found.id,
    ...('label' in input ? { label } : {}),
    ...(scopes ? { scopes } : {}),
  });
}

// Quota headers for a limited workspace key; a refusal also says how long until the allowance resets.
function quotaHeaders(usage, error) {
  if (!usage) return undefined;
  return {
    'X-Gori-Quota-Limit': String(usage.limit),
    'X-Gori-Quota-Remaining': String(usage.remaining),
    'X-Gori-Quota-Reset': usage.resetsAt,
    ...(error === 'quota_exceeded'
      ? {
          'Retry-After': String(
            Math.max(
              1,
              Math.ceil((nextPeriodStart().getTime() - Date.now()) / 1000),
            ),
          ),
        }
      : {}),
  };
}

// The dashboard page where a signed-in member decides a held write (#77). The origin is the one the OAuth callback uses.
const memberApprovalUrl = (env, workspaceId, approvalId) =>
  `${new URL(redirectUri(env)).origin}${DASHBOARD_PATH}/#/workspaces/${encodeURIComponent(workspaceId)}?tab=approvals&approval=${encodeURIComponent(approvalId)}`;

// Tells people that a write waits (#48): the approval.requested webhook event, and an email to every workspace member when members
// approve. An owner's review link is a bearer link, so it is never emailed. Never throws, and the emails are sent after the response.
async function announceApproval(
  { store, env, mailer, waitUntil, log, workspaceId, userId },
  { toolId, approver = 'owner' },
  created,
) {
  await emitWebhook(
    store,
    workspaceId,
    'approval.requested',
    {
      approval_id: created.id,
      tool_id: toolId,
      user_id: userId,
      status: 'pending',
      approver,
      expires_at: created.expiresAt,
    },
    log,
  );
  if (approver !== 'members' || !mailer?.enabled) return;
  const emails = (async () => {
    // One email per batch of waiting writes: none while an older member approval is still pending, so an agent in a loop cannot
    // fill every member's inbox. "Older" and not "other", so of two writes held at once the first still sends.
    const pending = await store.listApprovals(workspaceId, {
      status: 'pending',
    });
    const mine = pending.find((row) => row.id === created.id);
    const nowIso = new Date().toISOString();
    if (
      pending.some(
        (row) =>
          row.id !== created.id &&
          row.expiresAt > nowIso &&
          (!mine ||
            row.createdAt < mine.createdAt ||
            (row.createdAt === mine.createdAt && row.id < mine.id)),
      )
    )
      return;
    const [workspace, members] = await Promise.all([
      store.getWorkspace(workspaceId),
      store.listMembers(workspaceId),
    ]);
    const message = approvalMessage({
      url: memberApprovalUrl(env, workspaceId, created.id),
      workspaceName: workspace.name,
      toolId,
    });
    // One email each: members never see each other's address.
    await Promise.all(
      members.map((member) => mailer.send({ to: member.email, ...message })),
    );
  })().catch((error) =>
    log(`approval_email_failed error=${error?.name ?? 'Error'}`),
  );
  waitUntil?.(emails);
}

// Everything a call acts through for one principal and end user, built from nothing but its arguments (an approved run rebuilds it later).
// `mailer` and `waitUntil` (optional) are for the email that tells members a write waits.
// Each part exists only for a workspace principal on a deployment with storage, so the operator key gets none of them.
export async function workspaceDeps({
  principal,
  store,
  env,
  userId = '',
  fetcher,
  log,
  mailer,
  waitUntil,
}) {
  // A monthly allowance applies to workspace keys only, and only when a limit is set (workspace value, else GORI_DEFAULT_MONTHLY_CALLS).
  const limited = principal.kind === 'workspace' && store;
  const { limit } = limited
    ? effectiveLimit(principal.monthlyCallLimit, env)
    : { limit: null };
  const ownQuota =
    limit === null
      ? undefined
      : {
          limit,
          reserve: (period, max) =>
            store.reserveCall(principal.workspaceId, period, max),
          release: (period) => store.releaseCall(principal.workspaceId, period),
        };
  // Per-provider rate limits apply to workspace keys on deployments with storage (GORI_RATE_LIMITS, else 60); the operator key is never limited.
  // A plugin may replace either (plugins.js `limits`).
  const limits = limited
    ? await limitsFor(principal.workspaceId, store, env, {
        quota: ownQuota,
        rate: Object.fromEntries(
          Object.entries(effectiveRateLimits(env)).map(
            ([provider, { limit: max }]) => [provider, max],
          ),
        ),
      })
    : {};
  const quota = limits.quota ?? undefined;
  const rateLimit = limited
    ? {
        limits: limits.rate,
        reserve: (provider, minute, max) =>
          store.reserveRate(principal.workspaceId, provider, minute, max),
      }
    : undefined;
  // Idempotency keys and write audit exist per workspace, so the operator key gets neither.
  const idempotency =
    principal.kind === 'workspace' && store
      ? {
          get: (key) => store.getIdempotencyKey(principal.workspaceId, key),
          claim: ({ key, fingerprint, toolId }) =>
            store.claimIdempotencyKey({
              workspaceId: principal.workspaceId,
              key,
              fingerprint,
              toolId,
            }),
          finish: (key, outcome) =>
            store.finishIdempotencyKey(principal.workspaceId, key, outcome),
          release: (key) =>
            store.releaseIdempotencyKey(principal.workspaceId, key),
        }
      : undefined;
  const audit = idempotency
    ? (event) =>
        store.recordAuditEvent({
          workspaceId: principal.workspaceId,
          ...event,
          actor: 'api',
          details: { ...event.details, ...(userId ? { user_id: userId } : {}) },
        })
    : undefined;
  // Workspace keys use the workspace's own OAuth connections, for that user; the operator has none.
  const connections =
    principal.kind === 'workspace' && store
      ? createConnectionResolver({
          store,
          env,
          workspaceId: principal.workspaceId,
          userId,
          fetcher,
          log,
        })
      : undefined;
  // A held write needs a link to its review page, so it needs the public URL; without one `create` returns null and the write is refused.
  // The policies are always read, so a workspace's "required" is never ignored.
  const approvals = idempotency
    ? {
        instanceDefault: instanceApprovalDefault(env),
        // Read only when a write runs, never on every request.
        policies: () => store.getToolPolicies(principal.workspaceId),
        create: async (args) => {
          if (!redirectUri(env)) return null;
          const created = await store.createApproval({
            workspaceId: principal.workspaceId,
            userId,
            apiKeyId: principal.apiKeyId,
            ttlMs: APPROVAL_TTL_MS,
            ...args,
          });
          if (created)
            await announceApproval(
              {
                store,
                env,
                mailer,
                waitUntil,
                log,
                workspaceId: principal.workspaceId,
                userId,
              },
              args,
              created,
            );
          return created;
        },
        get: (approvalId) =>
          store.getApproval(principal.workspaceId, approvalId),
      }
    : undefined;
  return { quota, rateLimit, idempotency, audit, connections, approvals };
}

// Portable Fetch API boundary: adapters supply configuration and infrastructure.
// `store` (optional) authenticates workspace API keys; `fetcher` and `log` are injectable for tests.
// `recordExecution(event)` (optional) receives one usage event per authenticated execute request.
// The caller's User-Agent, kept as untrusted display text. /mcp is stateless, so initialize's clientInfo never reaches a later tools/call.
const clientOf = (request) =>
  request.headers.get('user-agent')?.trim().slice(0, 200) || null;

export async function handleRequest(
  request,
  env = {},
  {
    store,
    fetcher = fetch,
    log = console.error,
    recordExecution,
    catalog,
    mailer,
    waitUntil,
  } = {},
) {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/health') {
    return json({ name: 'Gori', nameKo: '고리', status: 'ok' });
  }
  if (request.method === 'GET' && path === '/v1/oauth/callback') {
    return store
      ? handleOAuthCallback(request, env, {
          store,
          fetcher,
          log,
          recordExecution,
          catalog,
        })
      : json({ error: 'not_found' }, 404);
  }
  const link = path.match(/^\/v1\/approvals\/([^/]+)\/(review|approve|deny)$/);
  if (link && request.method === (link[2] === 'review' ? 'GET' : 'POST')) {
    return store
      ? handleApprovalLink(
          request,
          env,
          { store, log, catalog },
          link[1],
          link[2],
        )
      : json({ error: 'not_found' }, 404);
  }
  const { principal, response } = await resolvePrincipal(request, env, {
    store,
    log,
  });
  if (response) return response;
  // The Gori-User-Id header picks the end user on every route that touches connections; it is checked before any of them reads the store.
  const one = ['GET', 'PATCH', 'DELETE'].includes(request.method)
    ? path.match(/^\/v1\/connections\/([^/]+)$/)
    : null;
  const { userId, error: userError } = parseUserId(request);
  if (
    userError &&
    (path === '/mcp' ||
      path.startsWith('/v1/connections') ||
      path.startsWith('/v1/triggers') ||
      path.startsWith('/v1/approvals/') ||
      /^\/v1\/tools\/[^/]+\/execute$/.test(path))
  )
    return json({ error: 'invalid_input' }, 400);
  const { quota, rateLimit, idempotency, audit, connections, approvals } =
    await workspaceDeps({
      principal,
      store,
      env,
      userId,
      fetcher,
      log,
      mailer,
      waitUntil,
    });
  if (
    (request.method === 'GET' && path === '/v1/connections') ||
    (request.method === 'POST' && path === '/v1/connections/start') ||
    one
  ) {
    if (!store) return json({ error: 'not_found' }, 404);
    if (principal.kind !== 'workspace')
      return json({ error: 'forbidden' }, 403);
    if (!allowsConnections(principal.scope))
      return json({ error: 'tool_not_allowed' }, 403);
    if (one) {
      const found = await connections.get(one[1]);
      if (!found) return json({ error: 'connection_not_found' }, 404);
      if (request.method === 'GET') return json(found);
      const { workspaceId } = principal;
      if (request.method === 'PATCH')
        return updateConnection({ request, store, workspaceId, userId, found });
      await disconnectConnection({
        store,
        workspaceId,
        connectionId: found.id,
        fetcher,
        deleteRow: async () => {
          const removed = await store.deleteConnection(workspaceId, found.id);
          if (removed)
            await store.recordAuditEvent({
              workspaceId,
              action: 'connection.delete',
              targetId: found.id,
              actor: 'api',
              details: { ...removed, user_id: userId },
            });
        },
      });
      return json({ id: found.id });
    }
    if (request.method === 'GET')
      return json({ connections: await connections.list() });
    const body = await readJsonBody(request, 4096);
    if (body.error) return json({ error: body.error }, body.status);
    const {
      provider,
      scopes,
      label,
      connection_id: reconnectId,
      oauth_app: oauthApp,
    } = body.input ?? {};
    const named = connectionTarget(provider);
    if (named && !principal.integrations.has(named.integration))
      return json({ error: 'integration_not_enabled' }, 403);
    try {
      const { authorizeUrl, connectionId, expiresAt } =
        await startAuthorization({
          store,
          env,
          workspaceId: principal.workspaceId,
          userId,
          provider,
          scopes,
          label,
          reconnectId,
          oauthApp,
        });
      return json({
        connection_id: connectionId,
        authorize_url: authorizeUrl,
        expires_at: expiresAt,
      });
    } catch (error) {
      if (error instanceof OAuthError)
        return json({ error: error.code }, OAUTH_STATUS[error.code] ?? 400);
      throw error;
    }
  }
  // Polling triggers (#13) for the end user in Gori-User-Id: list (with the triggers the key may use), create, read, enable or disable,
  // and delete. A key reaches the triggers of the integrations whose tools its scope allows.
  const triggerOne = path.match(/^\/v1\/triggers\/([^/]+)$/);
  if (path === '/v1/triggers' || triggerOne) {
    if (!store) return json({ error: 'not_found' }, 404);
    if (principal.kind !== 'workspace')
      return json({ error: 'forbidden' }, 403);
    const { workspaceId } = principal;
    const allowed = [...principal.integrations].filter((id) =>
      tools.some(
        (tool) => tool.provider === id && allowsTool(principal.scope, tool.id),
      ),
    );
    const audit = (action, targetId, details) =>
      store.recordAuditEvent({
        workspaceId,
        action,
        targetId,
        actor: 'api',
        details: { ...details, user_id: userId },
      });
    if (!triggerOne) {
      if (request.method === 'GET')
        return json({
          triggers: availableTriggers(allowed),
          instances: (
            await store.listTriggerInstances(workspaceId, { userId })
          ).map(triggerView),
        });
      if (request.method !== 'POST') return json({ error: 'not_found' }, 404);
      const body = await readJsonBody(request, 4096);
      if (body.error) return json({ error: body.error }, body.status);
      const prepared = await prepareTrigger({
        store,
        workspaceId,
        userId,
        body: body.input,
        allowed,
        fetcher,
        log,
      });
      if (prepared.error) {
        const { status, ...rest } = prepared;
        return json(rest, status);
      }
      const made = await store.createTriggerInstance(prepared.instance);
      await audit('trigger.create', made.id, { trigger_id: made.trigger_id });
      return json(triggerView(made), 201);
    }
    const found = await store.getTriggerInstance(workspaceId, triggerOne[1]);
    // Another end user's instance answers as a missing one.
    if (!found || found.user_id !== userId)
      return json({ error: 'trigger_instance_not_found' }, 404);
    if (request.method === 'GET') return json(triggerView(found));
    if (request.method === 'DELETE') {
      await store.deleteTriggerInstance(workspaceId, found.id);
      await audit('trigger.delete', found.id, { trigger_id: found.trigger_id });
      return json({ id: found.id });
    }
    if (request.method !== 'PATCH') return json({ error: 'not_found' }, 404);
    const body = await readJsonBody(request, 1024);
    if (body.error) return json({ error: body.error }, body.status);
    const { enabled, ...rest } = body.input ?? {};
    if (typeof enabled !== 'boolean' || Object.keys(rest).length > 0)
      return json({ error: 'invalid_input' }, 400);
    if (
      await store.setTriggerInstanceStatus(
        workspaceId,
        found.id,
        enabled ? 'enabled' : 'disabled',
        enabled ? null : 'disabled_by_user',
      )
    )
      await audit(enabled ? 'trigger.enable' : 'trigger.disable', found.id, {
        trigger_id: found.trigger_id,
      });
    return json(
      triggerView(await store.getTriggerInstance(workspaceId, found.id)),
    );
  }
  // Where the account owner reviews a held write. The origin is the one the OAuth callback uses.
  // Members decide on the dashboard (#77): their link is the dashboard's page for the approval, which needs a signed-in member.
  const approvalUrl = ({ approvalId, token, approver }) =>
    approver === 'members'
      ? memberApprovalUrl(env, principal.workspaceId, approvalId)
      : `${new URL(redirectUri(env)).origin}/v1/approvals/${approvalId}/review?t=${token}`;
  const withLink = (result) =>
    result.pending
      ? {
          ...result,
          pending: { ...result.pending, url: approvalUrl(result.pending) },
        }
      : result;
  const poll = (approvalId) =>
    pollApproval({
      store,
      workspaceId: principal.workspaceId,
      userId,
      approvalId,
      rateLimit,
    });
  const polled =
    request.method === 'GET' ? path.match(/^\/v1\/approvals\/([^/]+)$/) : null;
  if (polled) {
    if (!store) return json({ error: 'not_found' }, 404);
    if (principal.kind !== 'workspace')
      return json({ error: 'forbidden' }, 403);
    if (!allowsConnections(principal.scope))
      return json({ error: 'tool_not_allowed' }, 403);
    const { body, status, error, retryAfter } = await poll(polled[1]);
    return body
      ? json(body)
      : json(
          { error },
          status,
          retryAfter ? { 'Retry-After': String(retryAfter) } : undefined,
        );
  }
  // Custom MCP tool IDs carry the remote tool's name, which may hold capitals, digits and hyphens.
  const match =
    request.method === 'POST'
      ? path.match(/^\/v1\/tools\/([A-Za-z0-9_.-]+)\/execute$/)
      : null;
  // A workspace's own MCP server tools, read only on the routes that list or run tools.
  const custom =
    principal.kind === 'workspace' &&
    store &&
    ((request.method === 'GET' && path === '/v1/tools') ||
      path === '/mcp' ||
      match?.[1].startsWith('mcp.'))
      ? await loadCustomMcp({
          store,
          workspaceId: principal.workspaceId,
          fetcher,
          log,
        })
      : undefined;
  if (request.method === 'GET' && path === '/v1/tools') {
    const own = (custom?.tools ?? [])
      .filter(
        (tool) =>
          allowsTool(principal.scope, tool.id) &&
          principal.integrations.has(tool.provider),
      )
      .map((tool) => ({ ...publicTool(tool), access: accessOf(tool) }));
    return json({
      tools: [...visibleTools(principal.scope, principal.integrations), ...own],
    });
  }
  if (path === '/mcp') {
    return handleMcp(request, {
      principal,
      env,
      getApproval: connections ? poll : undefined,
      listConnections: async () => (connections ? connections.list() : []),
      customTools: custom?.tools.filter((tool) =>
        principal.integrations.has(tool.provider),
      ),
      runTool: async ({ toolId, input, idempotencyKey }) =>
        withLink(
          await runTool({
            principal,
            toolId,
            input,
            channel: 'mcp',
            client: clientOf(request),
            fetcher,
            log,
            recordExecution,
            quota,
            connections,
            rateLimit,
            custom,
            idempotencyKey,
            idempotency,
            approvals,
            audit,
            catalog,
          }),
        ),
    });
  }
  if (match) {
    const body = await readJsonBody(request, 262144);
    const {
      status,
      providerAttempts,
      quota: usage,
      connectionId,
      retryAfter,
      executionId,
      replayed,
      pending,
      approval,
      ...result
    } = await runTool({
      principal,
      toolId: match[1],
      input: body.input,
      channel: 'http',
      client: clientOf(request),
      fetcher,
      log,
      recordExecution,
      quota,
      connections,
      rateLimit,
      custom,
      idempotencyKey: request.headers.get('Idempotency-Key') ?? undefined,
      idempotency,
      approvals,
      audit,
      catalog,
      failure: body.error
        ? { status: body.status, error: body.error }
        : undefined,
    });
    // A held write answers the review link; a replay of one answers the approval's state. Never the stored row.
    if (pending)
      return json(
        {
          status: 'pending_approval',
          approval_id: pending.approvalId,
          approval_url: approvalUrl(pending),
          approver: pending.approver ?? 'owner',
          expires_at: pending.expiresAt,
        },
        status,
        quotaHeaders(usage),
      );
    if (approval)
      return json(approvalBody(approval), status, {
        'Idempotent-Replayed': 'true',
        ...quotaHeaders(usage),
      });
    return Response.json(
      replayed
        ? {
            replayed: true,
            execution_id: executionId,
            ...(result.error ? { error: result.error } : {}),
          }
        : executionId
          ? { ...result, execution_id: executionId }
          : result,
      {
        status,
        headers: {
          ...(replayed ? { 'Idempotent-Replayed': 'true' } : {}),
          ...quotaHeaders(usage, result.error),
          ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
        },
      },
    );
  }
  return json({ error: 'not_found' }, 404);
}
