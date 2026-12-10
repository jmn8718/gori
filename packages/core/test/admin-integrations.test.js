import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminService } from '../src/admin/service.js';
import { handleAdmin } from '../src/admin/http.js';
import { integrations } from '../src/integrations.js';
import { onlyPublic } from './integration-helpers.js';

const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const viewer = { ...owner, role: 'viewer' };
const code = (value) => ({ name: 'AdminError', code: value });
const SECRET = 'PLATFORM-SECRET-VALUE';

// An in-memory store with the integration and workspace methods the service uses; audit writes delegate to it.
function setup() {
  const rows = new Map(); // provider -> { secrets }
  const choices = new Map(); // `${workspace}:${provider}` -> key_source
  const own = new Map(); // `${workspace}:${provider}` -> secrets
  const workspaces = [
    { id: 'w1', name: 'Acme' },
    { id: 'w2', name: 'Beta' },
  ];
  const audited = [];
  const store = {
    listIntegrations: async () =>
      [...rows.keys()].sort().map((provider) => ({
        provider,
        platform_configured: Boolean(rows.get(provider).secrets),
      })),
    setPlatformCredentials: async (provider, secrets) => {
      rows.set(provider, { secrets });
      return { provider, key_id: 'k1', updated_at: 'now' };
    },
    deletePlatformCredentials: async (provider) => {
      const r = rows.get(provider);
      if (!r?.secrets) return false;
      r.secrets = null;
      return true;
    },
    setWorkspaceKeySource: async (workspaceId, provider, keySource) => {
      const key = `${workspaceId}:${provider}`;
      const previous = choices.get(key) ?? null;
      if (keySource === null) choices.delete(key);
      else choices.set(key, keySource);
      return { previous, key_source: keySource };
    },
    listWorkspaceIntegrations: async (workspaceId) =>
      [...choices]
        .filter(([key]) => key.startsWith(`${workspaceId}:`))
        .map(([key, key_source]) => ({
          provider: key.split(':')[1],
          key_source,
        })),
    listProviderCredentials: async (workspaceId) =>
      [...own.keys()]
        .filter((key) => key.startsWith(`${workspaceId}:`))
        .map((key) => ({
          provider: key.split(':')[1],
          key_id: 'k1',
          updated_at: 'now',
        })),
    listOAuthProviders: async () => [],
    listWorkspaceOAuthApps: async () => [],
    getWorkspace: async (id) => {
      const w = workspaces.find((x) => x.id === id);
      return w && { ...w, created_at: 'now', monthly_call_limit: null };
    },
    getCallUsage: async () => 0,
    getRateUsage: async () => ({}),
    countConnections: async () => 0,
    listWorkspacePeople: async () => [],
  };
  const createAudit = (actor) =>
    new Proxy(
      {},
      {
        get:
          (_, name) =>
          async (...args) => {
            audited.push([name, actor, ...args]);
            return store[name](...args);
          },
      },
    );
  return {
    store,
    own,
    audited,
    service: createAdminService({ store, createAudit }),
  };
}

test('lists every integration with its access from the startup config, public by default', async (t) => {
  const { service } = setup();
  const list = await service.listIntegrations(owner);
  assert.deepEqual(
    list.map(({ id, kind, access, platform_configured }) => ({
      id,
      kind,
      access,
      platform_configured,
    })),
    Object.entries(integrations).map(([id, { kind }]) => ({
      id,
      kind,
      access: 'public',
      platform_configured: false,
    })),
  );
  assert.deepEqual(
    list.map((i) => i.id),
    [
      'kakao_search',
      'dart',
      'gmail',
      'youtube',
      'instagram',
      'kakao',
      'naver',
      'mcp',
    ],
  );
  onlyPublic(['dart'], t);
  assert.deepEqual(
    (await service.listIntegrations(owner))
      .filter((i) => i.access === 'public')
      .map((i) => i.id),
    ['dart'],
  );
  assert.equal((await service.getIntegration(owner, 'mcp')).access, 'private');
});

test('an unknown integration is not_found', async () => {
  const { service } = setup();
  await assert.rejects(
    () => service.getIntegration(owner, 'line'),
    code('not_found'),
  );
  await assert.rejects(
    () => service.setPlatformKey(owner, 'line', { secrets: { a: 'b' } }),
    code('not_found'),
  );
});

