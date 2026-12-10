// HTTP adapter for the member dashboard API under /v1/dashboard: route table, CSRF checks, session principal, errors.
// It exists only with storage and GORI_PUBLIC_URL, and never depends on GORI_ADMIN_KEY.
import {
  STATUS as ADMIN_STATUS,
  fail,
  findRoute,
  runRoute,
  toRoute,
  workspaceRoutes,
} from '../admin/http.js';
import { part } from '../plugins.js';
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

// Each route: method, path pattern (":name" captures one segment), options, handler. `public` routes need no session;
// `body` routes read a JSON body. The handler gets { env, store, service, mailer, log, waitUntil, clientAddress, createAudit, request,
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
  ...workspaceRoutes(),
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
    clientAddress,
  } = {},
) {
  const url = new URL(request.url);
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`))
    return null;
  if (!store || !env.GORI_PUBLIC_URL) return fail('not_found', 404);

  const found = findRoute(
    [...ROUTES, ...part('routes', 'dashboard').map(toRoute)],
    url.pathname.slice(BASE.length + 1),
    request.method,
  );
  if (found instanceof Response) return found;
  const { route } = found;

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
  // A create answers 200 here, not the 201 of /v1/admin (docs/api.md).
  return runRoute(request, found, {
    context: {
      env,
      store,
      service,
      mailer,
      log,
      waitUntil,
      clientAddress,
      createAudit,
      request,
      principal,
    },
    status: STATUS,
    name: 'dashboard',
    log,
  });
}
