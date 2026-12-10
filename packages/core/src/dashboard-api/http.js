// HTTP adapter for the member dashboard API under /v1/dashboard: route table, CSRF checks, session principal, errors.
// It exists only with storage and GORI_PUBLIC_URL, and never depends on GORI_ADMIN_KEY.
import { AdminError } from '../admin/errors.js';
import {
  STATUS as ADMIN_STATUS,
  match,
  segmentsOf,
  toRoute,
  webhookRoutes,
} from '../admin/http.js';
import { part } from '../plugins.js';
import { readJsonBody } from '../body.js';
import { resolveMemberPrincipal } from './auth.js';
import {
  acceptInvite,
  me,
  readInvite,
  requestSignIn,
  sendInvite,
  signOut,
  updateMe,
  verifySignIn,
} from './account.js';

const BASE = '/v1/dashboard';
const STATUS = {
  ...ADMIN_STATUS,
  invalid_code: 400,
  invite_email_mismatch: 403,
  invite_not_found: 404,
  workspace_not_found: 404,
  last_member: 409,
  approval_not_found: 404,
  approval_settled: 409,
};

const respond = (data, status = 200, headers = {}) =>
  Response.json(data, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
const fail = (error, status, message) =>
  respond(message ? { error, message } : { error }, status);

// Each route: method, path pattern (":name" captures one segment), options, handler. `public` routes need no session;
// `body` routes read a JSON body. The handler gets { env, store, service, mailer, log, waitUntil, createAudit, request,
// principal, params, query, body } and returns data (200) or a Response. The workspace routes mirror /v1/admin and run on the
// admin service with the member principal, which answers 404 workspace_not_found for any workspace the user is not a member of.
// Operator-only routes (quota, adding a member without an invite, renaming, ...) are deliberately absent.
export const ROUTES = [
  ['POST', 'sign-in', { public: true, body: true }, requestSignIn],
  ['POST', 'sign-in/verify', { public: true, body: true }, verifySignIn],
  ['POST', 'sign-out', { public: true }, signOut],
  ['GET', 'me', me],
  ['PATCH', 'me', { body: true }, updateMe],
  ['GET', 'invites/:token', readInvite],
  ['POST', 'invites/:token/accept', acceptInvite],
  [
    'GET',
    'providers',
    ({ service, principal }) => service.listProviders(principal),
  ],
  ['GET', 'tools', ({ service, principal }) => service.listTools(principal)],
  [
    'GET',
    'oauth/providers',
    async ({ service, principal }) =>
      (await service.listOAuthProviders(principal)).map(
        ({ client_id, ...view }) => view,
      ),
  ],
  [
    'GET',
    'workspaces/:id',
    ({ service, principal, params }) =>
      service.memberWorkspace(principal, params.id),
  ],
  [
    'GET',
    'workspaces/:id/keys',
    ({ service, principal, params }) =>
      service.listApiKeys(principal, params.id),
  ],
  [
    'POST',
    'workspaces/:id/keys',
    { body: true },
    ({ service, principal, params, body }) =>
      service.createApiKey(principal, params.id, body),
  ],
  [
    'DELETE',
    'workspaces/:id/keys/:keyId',
    ({ service, principal, params }) =>
      service.revokeApiKey(principal, params.id, params.keyId),
  ],
  [
    'GET',
    'workspaces/:id/credentials',
    ({ service, principal, params }) =>
      service.listCredentials(principal, params.id),
  ],
  [
    'POST',
    'workspaces/:id/credentials',
    { body: true },
    ({ service, principal, params, body }) =>
      service.addCredentials(principal, params.id, body),
  ],
  [
    'PATCH',
    'workspaces/:id/credentials/:credential',
    { body: true },
    ({ service, principal, params, body }) =>
      service.updateCredentials(principal, params.id, params.credential, body),
  ],
  [
    'DELETE',
    'workspaces/:id/credentials/:credential',
    ({ service, principal, params }) =>
      service.deleteCredentials(principal, params.id, params.credential),
  ],
  [
    'GET',
    'workspaces/:id/oauth-apps',
    ({ service, principal, params }) =>
      service.listWorkspaceOAuthApps(principal, params.id),
  ],
  [
    'PUT',
    'workspaces/:id/oauth-apps/:provider',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setWorkspaceOAuthApp(principal, params.id, params.provider, body),
  ],
  [
    'DELETE',
    'workspaces/:id/oauth-apps/:provider',
    ({ service, principal, params }) =>
      service.deleteWorkspaceOAuthApp(principal, params.id, params.provider),
  ],
  [
    'PUT',
    'workspaces/:id/integrations/:provider',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setWorkspaceIntegration(
        principal,
        params.id,
        params.provider,
        body,
      ),
  ],
  [
    'GET',
    'workspaces/:id/mcp-servers',
    ({ service, principal, params }) =>
      service.listMcpServers(principal, params.id),
  ],
  [
    'POST',
    'workspaces/:id/mcp-servers',
    { body: true },
    ({ service, principal, params, body }) =>
      service.createMcpServer(principal, params.id, body),
  ],
  [
    'PATCH',
    'workspaces/:id/mcp-servers/:serverId',
    { body: true },
    ({ service, principal, params, body }) =>
      service.updateMcpServer(principal, params.id, params.serverId, body),
  ],
  [
    'DELETE',
    'workspaces/:id/mcp-servers/:serverId',
    ({ service, principal, params }) =>
      service.deleteMcpServer(principal, params.id, params.serverId),
  ],
  [
    'GET',
    'workspaces/:id/connections',
    ({ service, principal, params }) =>
      service.listConnections(principal, params.id),
  ],
  [
    'POST',
    'workspaces/:id/connections/start',
    { body: true },
    ({ service, principal, params, body }) =>
      service.startConnection(principal, params.id, body),
  ],
  [
    'PATCH',
    'workspaces/:id/connections/:connectionId',
    { body: true },
    ({ service, principal, params, body }) =>
      service.updateConnection(principal, params.id, params.connectionId, body),
  ],
  [
    'PUT',
    'workspaces/:id/connections/:connectionId/approval-signin',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setConnectionApprovalSignin(
        principal,
        params.id,
        params.connectionId,
        body,
      ),
  ],
  [
    'GET',
    'workspaces/:id/tool-policies',
    ({ service, principal, params }) =>
      service.getToolPolicies(principal, params.id),
  ],
  [
    'PUT',
    'workspaces/:id/tool-policies/:toolId',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setToolPolicy(principal, params.id, params.toolId, body),
  ],
  [
    'PUT',
    'workspaces/:id/approval-default',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setApprovalDefault(principal, params.id, body),
  ],
  [
    'DELETE',
    'workspaces/:id/connections/:connectionId',
    ({ service, principal, params }) =>
      service.deleteConnection(principal, params.id, params.connectionId),
  ],
  ...webhookRoutes(),
  // Member approvals (#77): signed-in members only.
  [
    'GET',
    'workspaces/:id/approvals',
    ({ service, principal, params, query }) =>
      service.listApprovals(principal, params.id, {
        status: query.status,
        limit: query.limit,
        cursor: query.cursor,
      }),
  ],
  [
    'GET',
    'workspaces/:id/approvals/:approvalId',
    ({ service, principal, params }) =>
      service.getApproval(principal, params.id, params.approvalId),
  ],
  [
    'POST',
    'workspaces/:id/approvals/:approvalId/approve',
    ({ service, principal, params }) =>
      service.decideApproval(
        principal,
        params.id,
        params.approvalId,
        'approve',
      ),
  ],
  [
    'POST',
    'workspaces/:id/approvals/:approvalId/deny',
    ({ service, principal, params }) =>
      service.decideApproval(principal, params.id, params.approvalId, 'deny'),
  ],
  [
    'GET',
    'workspaces/:id/members',
    ({ service, principal, params }) =>
      service.listMembers(principal, params.id),
  ],
  [
    'DELETE',
    'workspaces/:id/members/:userId',
    ({ service, principal, params }) =>
      service.removeMember(principal, params.id, params.userId),
  ],
  ['POST', 'workspaces/:id/invites', { body: true }, sendInvite],
  // Scoped by the path only: a `workspace` query value is never read.
  [
    'GET',
    'workspaces/:id/usage',
    ({ service, principal, params, query }) =>
      service.workspaceUsage(principal, params.id, {
        since: query.since,
        until: query.until,
        groupBy: query.by,
      }),
  ],
  [
    'GET',
    'workspaces/:id/executions',
    ({ service, principal, params, query }) =>
      service.listExecutions(principal, {
        workspaceId: params.id,
        since: query.since,
        until: query.until,
        limit: query.limit,
        cursor: query.cursor,
        id: query.id,
      }),
  ],
  [
    'DELETE',
    'workspaces/:id/invites/:inviteId',
    ({ service, principal, params }) =>
      service.revokeInvite(principal, params.id, params.inviteId),
  ],
].map(toRoute);

const isWrite = (method) => method !== 'GET' && method !== 'HEAD';

// Returns a Response, or null when the path is not under /v1/dashboard.
export async function handleDashboard(
  request,
  env,
  {
    store,
    service,
    mailer,
    createAudit,
    log = console.error,
    waitUntil = () => {},
  } = {},
) {
  const url = new URL(request.url);
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`))
    return null;
  if (!store || !env.GORI_PUBLIC_URL) return fail('not_found', 404);

  const segments = segmentsOf(url.pathname.slice(BASE.length + 1));
  const candidates = segments
    ? [...ROUTES, ...part('routes', 'dashboard').map(toRoute)]
        .map((route) => ({ route, params: match(route, segments) }))
        .filter(({ params }) => params)
    : [];
  if (!candidates.length) return fail('not_found', 404);
  const chosen = candidates.find(
    ({ route }) => route.method === request.method,
  );
  if (!chosen)
    return respond({ error: 'method_not_allowed' }, 405, {
      allow: candidates.map(({ route }) => route.method).join(', '),
    });
  const { route, params } = chosen;

  // CSRF: a cookie-authenticated write must come from the dashboard's own origin, as JSON (which forms cannot send).
  if (isWrite(route.method)) {
    if (request.headers.get('origin') !== new URL(env.GORI_PUBLIC_URL).origin)
      return fail('forbidden', 403);
    if (
      !(request.headers.get('content-type') ?? '')
        .toLowerCase()
        .startsWith('application/json')
    )
      return fail('unsupported_media_type', 415);
  }
  let principal = null;
  if (!route.public) {
    principal = await resolveMemberPrincipal(request, store, env);
    if (!principal) return fail('unauthorized', 401);
  }
  let body;
  if (route.body) {
    const read = await readJsonBody(request, 4096);
    if (read.error) return fail(read.error, read.status);
    body = read.input;
  }
  try {
    const result = await route.handler({
      env,
      store,
      service,
      mailer,
      log,
      waitUntil,
      createAudit,
      request,
      principal,
      params,
      query: Object.fromEntries(url.searchParams),
      body,
    });
    return result instanceof Response ? result : respond(result);
  } catch (error) {
    if (error instanceof AdminError)
      return fail(
        error.code,
        error.status ?? STATUS[error.code] ?? 400,
        error.message,
      );
    // The route pattern and error name only: never the message, params or body, which may hold codes or tokens.
    log(
      `dashboard_request_failed method=${route.method} route=${route.segments.join('/')} error=${error?.name ?? 'Error'}`,
    );
    return fail('internal_error', 500);
  }
}
