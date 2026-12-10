import { createServer } from 'node:http';
import { openStore } from '@gorihq/storage/node';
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
import { runBackgroundTasks } from '@gorihq/core/background';
import { useIntegrations } from '@gorihq/core/catalog';
import { storeOptions } from '@gorihq/core/plugins';
import { createHandler } from './handler.js';
import { startBackgroundJob } from './background.js';
import { clientAddress } from './client-address.js';

// Runs the Node server: config checks, storage, the handler, the background job and the HTTP listener. Core's index.js passes
// nothing; a deployment built on core (the cloud's) passes its `plugins` and the `dashboards` static handlers that serve their screens,
// and may pass its own startup `config` (the shape of gori.config.js) in place of the repository's file.
export async function startServer({ plugins = [], dashboards, config } = {}) {
  // Before the checks: GORI_RATE_LIMITS is checked against the config's integrations.
  if (config) useIntegrations(config);
  // Fail fast, naming the variable (never its value), before any port is opened.
  checkApiKeyConfig(process.env);
  checkAdminConfig(process.env);
  checkQuotaConfig(process.env);
  checkRateLimitConfig(process.env);
  checkPublicUrl(process.env);
  checkApprovalConfig(process.env);
  checkPlatformName(process.env);
  checkEmailConfig(process.env);
  // Retention runs in the background job (below) once a day, as on the Worker; unset deletes nothing.
  checkRetentionConfig(process.env);

  let storage;
  try {
    storage = await openStore(process.env, storeOptions(plugins));
  } catch (cause) {
    throw new Error(
      `Storage initialization failed (GORI_STORAGE=${process.env.GORI_STORAGE})`,
      { cause },
    );
  }
  // Provider keys and integration access live in storage, so there is no stateless mode.
  if (!storage)
    throw new Error('GORI_STORAGE is required (sqlite or postgres)');
  const ignored = legacyCredentialVariables(process.env);
  if (ignored.length)
    console.error(
      `env_credentials_ignored ${ignored.join(' ')}: provider keys are entered on the admin dashboard's Integrations page`,
    );

  const handle = createHandler(process.env, {
    store: storage,
    plugins,
    dashboards,
    config,
  });
  // The background job, every minute as on the Worker: webhook deliveries, approval expiry, and the daily cleanups and retention.
  const stopBackground = startBackgroundJob(() =>
    runBackgroundTasks({
      store: storage,
      env: process.env,
      info: console.log,
      plugins,
      // Under the 60 s interval, so a long backlog drains in one run without the next tick being skipped.
      webhookBudgetMs: 45000,
    }),
  );

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/ready') {
        try {
          await storage.ping();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ready' }));
        } catch {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'storage_unavailable' }));
        }
        return;
      }
      const chunks = [];
      let size = 0;
      // Same limits as the shared handler, enforced here first so nothing larger is buffered: 262144 bytes for /mcp and tool execution
      // (must match MAX_BODY_BYTES in core mcp.js and the readJsonBody limit in core app.js), 4096 for everything else.
      const mcp = url.pathname === '/mcp';
      const toolCall =
        mcp ||
        (req.method === 'POST' &&
          /^\/v1\/tools\/[^/]+\/execute$/.test(url.pathname));
      const limit = toolCall ? 262144 : 4096;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) {
          if (mcp) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Request body too large' },
              }),
            );
          } else {
            res.writeHead(413);
            res.end();
          }
          return;
        }
        chunks.push(chunk);
      }
      const request = new Request(url, {
        method: req.method,
        headers: req.headers,
        ...(!['GET', 'HEAD'].includes(req.method)
          ? { body: Buffer.concat(chunks) }
          : {}),
      });
      const response = await handle(request, {
        clientAddress: clientAddress(req, process.env),
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      // The error name only, as on the Worker: messages can carry provider or database detail.
      console.error(`server_request_failed error=${error?.name ?? 'Error'}`);
      // The response had started (the body read failed): a second writeHead would throw, so drop the connection.
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal_error' }));
    }
  });
  server.listen(Number(process.env.PORT || 3000), '0.0.0.0');
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopBackground();
      const deadline = setTimeout(() => process.exit(1), 10000);
      deadline.unref();
      server.close(async () => {
        try {
          await storage.close();
          process.exit(0);
        } catch {
          process.exit(1);
        }
      });
    });
  }
  return server;
}
