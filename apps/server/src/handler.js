// Builds the request handler the Node server runs: the shared core handler with the dashboard served from disk.
// Kept separate from index.js (which owns the process, the port and shutdown) so tests run exactly this wiring.
import { DASHBOARD_PATH } from '@gorihq/core/dashboard';
import { createHandler as createCoreHandler } from '@gorihq/core/handler';
import { useIntegrations } from '@gorihq/core/catalog';
import repositoryConfig from '../../../gori.config.js';
import { createAdmin } from '@gorihq/storage/admin';
import { createStaticHandler } from './static.js';

// Installed on import: index.js checks GORI_RATE_LIMITS against the integrations' providers before it builds the handler.
useIntegrations(repositoryConfig);

const DEFAULT_PUBLIC_DIR = new URL('../../dashboard/public/', import.meta.url);

// `plugins` (core plugins.js) and `dashboards` ({ admin?, member? }: static handlers tried before the dashboard's own files, which
// serve a plugin's screens) are for a deployment built on core; core passes neither. `config` is the startup config, the
// repository's gori.config.js when omitted.
export function createHandler(
  env,
  {
    store,
    fetcher,
    publicDir = DEFAULT_PUBLIC_DIR,
    catalog,
    plugins,
    dashboards = {},
    config = repositoryConfig,
  } = {},
) {
  const first = (extra, own) =>
    extra ? async (request) => (await extra(request)) ?? own(request) : own;
  // The dashboard is served exactly when the admin API is on: it has nothing to show without it.
  const dashboard =
    store && env.GORI_ADMIN_KEY
      ? first(dashboards.admin, createStaticHandler({ root: publicDir }))
      : undefined;
  // The member dashboard needs storage and a public URL (invite and sign-in links), never the admin key.
  const memberDashboard =
    store && env.GORI_PUBLIC_URL
      ? first(
          dashboards.member,
          createStaticHandler({
            root: publicDir,
            prefix: DASHBOARD_PATH,
            entry: 'member/',
          }),
        )
      : undefined;
  return createCoreHandler(env, {
    store,
    fetcher,
    catalog,
    integrations: config,
    dashboard,
    memberDashboard,
    plugins,
    createAudit: (actor) => createAdmin(store, { actor }),
  });
}
