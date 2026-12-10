import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { createAdmin } from '../src/admin.js';
import { generateKey, parseKeyRing } from '../src/crypto.js';
import { d1Binding } from './d1-double.js';

function d1Fixture({ keyRing } = {}) {
  const binding = d1Binding();
  return {
    store: createD1Store(binding, { keyRing }),
    reopen: async (ring) => createD1Store(binding, { keyRing: ring }),
    cleanup: () => binding.db.close(),
  };
}
function sqliteFixture({ keyRing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-mcp-'));
  const path = join(dir, 'gori.sqlite');
  let store = openSqliteStore(path, { keyRing });
  return {
    get store() {
      return store;
    },
    reopen: async (ring) => {
      await store.close();
      store = openSqliteStore(path, { keyRing: ring });
      return store;
    },
    cleanup: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const SECRET = 'sk-custom-do-not-leak';
const TOOLS = [
  {
    name: 'echo',
    title: 'Echo',
    description: 'd',
    inputSchema: { type: 'object' },
  },
];
const input = (over) => ({
  slugBase: 'acme',
  name: 'Acme MCP',
  url: 'https://mcp.example.com/mcp?token=t',
  auth: 'api_key',
  headerName: 'Authorization',
  headerPrefix: 'Bearer',
  apiKey: SECRET,
  tools: TOOLS,
  ...over,
});

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: a custom MCP server round trips, lists without its key, and is scoped to its workspace`, async () => {
    const keyRing = await parseKeyRing(`k1:${generateKey()}`);
    const { store, cleanup } = open({ keyRing });
    try {
      const w = await store.createWorkspace('Acme');
      const other = await store.createWorkspace('Other');
      const { id, slug } = await store.createCustomMcpServer(w.id, input());
      assert.equal(slug, 'acme');
      assert.deepEqual(await store.getCustomMcpServer(w.id, id), {
        id,
        slug: 'acme',
        name: 'Acme MCP',
        url: 'https://mcp.example.com/mcp?token=t',
        auth: 'api_key',
        headerName: 'Authorization',
        headerPrefix: 'Bearer',
        apiKey: SECRET,
        tools: TOOLS,
        oauth: null,
      });
      const listed = await store.listCustomMcpServers(w.id);
      assert.deepEqual(
        listed.map(
          ({ id: listedId, slug: s, name: n, auth, has_key, tools }) => ({
            id: listedId,
            s,
            n,
            auth,
            has_key,
            tools,
          }),
        ),
        [
          {
            id,
            s: 'acme',
            n: 'Acme MCP',
            auth: 'api_key',
            has_key: true,
            tools: TOOLS,
          },
        ],
      );
      assert.ok(!JSON.stringify(listed).includes(SECRET));
      assert.equal(await store.getCustomMcpServer(other.id, id), null);
      assert.deepEqual(await store.listCustomMcpServers(other.id), []);
      assert.equal(
        await store.updateCustomMcpServer(other.id, id, input()),
        null,
      );
      assert.equal(await store.deleteCustomMcpServer(other.id, id), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: names are unique per workspace, slugs get a number and never change`, async () => {
    const { store, cleanup } = open({
      keyRing: await parseKeyRing(`k1:${generateKey()}`),
    });
    try {
      const w = await store.createWorkspace('Acme');
      const other = await store.createWorkspace('Other');
      const first = await store.createCustomMcpServer(
        w.id,
        input({
          auth: 'none',
          headerName: null,
          headerPrefix: null,
          apiKey: undefined,
        }),
      );
      await assert.rejects(
        () => store.createCustomMcpServer(w.id, input({ name: ' Acme MCP ' })),
        { message: 'Name already used' },
      );
      const second = await store.createCustomMcpServer(
        w.id,
        input({ name: 'Acme two' }),
      );
      assert.equal(second.slug, 'acme2');
      assert.equal(
        (await store.createCustomMcpServer(other.id, input())).slug,
        'acme',
        'another workspace may reuse a name and slug',
      );
      await assert.rejects(
        () =>
          store.updateCustomMcpServer(
            w.id,
            second.id,
            input({ name: 'Acme MCP' }),
          ),
        { message: 'Name already used' },
      );
      assert.deepEqual(
        await store.updateCustomMcpServer(
          w.id,
          first.id,
          input({
            name: 'Renamed',
            auth: 'none',
            apiKey: undefined,
            tools: [],
          }),
        ),
        {
          previous: {
            name: 'Acme MCP',
            url: 'https://mcp.example.com/mcp?token=t',
            auth: 'none',
          },
        },
      );
      const renamed = await store.getCustomMcpServer(w.id, first.id);
      assert.deepEqual(
        [renamed.name, renamed.slug, renamed.tools, renamed.apiKey],
        ['Renamed', 'acme', [], undefined],
      );
      assert.deepEqual(
        (await store.listCustomMcpServers(w.id)).map((server) => server.name),
        ['Acme two', 'Renamed'],
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: an update keeps, replaces or removes the key`, async () => {
    const { store, cleanup } = open({
      keyRing: await parseKeyRing(`k1:${generateKey()}`),
    });
    try {
      const w = await store.createWorkspace('Acme');
      const { id } = await store.createCustomMcpServer(w.id, input());
      await store.updateCustomMcpServer(
        w.id,
        id,
        input({ apiKey: undefined, url: 'https://other.example.com/mcp' }),
      );
      assert.equal((await store.getCustomMcpServer(w.id, id)).apiKey, SECRET);
      await store.updateCustomMcpServer(w.id, id, input({ apiKey: 'new-key' }));
      assert.equal(
        (await store.getCustomMcpServer(w.id, id)).apiKey,
        'new-key',
      );
      await store.updateCustomMcpServer(
        w.id,
        id,
        input({ auth: 'none', apiKey: null }),
      );
      assert.equal(
        (await store.getCustomMcpServer(w.id, id)).apiKey,
        undefined,
      );
      assert.equal((await store.listCustomMcpServers(w.id))[0].has_key, false);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: the key is rotated to the primary key, and a server deletes once`, async () => {
    const old = generateKey();
    const fixture = open({ keyRing: await parseKeyRing(`k0:${old}`) });
    try {
      const w = await fixture.store.createWorkspace('Acme');
      const { id } = await fixture.store.createCustomMcpServer(w.id, input());
      await fixture.store.createCustomMcpServer(
        w.id,
        input({ name: 'Open', auth: 'none', apiKey: undefined }),
      );
      const next = await fixture.reopen(
        await parseKeyRing(`k1:${generateKey()},k0:${old}`),
      );
      assert.deepEqual(await next.rotateCredentials(), {
        rotated: 1,
        failed: [],
      });
      assert.equal((await next.getCustomMcpServer(w.id, id)).apiKey, SECRET);
      assert.equal(
        await next
          .deleteCustomMcpServer(w.id, id)
          .then((result) => result.name),
        'Acme MCP',
      );
      assert.equal(await next.deleteCustomMcpServer(w.id, id), null);
    } finally {
      await fixture.cleanup();
    }
  });

  test(`${name}: a DCR OAuth server keeps its settings and client secret; deleting it deletes its connections and sign-ins`, async () => {
    const { store, cleanup } = open({
      keyRing: await parseKeyRing(`k1:${generateKey()}`),
    });
    try {
      const w = await store.createWorkspace('Acme');
      const oauth = {
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
        clientId: 'dcr-client',
        scopes: ['mcp'],
        tokenAuthMethod: 'client_secret_post',
      };
      const { id } = await store.createCustomMcpServer(
        w.id,
        input({
          auth: 'dcr_oauth',
          headerName: null,
          headerPrefix: null,
          apiKey: 'client-secret',
          tools: [],
          oauth,
        }),
      );
      const stored = await store.getCustomMcpServer(w.id, id);
      assert.deepEqual([stored.oauth, stored.apiKey], [oauth, 'client-secret']);
      const [listed] = await store.listCustomMcpServers(w.id);
      assert.deepEqual(
        [listed.has_key, listed.oauth_client_id],
        [false, 'dcr-client'],
        'a client secret is not reported as an API key',
      );
      assert.equal(await store.setCustomMcpServerTools(w.id, id, TOOLS), true);
      assert.deepEqual((await store.getCustomMcpServer(w.id, id)).tools, TOOLS);
      assert.equal(
        await store.setCustomMcpServerTools(w.id, 'gone', TOOLS),
        false,
      );

      const provider = `mcp:${id}`;
      const pending = await store.createPendingConnection({
        workspaceId: w.id,
        userId: 'u1',
        provider,
        integration: 'mcp',
        requestedLabel: 'work',
        expiresAt: '2999-01-01T00:00:00.000Z',
        oauthApp: 'mcp',
        oauthClientId: 'dcr-client',
      });
      const label = await store.chooseLabel({
        workspaceId: w.id,
        userId: 'u1',
        provider,
        integration: 'mcp',
        base: 'work',
      });
      const active = await store.activateConnection({
        workspaceId: w.id,
        connectionId: pending.id,
        accountRef: null,
        scopes: ['mcp'],
        tokens: { accessToken: 'a', expiresAt: null },
        label,
      });
      assert.deepEqual(active, {
        id: pending.id,
        label: 'work',
        reconnected: false,
      });
      const summary = await store.getConnectionSummary(w.id, pending.id);
      assert.deepEqual(
        [
          summary.account_ref,
          summary.oauth_app,
          summary.oauth_client_id,
          summary.status,
        ],
        [null, 'mcp', 'dcr-client', 'active'],
      );
      await store.createOAuthState({
        stateHash: 'h1',
        workspaceId: w.id,
        provider,
        label: 'x',
        verifier: 'v',
        expiresAt: '2999-01-01T00:00:00.000Z',
        oauthApp: 'mcp',
        oauthClientId: 'dcr-client',
      });
      const google = await store.createPendingConnection({
        workspaceId: w.id,
        userId: 'u1',
        provider: 'google',
        integration: 'gmail',
        expiresAt: '2999-01-01T00:00:00.000Z',
      });

      assert.deepEqual(await store.deleteCustomMcpServer(w.id, id), {
        name: 'Acme MCP',
        connections: 1,
      });
      assert.deepEqual(
        (await store.listConnections(w.id)).map((row) => row.id),
        [google.id],
        "only the server's own connections go",
      );
      assert.equal(
        await store.consumeOAuthState('h1', new Date().toISOString()),
        null,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: the audited wrapper records the host, never the URL's query or the key`, async () => {
    const { store, cleanup } = open({
      keyRing: await parseKeyRing(`k1:${generateKey()}`),
    });
    try {
      const w = await store.createWorkspace('Acme');
      const admin = createAdmin(store, { actor: 'admin' });
      const { id } = await admin.createCustomMcpServer(w.id, input());
      await admin.updateCustomMcpServer(
        w.id,
        id,
        input({ name: 'Acme 2', apiKey: undefined }),
      );
      await admin.deleteCustomMcpServer(w.id, id);
      const events = (
        await store.listAuditEvents({ workspaceId: w.id })
      ).filter((event) => event.action.startsWith('workspace.mcp_server.'));
      assert.deepEqual(events.map((event) => event.action).sort(), [
        'workspace.mcp_server.create',
        'workspace.mcp_server.delete',
        'workspace.mcp_server.set',
      ]);
      const created = events.find(
        (event) => event.action === 'workspace.mcp_server.create',
      );
      assert.deepEqual(created.details, {
        name: 'Acme MCP',
        host: 'mcp.example.com',
        auth: 'api_key',
        tools: 1,
      });
      assert.deepEqual(
        events.find((event) => event.action === 'workspace.mcp_server.set')
          .details.key_changed,
        false,
      );
      assert.ok(
        !JSON.stringify(events).includes(SECRET) &&
          !JSON.stringify(events).includes('token=t'),
      );
    } finally {
      await cleanup();
    }
  });
}