test('platform keys are write-only and only for integrations that offer one', async () => {
  const { service, audited } = setup();
  const saved = await service.setPlatformKey(owner, 'kakao_search', {
    secrets: { restApiKey: SECRET },
  });
  assert.deepEqual(saved, {
    id: 'kakao_search',
    platform_configured: true,
    updated_at: 'now',
  });
  assert.equal(
    (await service.getIntegration(owner, 'kakao_search')).platform_configured,
    true,
  );
  for (const id of ['dart', 'gmail']) {
    await assert.rejects(
      () => service.setPlatformKey(owner, id, { secrets: { apiKey: SECRET } }),
      code('invalid_input'),
      id,
    );
  }
  await assert.rejects(
    () =>
      service.setPlatformKey(owner, 'kakao_search', {
        secrets: { restApiKey: SECRET, extra: SECRET },
      }),
    (error) =>
      error.code === 'invalid_input' &&
      error.message.includes('extra') &&
      !error.message.includes(SECRET),
  );
  const listed = JSON.stringify([
    await service.listIntegrations(owner),
    await service.getIntegration(owner, 'kakao_search'),
    saved,
  ]);
  assert.ok(!listed.includes(SECRET));
  assert.deepEqual(await service.deletePlatformKey(owner, 'kakao_search'), {
    deleted: true,
  });
  await assert.rejects(
    () => service.deletePlatformKey(owner, 'kakao_search'),
    code('not_found'),
  );
  assert.deepEqual(
    audited.map(([name]) => name),
    [
      'setPlatformCredentials',
      'deletePlatformCredentials',
      'deletePlatformCredentials',
    ],
  );
});

test('a workspace key source is stored, cleared and validated', async () => {
  const { service } = setup();
  assert.deepEqual(
    await service.setWorkspaceIntegration(owner, 'w1', 'kakao_search', {
      key_source: 'platform',
    }),
    { provider: 'kakao_search', key_source: 'platform' },
  );
  assert.deepEqual(
    await service.setWorkspaceIntegration(owner, 'w1', 'kakao_search', {
      key_source: null,
    }),
    { provider: 'kakao_search', key_source: null },
  );
  await assert.rejects(
    () =>
      service.setWorkspaceIntegration(owner, 'w1', 'kakao_search', {
        key_source: 'other',
      }),
    code('invalid_input'),
  );
  await assert.rejects(
    () => service.setWorkspaceIntegration(owner, 'w1', 'kakao_search', {}),
    code('invalid_input'),
  );
  await assert.rejects(
    () =>
      service.setWorkspaceIntegration(owner, 'w1', 'dart', {
        key_source: 'platform',
      }),
    code('invalid_input'),
  );
  assert.deepEqual(
    await service.setWorkspaceIntegration(owner, 'w1', 'gmail', {
      key_source: 'own',
    }),
    { provider: 'gmail', key_source: 'own' },
    'Gmail picks the Google OAuth app (#32)',
  );
  await assert.rejects(
    () =>
      service.setWorkspaceIntegration(owner, 'nope', 'kakao_search', {
        key_source: 'own',
      }),
    code('not_found'),
  );
  await assert.rejects(
    () =>
      service.setWorkspaceIntegration(owner, 'w1', 'line', {
        key_source: 'own',
      }),
    code('not_found'),
  );
});

test('workspace detail reports what each integration allows and which key it uses', async (t) => {
  const { service, own } = setup();
  onlyPublic(['kakao_search'], t);
  await service.setPlatformKey(owner, 'kakao_search', {
    secrets: { restApiKey: SECRET },
  });
  own.set('w1:dart', { apiKey: 'x' });
  const { integrations: list } = await service.getWorkspace(owner, 'w1');
  assert.deepEqual(list, [
    {
      id: 'kakao_search',
      kind: 'platform_key',
      allowed: true,
      key_source: null,
      uses: 'platform',
      platform_available: true,
    },
    {
      id: 'dart',
      kind: 'own_key_only',
      allowed: false,
      key_source: null,
      uses: 'own',
      platform_available: false,
    },
    {
      id: 'gmail',
      kind: 'oauth',
      oauth_provider: 'google',
      allowed: false,
      key_source: null,
      uses: 'none',
      platform_available: false,
    },
    {
      id: 'youtube',
      kind: 'oauth',
      oauth_provider: 'google',
      allowed: false,
      key_source: null,
      uses: 'none',
      platform_available: false,
    },
    {
      id: 'instagram',
      kind: 'oauth',
      oauth_provider: 'instagram',
      allowed: false,
      key_source: null,
      uses: 'none',
      platform_available: false,
    },
    {
      id: 'kakao',
      kind: 'oauth',
      oauth_provider: 'kakao',
      allowed: false,
      key_source: null,
      uses: 'none',
      platform_available: false,
    },
    {
      id: 'naver',
      kind: 'oauth',
      oauth_provider: 'naver',
      allowed: false,
      key_source: null,
      uses: 'none',
      platform_available: false,
    },
    {
      id: 'mcp',
      kind: 'custom_mcp',
      allowed: false,
      key_source: null,
      uses: null,
    },
  ]);
  // Custom MCP servers bring their own authentication: there is no key to choose.
  await assert.rejects(
    () =>
      service.setWorkspaceIntegration(owner, 'w1', 'mcp', {
        key_source: 'own',
      }),
    code('invalid_input'),
  );
  await service.setWorkspaceIntegration(owner, 'w1', 'kakao_search', {
    key_source: 'own',
  });
  assert.deepEqual((await service.getWorkspace(owner, 'w1')).integrations[0], {
    id: 'kakao_search',
    kind: 'platform_key',
    allowed: true,
    key_source: 'own',
    uses: 'none',
    platform_available: true,
  });
});

