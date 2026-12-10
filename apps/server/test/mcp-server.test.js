import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';

const dir = mkdtempSync(join(tmpdir(), 'gori-mcp-server-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

// Runs the real Node entry point: the body limit lives in the server, ahead of the shared handler.
test('the Node server accepts tool-call bodies up to 262144 bytes and keeps 4096 for other routes', async () => {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [new URL('../src/index.js', import.meta.url).pathname],
    {
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        GORI_API_KEY: 'k'.repeat(40),
        GORI_STORAGE: 'sqlite',
        GORI_SQLITE_PATH: join(dir, 'mcp.sqlite'),
        GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
      },
    },
  );
  try {
    const base = `http://127.0.0.1:${port}`;
    // Up to 20 s: under the full parallel test run, opening SQLite and applying every migration can take over 5 s.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const headers = {
      authorization: `Bearer ${'k'.repeat(40)}`,
      'content-type': 'application/json',
    };
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const padded = (size) => ping + ' '.repeat(size - ping.length);
    const mcp = (body) =>
      fetch(`${base}/mcp`, { method: 'POST', headers, body });
    assert.equal((await mcp(padded(10000))).status, 200);
    assert.equal((await mcp(padded(262144))).status, 200);
    const tooBig = await mcp(padded(262145));
    assert.equal(tooBig.status, 413);
    assert.equal((await tooBig.json()).error.code, -32600);
    const execute = (body) =>
      fetch(`${base}/v1/tools/kakao_search.search_places/execute`, {
        method: 'POST',
        headers,
        body,
      });
    const input = JSON.stringify({ input: { query: 'x' } });
    assert.notEqual((await execute(input + ' '.repeat(20000))).status, 413);
    assert.equal((await execute(input + ' '.repeat(262145))).status, 413);
    const admin = await fetch(`${base}/v1/admin/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'x' }) + ' '.repeat(5000),
    });
    assert.equal(admin.status, 413);
  } finally {
    child.kill();
  }
});
