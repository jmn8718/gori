import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { generateKey } from '@gorihq/storage/crypto';
import { tools } from '@gorihq/core/catalog';
import { d1Binding } from '../../../packages/storage/test/d1-double.js';

const enabledDb = () => d1Binding();

test('Worker adapter resolves the shared core and passes environment bindings', async () => {
  const request = new Request('https://gori.test/v1/tools', {
    headers: { authorization: 'Bearer operator-key-that-is-long-enough-0000' },
  });
  const response = await worker.fetch(request, {
    GORI_API_KEY: 'operator-key-that-is-long-enough-0000',
    DB: enabledDb(),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  });
  assert.equal(response.status, 200);
  assert.equal(
    (await response.json()).tools.length,
    tools.length,
    'gori.config.js is bundled: every built-in tool, all public',
  );
});

test('Worker serves /mcp with the operator key and refuses it without one', async () => {
  const env = {
    GORI_API_KEY: 'operator-key-that-is-long-enough-0000',
    DB: enabledDb(),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
  };
  const init = (key) =>
    worker.fetch(
      new Request('https://gori.test/mcp', {
        method: 'POST',
        headers: key ? { authorization: `Bearer ${key}` } : {},
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25' },
        }),
        duplex: 'half',
      }),
      env,
    );
  const response = await init('operator-key-that-is-long-enough-0000');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.serverInfo.name, 'gori');
  assert.equal((await init()).status, 401);
});
