// Cloudflare Worker entry. Setup (config checks, key ring) runs once per isolate and env, and fails closed:
// a misconfigured Worker answers 503 to everything rather than running half-configured.
import {
  checkAdminConfig,
  checkApiKeyConfig,
  checkApprovalConfig,
  checkEmailConfig,
  checkPlatformName,
  checkPublicUrl,
  checkQuotaConfig,
  checkRateLimitConfig,
  checkRetentionConfig,
  legacyCredentialVariables,
} from '@gorihq/core/config';
import { parseKeyRing } from '@gorihq/storage/crypto';
import { createD1Store } from '@gorihq/storage/d1';
import { createHandler } from '@gorihq/core/handler';
import { DASHBOARD_PATH } from '@gorihq/core/dashboard';
import { createAdmin } from '@gorihq/storage/admin';
import { runBackgroundTasks } from '@gorihq/core/background';
import { useIntegrations } from '@gorihq/core/catalog';
import { storeOptions } from '@gorihq/core/plugins';
import repositoryConfig from '../../../gori.config.js';
import { createAssetsDashboard } from './dashboard.js';

const setups = new WeakMap();

async function setup(env) {
  checkApiKeyConfig(env);
  checkAdminConfig(env);
  checkQuotaConfig(env);
  checkRateLimitConfig(env);
  checkPublicUrl(env);
  checkApprovalConfig(env);
  checkPlatformName(env);
  checkEmailConfig(env);
  checkRetentionConfig(env);
  // Provider keys and integration access live in storage, so there is no stateless mode.
  if (!env.DB) throw new Error('The DB binding is required');
  if (!env.GORI_ENCRYPTION_KEYS)
    throw new Error('The DB binding requires GORI_ENCRYPTION_KEYS');
  const ignored = legacyCredentialVariables(env);
  if (ignored.length)
    console.error(
      `env_credentials_ignored ${ignored.join(' ')}: provider keys are entered on the admin dashboard's Integrations page`,
    );
  return { keyRing: await parseKeyRing(env.GORI_ENCRYPTION_KEYS) };
}

// The store is built per request: createD1Store opens a primary-first D1 session, and a session must not outlive its
// request, or a later read could come from a lagging replica (a revoked key would still authenticate there).
function appFor(env, { keyRing }, plugins, config) {
  const store = createD1Store(env.DB, {
    keyRing,
    extend: storeOptions(plugins).extend,
  });
  // As on Node, the dashboard exists only with storage and an admin key.
  const dashboard =
    store && env.GORI_ADMIN_KEY && env.ASSETS
      ? createAssetsDashboard(env.ASSETS)
      : undefined;
  const memberDashboard =
    store && env.GORI_PUBLIC_URL && env.ASSETS
      ? createAssetsDashboard(env.ASSETS, {
          prefix: DASHBOARD_PATH,
          entry: 'member/',
        })
      : undefined;
  return {
    store,
    handle: createHandler(env, {
      store,
      integrations: config,
      dashboard,
      memberDashboard,
      plugins,
      createAudit: (actor) => createAdmin(store, { actor }),
    }),
  };
}

function ready(env) {
  let pending = setups.get(env);
  if (!pending) {
    pending = setup(env);
    setups.set(env, pending);
    // A failed setup is not cached, so the next request tries again.
    pending.catch(() => {
      if (setups.get(env) === pending) setups.delete(env);
    });
  }
  return pending;
}

// The Worker for a list of plugins (core plugins.js); core's is the default export, with none. A plugin's screens are served from
// the same Static Assets (its deployment puts them in the assets directory, for example at cloud/ for /admin/cloud/).
// `config` is the startup config (the shape of gori.config.js); the repository's file when omitted.
export function createWorker({ plugins = [], config = repositoryConfig } = {}) {
  // Installed when the Worker is made, before setup checks GORI_RATE_LIMITS against the integrations' providers.
  useIntegrations(config);
  return {
    async fetch(request, env, ctx) {
      let app;
      try {
        app = appFor(env, await ready(env), plugins, config);
      } catch (error) {
        // Setup errors name the variable, never its value.
        console.error(`worker_setup_failed: ${error.message}`);
        return Response.json(
          { error: 'service_not_configured' },
          { status: 503 },
        );
      }
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/ready') {
        try {
          await app.store?.ping();
          return Response.json({ status: 'ready' });
        } catch {
          return Response.json(
            { error: 'storage_unavailable' },
            { status: 503 },
          );
        }
      }
      try {
        return await app.handle(request, {
          waitUntil: (promise) => ctx.waitUntil(promise),
          // Set by Cloudflare itself; a client cannot override it.
          clientAddress: request.headers.get('cf-connecting-ip') || 'unknown',
        });
      } catch (error) {
        // The error name only: messages can carry provider or database detail.
        console.error(`worker_request_failed error=${error?.name ?? 'Error'}`);
        // Same answer as the Node server for an unexpected failure (for example D1 down while authenticating a workspace key).
        return Response.json({ error: 'internal_error' }, { status: 500 });
      }
    },
    // The every-minute cron in wrangler.jsonc runs the background job: webhook deliveries, approval expiry, and once a day the cleanups.
    // Retention deletes nothing unless GORI_RETENTION_DAYS is set, so only an operator who opts in loses old records.
    async scheduled(controller, env) {
      if (!env.DB) return;
      let store;
      try {
        ({ store } = appFor(env, await ready(env), plugins, config));
      } catch (error) {
        // Setup errors name the variable, never its value.
        console.error(`background_failed: ${error.message}`);
        return;
      }
      // Each task logs its own failure by error name; nothing here throws.
      await runBackgroundTasks({
        store,
        env,
        now: controller.scheduledTime,
        info: console.log,
        plugins,
      });
    },
  };
}

export default createWorker();
