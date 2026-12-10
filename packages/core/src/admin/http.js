// HTTP adapter for the admin service: route table, JSON in and out, status codes. No business rules live here.
import { AdminError } from './errors.js';
import { resolveAdminPrincipal } from './auth.js';
import { readJsonBody } from '../body.js';
import { deliverInvite } from '../email/deliver.js';
import { part } from '../plugins.js';

export const STATUS = {
  invalid_input: 400,
  not_found: 404,
  forbidden: 403,
  credentials_not_configured: 409,
  credential_unavailable: 500,
  provider_disabled: 409,
  oauth_not_configured: 409,
  label_taken: 409,
  workspace_limit_reached: 409,
  connection_limit_reached: 403,
  member_limit_reached: 403,
  integration_not_enabled: 403,
  oauth_app_not_configured: 409,
  public_url_not_configured: 409,
  name_taken: 409,
  mcp_server_unavailable: 502,
  webhook_not_found: 404,
  trigger_instance_not_found: 404,
};

export const respond = (data, status = 200, headers = {}) =>
  Response.json(data, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
export const fail = (error, status, message) =>
  respond(message ? { error, message } : { error }, status);

// Each route: method, path pattern (":name" captures one segment), whether it reads a JSON body, and the service call.
// The handler gets { env, store, mailer, log, waitUntil, service, principal, params, query, body }; `created` marks a 201.
const ROUTES = [
  ['GET', 'me', ({ service, principal }) => service.me(principal)],
  [
    'GET',
    'providers',
    ({ service, principal }) => service.listProviders(principal),
  ],
  ['GET', 'tools', ({ service, principal }) => service.listTools(principal)],
  [
    'GET',
    'workspaces',
    ({ service, principal, query }) =>
      service.listWorkspaces(principal, {
        limit: query.limit,
        cursor: query.cursor,
      }),
  ],
  [
    'POST',
    'workspaces',
    { body: true, created: true },
    ({ service, principal, body }) => service.createWorkspace(principal, body),
  ],
  [
    'GET',
    'workspaces/:id',
    ({ service, principal, params }) =>
      service.getWorkspace(principal, params.id),
  ],
  [
    'PUT',
    'workspaces/:id/quota',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setQuota(principal, params.id, body),
  ],
  ...workspaceRoutes(),
  [
    'GET',
    'integrations',
    ({ service, principal }) => service.listIntegrations(principal),
  ],
  [
    'GET',
    'integrations/:id',
    ({ service, principal, params }) =>
      service.getIntegration(principal, params.id),
  ],
  [
    'PUT',
    'integrations/:id/key',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setPlatformKey(principal, params.id, body),
  ],
  [
    'DELETE',
    'integrations/:id/key',
    ({ service, principal, params }) =>
      service.deletePlatformKey(principal, params.id),
  ],
  [
    'GET',
    'oauth/providers',
    ({ service, principal }) => service.listOAuthProviders(principal),
  ],
  [
    'PUT',
    'oauth/providers/:provider',
    { body: true },
    ({ service, principal, params, body }) =>
      service.setOAuthProvider(principal, params.provider, body),
  ],
  [
    'DELETE',
    'oauth/providers/:provider',
    ({ service, principal, params }) =>
      service.deleteOAuthProvider(principal, params.provider),
  ],
  [
    'PATCH',
    'workspaces/:id',
    { body: true },
    ({ service, principal, params, body }) =>
      service.renameWorkspace(principal, params.id, body),
  ],
  [
    'POST',
    'credentials/rotate',
    ({ service, principal }) => service.rotateCredentials(principal),
  ],
  [
    'POST',
    'workspaces/:id/members',
    { body: true, created: true },
    ({ service, principal, params, body }) =>
      service.addMember(principal, params.id, body),
  ],
  [
    'POST',
    'workspaces/:id/invites',
    { body: true },
    async ({ service, principal, params, body, ...context }) =>
      deliverInvite({
        ...context,
        invite: await service.createInvite(principal, params.id, body),
        workspaceId: params.id,
        lang: body?.lang,
      }),
  ],
  [
    'GET',
    'usage',
    ({ service, principal, query }) =>
      service.usageSummary(principal, {
        workspaceId: query.workspace,
        since: query.since,
        until: query.until,
        groupBy: query.by,
      }),
  ],
  [
    'GET',
    'executions',
    ({ service, principal, query }) =>
      service.listExecutions(principal, {
        workspaceId: query.workspace,
        since: query.since,
        until: query.until,
        limit: query.limit,
        cursor: query.cursor,
        id: query.id,
      }),
  ],
  [
    'GET',
    'audit',
    ({ service, principal, query }) =>
      service.listAuditEvents(principal, {
        workspaceId: query.workspace,
        since: query.since,
        until: query.until,
        limit: query.limit,
        cursor: query.cursor,
      }),
  ],
].map(toRoute);

// A route-table entry [method, pattern, options?, handler] as the matcher reads it; plugins' routes (plugins.js) take the same form.
export function toRoute([method, pattern, options, handler]) {
  return {
    method,
    segments: pattern.split('/'),
    ...(handler ? options : {}),
    handler: handler ?? options,
  };
}

// The workspace routes that are the same under /v1/admin and /v1/dashboard: both run on the admin service, which lets a member reach
// only its own workspaces. `created` marks a 201 under /v1/admin; /v1/dashboard answers 200 for the same call (docs/api.md).
export function workspaceRoutes() {
  return [
    [
      'GET',
      'workspaces/:id/keys',
      ({ service, principal, params }) =>
        service.listApiKeys(principal, params.id),
    ],
    [
      'POST',
      'workspaces/:id/keys',
      { body: true, created: true },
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
      { body: true, created: true },
      ({ service, principal, params, body }) =>
        service.addCredentials(principal, params.id, body),
    ],
    [
      'PATCH',
      'workspaces/:id/credentials/:credential',
      { body: true },
      ({ service, principal, params, body }) =>
        service.updateCredentials(
          principal,
          params.id,
          params.credential,
          body,
        ),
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
        service.setWorkspaceOAuthApp(
          principal,
          params.id,
          params.provider,
          body,
        ),
    ],
    [
      'DELETE',
      'workspaces/:id/oauth-apps/:provider',
      ({ service, principal, params }) =>
        service.deleteWorkspaceOAuthApp(principal, params.id, params.provider),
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
      { body: true, created: true },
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
        service.updateConnection(
          principal,
          params.id,
          params.connectionId,
          body,
        ),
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
    [
      'DELETE',
      'workspaces/:id/invites/:inviteId',
      ({ service, principal, params }) =>
        service.revokeInvite(principal, params.id, params.inviteId),
    ],
    ...webhookRoutes(),
    ...triggerRoutes(),
  ];
}

// A workspace's trigger instances (#13), the same under /v1/admin and /v1/dashboard: list them all, and enable or disable one.
export function triggerRoutes() {
  return [
    [
      'GET',
      'workspaces/:id/triggers',
      ({ service, principal, params }) =>
        service.listTriggers(principal, params.id),
    ],
    [
      'PATCH',
      'workspaces/:id/triggers/:triggerId',
      { body: true },
      ({ service, principal, params, body }) =>
        service.setTriggerStatus(principal, params.id, params.triggerId, body),
    ],
  ];
}

// The workspace webhook routes (#37), the same under /v1/admin and /v1/dashboard. DELETE answers 204.
export function webhookRoutes() {
  return [
    [
      'GET',
      'workspaces/:id/webhook',
      ({ service, principal, params }) =>
        service.getWebhook(principal, params.id),
    ],
    [
      'PUT',
      'workspaces/:id/webhook',
      { body: true },
      ({ service, principal, params, body }) =>
        service.setWebhook(principal, params.id, body),
    ],
    [
      'DELETE',
      'workspaces/:id/webhook',
      async ({ service, principal, params }) => {
        await service.deleteWebhook(principal, params.id);
        return new Response(null, {
          status: 204,
          headers: { 'cache-control': 'no-store' },
        });
      },
    ],
    [
      'POST',
      'workspaces/:id/webhook/rotate-secret',
      ({ service, principal, params }) =>
        service.rotateWebhookSecret(principal, params.id),
    ],
    [
      'POST',
      'workspaces/:id/webhook/test',
      ({ service, principal, params }) =>
        service.testWebhook(principal, params.id),
    ],
    [
      'GET',
      'workspaces/:id/webhook/deliveries',
      ({ service, principal, params, query }) =>
        service.listWebhookDeliveries(principal, params.id, {
          limit: query.limit,
        }),
    ],
  ];
}

// Matches decoded path segments against a pattern; returns the captured params or null.
export function match(route, segments) {
  if (route.segments.length !== segments.length) return null;
  const params = {};
  for (const [index, part] of route.segments.entries()) {
    if (part.startsWith(':')) params[part.slice(1)] = segments[index];
    else if (part !== segments[index]) return null;
  }
  return params;
}

// Returns the decoded segments, or null for a broken escape or an encoded slash (ids never contain "/").
export function segmentsOf(rest) {
  try {
    const segments = rest.split('/').map(decodeURIComponent);
    return segments.some((segment) => segment.includes('/')) ? null : segments;
  } catch {
    return null;
  }
}

// Returns a Response, or null when the path is not under /v1/admin so the caller can fall through to other handlers.
export async function handleAdmin(
  request,
  env,
  {
    service,
    store,
    mailer,
    waitUntil,
    resolvePrincipal = resolveAdminPrincipal,
    log = console.error,
  } = {},
) {
  const url = new URL(request.url);
  if (url.pathname !== '/v1/admin' && !url.pathname.startsWith('/v1/admin/'))
    return null;
  // With no admin key or no storage the admin surface does not exist, and says so the same way an unknown path does.
  if (!env.GORI_ADMIN_KEY || !service) return fail('not_found', 404);
  const principal = await resolvePrincipal(request, env);
  if (!principal) return fail('unauthorized', 401);

  const found = findRoute(
    [...ROUTES, ...part('routes', 'admin').map(toRoute)],
    url.pathname.slice('/v1/admin/'.length),
    request.method,
  );
  if (found instanceof Response) return found;
  if (
    found.route.body &&
    !(request.headers.get('content-type') ?? '')
      .toLowerCase()
      .startsWith('application/json')
  )
    return fail('unsupported_media_type', 415);
  return runRoute(request, found, {
    context: { env, store, mailer, log, waitUntil, service, principal },
    created: 201,
    name: 'admin',
    log,
  });
}

// The route for a path under a base and a method, as { route, params }, or the 404 / 405 Response.
export function findRoute(routes, rest, method) {
  const segments = segmentsOf(rest);
  const candidates = segments
    ? routes
        .map((route) => ({ route, params: match(route, segments) }))
        .filter(({ params }) => params)
    : [];
  if (!candidates.length) return fail('not_found', 404);
  return (
    candidates.find(({ route }) => route.method === method) ??
    respond({ error: 'method_not_allowed' }, 405, {
      allow: candidates.map(({ route }) => route.method).join(', '),
    })
  );
}

// Runs a found route: reads its JSON body, calls the handler with `context` plus { params, query, body }, and maps the result and
// errors. `created` is the status of a route marked `created`; `status` maps error codes; `name` prefixes the failure log line.
export async function runRoute(
  request,
  { route, params },
  { context, created = 200, status = STATUS, name, log },
) {
  let body;
  if (route.body) {
    // Same 4096-byte cap the Node adapter enforces; the Worker has no other limit in front of this handler.
    const read = await readJsonBody(request, 4096);
    if (read.error) return fail(read.error, read.status);
    body = read.input;
  }
  try {
    const result = await route.handler({
      ...context,
      params,
      query: Object.fromEntries(new URL(request.url).searchParams),
      body,
    });
    return result instanceof Response
      ? result
      : respond(result, route.created ? created : 200);
  } catch (error) {
    if (error instanceof AdminError)
      return fail(
        error.code,
        error.status ?? status[error.code] ?? 400,
        error.message,
      );
    // Log the route pattern and error name only: never the message, path ids or body, which may hold secrets, codes or tokens.
    log(
      `${name}_request_failed method=${route.method} route=${route.segments.join('/')} error=${error?.name ?? 'Error'}`,
    );
    // A key that was saved but could not be audited has no reachable token: record which one, so it can be revoked.
    if (error?.result?.id)
      log(
        `api_key_created_unaudited workspace=${params.id} key=${error.result.id}`,
      );
    return fail('internal_error', 500);
  }
}