test("YouTube follows the Google app choice: the workspace's own Google app makes both use it", async () => {
  const { service, store } = setup();
  store.listWorkspaceOAuthApps = async () => [
    { provider: 'google', client_id: 'own' },
  ];
  const list = (await service.getWorkspace(owner, 'w1')).integrations;
  const pick = (id) => list.find((entry) => entry.id === id);
  assert.deepEqual(
    [pick('gmail').uses, pick('youtube').uses, pick('youtube').oauth_provider],
    ['own', 'own', 'google'],
  );
  assert.equal('oauth_provider' in pick('kakao_search'), false);
});

test('an OAuth integration is configured only when its provider app grants a scope its tools need: YouTube needs youtube.readonly on Google', async () => {
  const { service, store } = setup();
  const BASE = ['openid', 'email'];
  const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
  const YOUTUBE = 'https://www.googleapis.com/auth/youtube.readonly';
  const configured = async () =>
    Object.fromEntries(
      (await service.listIntegrations(owner))
        .filter((i) => i.kind === 'oauth')
        .map((i) => [i.id, i.platform_configured]),
    );
  store.listOAuthProviders = async () => [
    { provider: 'google', scopes: [...BASE, GMAIL] },
    { provider: 'instagram', scopes: ['instagram_business_basic'] },
  ];
  assert.deepEqual(await configured(), {
    gmail: true,
    youtube: false,
    instagram: true,
    kakao: false,
    naver: false,
  });
  store.listOAuthProviders = async () => [
    { provider: 'google', scopes: [...BASE, YOUTUBE] },
  ];
  assert.deepEqual(await configured(), {
    gmail: false,
    youtube: true,
    instagram: false,
    kakao: false,
    naver: false,
  });
  const youtube = await service.getIntegration(owner, 'youtube');
  assert.deepEqual(
    [youtube.oauth_provider, youtube.platform_configured],
    ['google', true],
  );
  assert.equal(
    (await service.getIntegration(owner, 'gmail')).oauth_provider,
    'google',
  );
  assert.equal(
    'oauth_provider' in (await service.getIntegration(owner, 'instagram')),
    false,
    'only a borrowing integration names another app',
  );
  // A workspace sees the same rule as platform_available: Google's app serves YouTube only with youtube.readonly.
  store.listOAuthProviders = async () => [
    { provider: 'google', enabled: true, scopes: [...BASE, GMAIL] },
  ];
  const pick = async (id) =>
    (await service.getWorkspace(owner, 'w1')).integrations.find(
      (entry) => entry.id === id,
    );
  assert.deepEqual(
    [
      (await pick('gmail')).platform_available,
      (await pick('youtube')).platform_available,
    ],
    [true, false],
  );
  // Naver's one tool has no connection scope, so any stored Naver app serves it.
  store.listOAuthProviders = async () => [
    { provider: 'naver', enabled: true, scopes: [] },
  ];
  assert.deepEqual(await configured(), {
    gmail: false,
    youtube: false,
    instagram: false,
    kakao: false,
    naver: true,
  });
  assert.equal((await pick('naver')).platform_available, true);
  assert.equal((await pick('kakao')).platform_available, false);
});

test('every integration action needs the owner role', async () => {
  const { service } = setup();
  await assert.rejects(
    () => service.listIntegrations(viewer),
    code('forbidden'),
  );
  await assert.rejects(
    () => service.getIntegration(viewer, 'kakao_search'),
    code('forbidden'),
  );
  await assert.rejects(
    () =>
      service.setPlatformKey(viewer, 'kakao_search', {
        secrets: { restApiKey: 'x' },
      }),
    code('forbidden'),
  );
  await assert.rejects(
    () => service.deletePlatformKey(viewer, 'kakao_search'),
    code('forbidden'),
  );
  await assert.rejects(
    () =>
      service.setWorkspaceIntegration(viewer, 'w1', 'kakao_search', {
        key_source: null,
      }),
    code('forbidden'),
  );
});

test('the integration routes reach the service', async () => {
  const { service } = setup();
  const env = { GORI_ADMIN_KEY: 'a'.repeat(32) };
  const call = (method, path, body) =>
    handleAdmin(
      new Request(`http://x/v1/admin/${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body && JSON.stringify(body),
      }),
      env,
      { service, resolvePrincipal: async () => owner, log: () => {} },
    );
  assert.equal((await call('GET', 'integrations')).status, 200);
  assert.equal((await call('GET', 'integrations/kakao_search')).status, 200);
  assert.equal((await call('GET', 'integrations/line')).status, 404);
  assert.equal(
    (
      await call('PUT', 'integrations/kakao_search/access', {
        access: 'private',
      })
    ).status,
    404,
    'access is set in gori.config.js',
  );
  assert.equal(
    (
      await call('PUT', 'integrations/kakao_search/key', {
        secrets: { restApiKey: SECRET },
      })
    ).status,
    200,
  );
  assert.equal(
    (await call('DELETE', 'integrations/kakao_search/key')).status,
    200,
  );
  assert.equal(
    (
      await call('PUT', 'workspaces/w1/integrations/kakao_search', {
        key_source: 'own',
      })
    ).status,
    200,
  );
});
