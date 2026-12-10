import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import builtIn from '@gorihq/integrations';
import { useIntegrations } from '@gorihq/core/catalog';
import { generateKey } from '@gorihq/storage/crypto';
import { startServer } from '../src/start.js';

test('startServer takes a startup config in place of gori.config.js', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gori-start-'));
  const key = 'operator-key-that-is-long-enough-0000';
  const env = {
    PORT: '0',
    GORI_API_KEY: key,
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: join(dir, 'gori.sqlite'),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  };
  const before = { ...process.env };
  Object.assign(process.env, env);
  let server;
  t.after(() => {
    server?.close();
    for (const name of Object.keys(env))
      if (name in before) process.env[name] = before[name];
      else delete process.env[name];
    useIntegrations(builtIn);
    rmSync(dir, { recursive: true, force: true });
  });
  const dart = builtIn.find((integration) => integration.id === 'dart');
  await assert.rejects(
    () => startServer({ config: { integrations: [dart], extra: 1 } }),
    /unknown key extra/,
  );
  server = await startServer({ config: { integrations: [dart] } });
  if (!server.listening) await once(server, 'listening');
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/v1/tools`,
    { headers: { authorization: `Bearer ${key}` } },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(
    [...new Set((await response.json()).tools.map((tool) => tool.provider))],
    ['dart'],
  );
});
