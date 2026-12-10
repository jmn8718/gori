// The request handler both deployments run: the dashboard (when given), the member dashboard API, the admin API, then the tool API.
// Each adapter injects what differs: how the dashboard is served, and the audited admin actions from its store.
import { handleRequest } from './app.js';
import { createAdminService } from './admin/service.js';
import { handleAdmin } from './admin/http.js';
import { handleDashboard } from './dashboard-api/http.js';
import { createMailer } from './email/index.js';
import { ADMIN_PATH, DASHBOARD_PATH, DASHBOARD_HEADERS } from './dashboard.js';
import { platformName } from './config.js';
import { integrationInfo, useIntegrations } from './catalog.js';
import { part, usePlugins } from './plugins.js';

const isUnder = (path, base = ADMIN_PATH) =>
  path === base || path.startsWith(`${base}/`);

// `integrations` is the startup config (gori.config.js) or a bare list of integrations (see catalog.js); it is checked and built here
// and throws on a bad one. Without it the config installed earlier (useIntegrations) stays. `plugins` (plugins.js) replaces the installed plugin list; core passes none.
export function createHandler(
  env,
  {
    store,
    fetcher,
    dashboard,
    memberDashboard,
    createAudit,
    log = console.error,
    catalog,
    integrations,
    plugins = [],
  } = {},
) {
  if (integrations) useIntegrations(integrations);
  usePlugins(plugins);
  // Without storage there is nothing to administer, so the admin surface is absent (handleAdmin answers 404).
  const service = store
    ? createAdminService({
        store,
        createAudit,
        env,
        ...(fetcher ? { fetcher } : {}),
        ...(catalog ? { catalog } : {}),
      })
    : null;
  const toolOptions = {
    store: store ?? undefined,
    ...(catalog ? { catalog } : {}),
    ...(fetcher ? { fetcher } : {}),
    recordExecution: store
      ? (event) => store.recordExecution(event)
      : undefined,
  };
  const mailer = createMailer(env, { ...(fetcher ? { fetcher } : {}), log });
  // `context` is the platform's execution context when it has one (the Worker's ctx): background work, such as a
  // sign-in email, is handed to its waitUntil. Without one (Node) it just runs on after the response. `context.clientAddress` is the
  // caller's address as the adapter knows it (never from a client-set header, unless the operator trusts its proxy: GORI_TRUST_PROXY): the sign-in limit counts by it.
  return async (request, context) => {
    // The dashboard's public settings, read before sign-in; nothing secret is in them.
    const path = new URL(request.url).pathname;
    // The site root is the member sign-in page (the member app's signin/ entry); the app sends a signed-in member on to /dashboard/.
    if (
      path === '/' &&
      memberDashboard &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      const served = await memberDashboard(
        new Request(new URL(`${DASHBOARD_PATH}/signin/`, request.url), {
          method: request.method,
          headers: request.headers,
        }),
      );
      if (served) return served;
    }
    for (const [base, serve] of [
      [ADMIN_PATH, dashboard],
      [DASHBOARD_PATH, memberDashboard],
    ]) {
      if (!isUnder(path, base)) continue;
      if (!serve) return Response.json({ error: 'not_found' }, { status: 404 });
      if (path === `${base}/config.json` && request.method === 'GET') {
        // A plugin's dashboard modules (plugins.js) are listed only when there are some. `integrations` and `oauth_providers` are
        // what the dashboards show of each installed integration (catalog.js integrationInfo): names, kinds, fields, no secrets.
        const modules = part(
          'dashboard',
          base === ADMIN_PATH ? 'admin' : 'member',
        );
        return Response.json(
          {
            name: platformName(env),
            ...integrationInfo,
            ...(modules.length ? { modules } : {}),
          },
          { headers: { ...DASHBOARD_HEADERS, 'cache-control': 'no-cache' } },
        );
      }
      const served = await serve(request);
      if (served) return served;
    }
    const waitUntil = context?.waitUntil
      ? (promise) => context.waitUntil(promise)
      : undefined;
    return (
      (await handleDashboard(request, env, {
        store,
        service,
        mailer,
        createAudit,
        log,
        waitUntil,
        clientAddress: context?.clientAddress,
      })) ||
      (await handleAdmin(request, env, {
        service,
        store,
        mailer,
        waitUntil,
        log,
      })) ||
      handleRequest(request, env, { ...toolOptions, mailer, waitUntil })
    );
  };
}
