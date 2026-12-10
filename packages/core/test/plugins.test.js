// One test plugin per plugin point (plugins.js): each hook is called and can change the outcome; with no plugins nothing changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createHandler } from '../src/handler.js';
import { createAdminService } from '../src/admin/service.js';
import { authorize } from '../src/admin/authorize.js';
import { runBackgroundTasks } from '../src/background.js';
import { periodOf } from '../src/quota.js';
import { minuteOf } from '../src/rate.js';
import {
  letsSignIn,
  memberAccount,
  plugins,
  storeOptions,
  usePlugins,
} from '../src/plugins.js';
import { AdminError } from '../src/admin/errors.js';
import { integrationInfo } from '../src/catalog.js';
import { onlyPublic } from './integration-helpers.js';

const ADMIN = 'a'.repeat(40);
const ORIGIN = 'https://gori.test';
const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const member = (user) => ({
  kind: 'member',
  actor: `user:${user.id}`,
  userId: user.id,
  email: user.email,
  name: user.name,
});
const code = (value) => ({ name: 'AdminError', code: value });
const fetcher = async () => Response.json({ documents: [] });

// A real SQLite store with workspace W (kakao_search the only public integration, its own key saved) and a key for it. `options` go to openSqliteStore.
async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-plugins-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'), {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
    ...options,
  });
  t.after(async () => {
    usePlugins([]);
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  onlyPublic(['kakao_search'], t);
  const workspace = await store.createWorkspace('W');
  await store.addProviderCredentials(workspace.id, 'kakao_search', 'main', {
    restApiKey: 'r',
  });
  const { token } = await store.createApiKey(workspace.id, 'k');
  const createAudit = (actor) => createAdmin(store, { actor });
  const handler = (plugins, env = {}, extra = {}) =>
    createHandler(
      { GORI_ADMIN_KEY: ADMIN, GORI_PUBLIC_URL: ORIGIN, ...env },
      { store, fetcher, createAudit, plugins, ...extra },
    );
  return { dir, store, workspace, token, createAudit, handler };
}
const call = (token, path, init = {}) =>
  new Request(`${ORIGIN}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  });
const search = (token) =>
  call(token, '/v1/tools/kakao_search.search_places/execute', {
    method: 'POST',
    body: '{"query":"x"}',
  });

test('plugin names are checked, and createHandler without plugins installs none', () => {
  assert.throws(() => usePlugins([{ name: 'Cloud' }]), TypeError);
  assert.throws(
    () => usePlugins([{ name: 'cloud' }, { name: 'cloud' }]),
    TypeError,
  );
  usePlugins([{ name: 'cloud' }]);
  createHandler({});
  assert.deepEqual(plugins(), []);
});

test('limits: a plugin replaces the monthly allowance with its own counter and the per-minute limits', async (t) => {
  const { store, workspace, token, handler } = await setup(t);
  const seen = [];
  let allowed = true;
  const cloud = {
    name: 'cloud',
    limits: async ({ workspaceId, env, limits }) => {
      seen.push(workspaceId);
      // It sees core's own limits and the environment.
      assert.equal(limits.rate.kakao_search, 60);
      assert.equal(env.GORI_PUBLIC_URL, ORIGIN);
      return {
        quota: {
          limit: 7,
          reserve: async (period, max) => {
            seen.push([period, max]);
            return { allowed, used: 3 };
          },
          release: async () => {},
        },
        rate: { kakao_search: 0 },
      };
    },
  };
  const response = await handler([cloud])(search(token));
  assert.equal(response.status, 200);
  assert.deepEqual(seen, [workspace.id, [periodOf(), 7]]);
  assert.equal(response.headers.get('x-gori-quota-limit'), '7');
  // Its rate of 0 turned core's default of 60 off, and core's own monthly counter was never touched.
  assert.deepEqual(await store.getRateUsage(workspace.id, minuteOf()), {});
  assert.equal(await store.getCallUsage(workspace.id, periodOf()), 0);
  allowed = false;
  const refused = await handler([cloud])(search(token));
  assert.deepEqual(
    [refused.status, (await refused.json()).error],
    [429, 'quota_exceeded'],
  );

  // No plugin: core's default rate limit counts the call and there is no allowance.
  const plain = await handler()(search(token));
  assert.equal(plain.headers.get('x-gori-quota-limit'), null);
  assert.equal(
    (await store.getRateUsage(workspace.id, minuteOf())).kakao_search,
    1,
  );
});

test('integrations: with dynamicIntegrations a plugin opens a private integration to a workspace, never to the operator key, and cannot close a public one; without it the hook is never called', async (t) => {
  const { workspace, token, handler } = await setup(t);
  const asked = [];
  const cloud = {
    name: 'cloud',
    integrations: async ({ workspaceId }) => {
      asked.push(workspaceId);
      return ['dart', 'not_an_integration'];
    },
  };
  const providers = async (handle, key) =>
    new Set(
      (await (await handle(call(key, '/v1/tools'))).json()).tools.map(
        (tool) => tool.provider,
      ),
    );
  assert.deepEqual([...(await providers(handler(), token))], ['kakao_search']);
  assert.deepEqual(
    [...(await providers(handler([cloud]), token))],
    ['kakao_search'],
    'the flag is off: only the fixed list',
  );
  assert.deepEqual(asked, []);
  onlyPublic(['kakao_search'], undefined, { dynamicIntegrations: true });
  assert.deepEqual([...(await providers(handler([cloud]), token))].sort(), [
    'dart',
    'kakao_search',
  ]);
  assert.deepEqual(asked, [workspace.id]);
  assert.deepEqual(
    [
      ...(await providers(
        handler([cloud], { GORI_API_KEY: 'operator-key' }),
        'operator-key',
      )),
    ],
    ['kakao_search'],
  );
  assert.deepEqual(asked, [workspace.id]);
});

test('openWorkspace: a plugin lets a signed-in member open a workspace they are not a member of', async (t) => {
  const { store, workspace, createAudit } = await setup(t);
  const other = await store.createWorkspace('Other');
  const { user } = await store.addMember(other.id, 'ana@else.test', {
    addedBy: 'test',
  });
  const service = createAdminService({ store, createAudit, env: {} });
  await assert.rejects(
    () => service.memberWorkspace(member(user), workspace.id),
    code('workspace_not_found'),
  );
  usePlugins([
    {
      name: 'cloud',
      openWorkspace: async ({ principal, workspaceId }) =>
        principal.userId === user.id && workspaceId === workspace.id,
    },
  ]);
  assert.equal(
    (await service.memberWorkspace(member(user), workspace.id)).name,
    'W',
  );
  await assert.rejects(
    () => service.memberWorkspace(member(user), 'missing'),
    code('workspace_not_found'),
  );
});

test("admit: a plugin refuses a new workspace, connection or person, after core's own checks", async (t) => {
  const { store, workspace, createAudit } = await setup(t);
  const service = createAdminService({
    store,
    createAudit,
    env: { GORI_PUBLIC_URL: ORIGIN },
  });
  const asked = [];
  usePlugins([
    {
      name: 'cloud',
      admit: async ({ store: given, ...details }) => {
        asked.push(details);
        return given === store && details.email === 'ok@else.test';
      },
    },
  ]);
  await assert.rejects(
    () => service.createWorkspace(owner, { name: 'Two' }),
    code('workspace_limit_reached'),
  );
  await assert.rejects(
    () =>
      service.addCredentials(owner, workspace.id, {
        provider: 'kakao_search',
        label: 'second',
        secrets: { restApiKey: 's' },
      }),
    code('connection_limit_reached'),
  );
  await assert.rejects(
    () => service.createInvite(owner, workspace.id, { email: 'new@else.test' }),
    code('member_limit_reached'),
  );
  assert.ok(
    (await service.createInvite(owner, workspace.id, { email: 'ok@else.test' }))
      .url,
  );
  assert.deepEqual(
    asked.map(({ kind }) => kind),
    ['workspace', 'connection', 'member', 'member'],
  );
  assert.deepEqual(asked[1], { kind: 'connection', workspaceId: workspace.id });
  assert.equal(asked[2].email, 'new@else.test');
  assert.equal((await store.listWorkspaces({ limit: 10 })).length, 1);
  usePlugins([]);
  assert.equal(
    (await service.createWorkspace(owner, { name: 'Two' })).name,
    'Two',
  );
});

test('permits: a plugin refuses a member action core allows, as 403 forbidden', async (t) => {
  const { store, workspace, createAudit } = await setup(t);
  const { user } = await store.addMember(workspace.id, 'ana@else.test', {
    addedBy: 'test',
  });
  const service = createAdminService({
    store,
    createAudit,
    env: { GORI_PUBLIC_URL: ORIGIN },
  });
  const asked = [];
  usePlugins([
    {
      name: 'cloud',
      permits: async ({ principal, action, workspaceId }) => {
        asked.push([principal.userId, action, workspaceId]);
        return action !== 'member.invite';
      },
    },
  ]);
  await assert.rejects(
    () =>
      service.createInvite(member(user), workspace.id, {
        email: 'new@else.test',
      }),
    code('forbidden'),
  );
  assert.deepEqual(asked, [[user.id, 'member.invite', workspace.id]]);
  assert.equal(
    (await service.listMembers(member(user), workspace.id)).members.length,
    1,
  );
  assert.ok(
    (
      await service.createInvite(owner, workspace.id, {
        email: 'new@else.test',
      })
    ).url,
    'the operator is never asked',
  );
  usePlugins([]);
  assert.ok(
    (
      await service.createInvite(member(user), workspace.id, {
        email: 'two@else.test',
      })
    ).url,
  );
});

test('addingMember: a plugin hears of each person before they are put on a workspace, and a failure adds nobody', async (t) => {
  const { store, workspace, createAudit } = await setup(t);
  const service = createAdminService({
    store,
    createAudit,
    env: { GORI_PUBLIC_URL: ORIGIN },
  });
  const heard = [];
  usePlugins([
    {
      name: 'cloud',
      addingMember: async ({ store: given, ...details }) => {
        assert.equal(given, store);
        heard.push(details);
      },
    },
  ]);
  await service.addMember(owner, workspace.id, {
    email: 'ana@else.test',
    name: 'Ana',
  });
  assert.deepEqual(heard, [
    {
      workspaceId: workspace.id,
      email: 'ana@else.test',
      name: 'Ana',
      actor: 'admin-key',
    },
  ]);
  usePlugins([
    {
      name: 'cloud',
      addingMember: async () => {
        throw new Error('enrollment failed');
      },
    },
  ]);
  await assert.rejects(
    service.addMember(owner, workspace.id, { email: 'eve@else.test' }),
    /enrollment failed/,
  );
  assert.ok(
    !(await store.listMembers(workspace.id)).some(
      (member) => member.email === 'eve@else.test',
    ),
    'a failed hook adds nobody',
  );
  usePlugins([]);
});

test("me and signIn: a plugin adds workspaces and fields to a member's account and lets someone with no workspace sign in", async (t) => {
  const { store, workspace } = await setup(t);
  const other = await store.createWorkspace('Another');
  const { user } = await store.addMember(workspace.id, 'ana@else.test', {
    addedBy: 'test',
  });
  assert.deepEqual(await memberAccount(user, store), {
    workspaces: [{ id: workspace.id, name: 'W' }],
  });
  assert.equal(await letsSignIn('lead@else.test', store), false);
  usePlugins([
    {
      name: 'cloud',
      me: async () => ({
        workspaces: [
          { id: workspace.id, tag: 'own' },
          { id: other.id, name: 'Another', tag: 'opened' },
        ],
        organizations: ['acme'],
      }),
      signIn: async ({ email }) => email === 'lead@else.test',
    },
  ]);
  assert.deepEqual(await memberAccount(user, store), {
    workspaces: [
      { id: other.id, name: 'Another', tag: 'opened' },
      { id: workspace.id, name: 'W', tag: 'own' },
    ],
    organizations: ['acme'],
  });
  assert.equal(await letsSignIn('lead@else.test', store), true);
  assert.equal(await letsSignIn('nobody@else.test', store), false);
});

test("a plugin route's AdminError answers with its own status and code", async (t) => {
  const { handler } = await setup(t);
  const cloud = {
    name: 'cloud',
    routes: {
      admin: [
        [
          'GET',
          'teapot',
          async () => {
            throw new AdminError('teapot_busy', 'Busy', 409);
          },
        ],
      ],
    },
  };
  const response = await handler([cloud])(call(ADMIN, '/v1/admin/teapot'));
  assert.deepEqual(
    [response.status, (await response.json()).error],
    [409, 'teapot_busy'],
  );
});

test("routes and actions: a plugin adds admin and member routes and action names, after core's", async (t) => {
  const { handler } = await setup(t);
  const cloud = {
    name: 'cloud',
    actions: { admin: ['billing.read'], member: ['billing.read'] },
    routes: {
      admin: [
        [
          'GET',
          'billing',
          ({ principal }) => {
            authorize(principal, 'billing.read');
            return { plan: 'team' };
          },
        ],
        ['GET', 'me', () => ({ shadowed: true })],
      ],
      dashboard: [
        ['GET', 'pricing', { public: true }, () => ({ plans: ['team'] })],
      ],
    },
  };
  const admin = (path) => call(ADMIN, `/v1/admin/${path}`);
  assert.deepEqual(await (await handler([cloud])(admin('billing'))).json(), {
    plan: 'team',
  });
  assert.equal(
    (await (await handler([cloud])(admin('me'))).json()).kind,
    'admin',
  );
  assert.deepEqual(
    await (
      await handler([cloud])(new Request(`${ORIGIN}/v1/dashboard/pricing`))
    ).json(),
    { plans: ['team'] },
  );
  assert.doesNotThrow(() =>
    authorize(member({ id: 'u' }), 'billing.read', { workspaceId: 'w' }),
  );
  assert.equal((await handler()(admin('billing'))).status, 404);
  assert.equal(
    (await handler()(new Request(`${ORIGIN}/v1/dashboard/pricing`))).status,
    404,
  );
  assert.throws(() => authorize(owner, 'billing.read'), TypeError);
  // An action a plugin registers for members only is known too: members in their workspace may, others may not.
  usePlugins([{ name: 'cloud', actions: { member: ['invoice.read'] } }]);
  try {
    assert.doesNotThrow(() =>
      authorize(member({ id: 'u' }), 'invoice.read', { workspaceId: 'w' }),
    );
    assert.throws(
      () => authorize(member({ id: 'u' }), 'invoice.read'),
      /Not allowed/,
    );
  } finally {
    usePlugins([]);
  }
});

test("dashboard: a plugin's module paths are listed in each dashboard's config.json, and only then", async (t) => {
  const { handler } = await setup(t);
  const serve = {
    dashboard: async () => null,
    memberDashboard: async () => null,
  };
  const cloud = {
    name: 'cloud',
    dashboard: {
      admin: ['/admin/cloud/index.js'],
      member: ['/dashboard/cloud/index.js'],
    },
  };
  const config = async (plugins, path) =>
    (await handler(plugins, {}, serve)(new Request(`${ORIGIN}${path}`))).json();
  assert.deepEqual(await config([cloud], '/admin/config.json'), {
    name: 'Gori',
    ...integrationInfo,
    modules: ['/admin/cloud/index.js'],
  });
  assert.deepEqual(await config([cloud], '/dashboard/config.json'), {
    name: 'Gori',
    ...integrationInfo,
    modules: ['/dashboard/cloud/index.js'],
  });
  assert.deepEqual(await config(undefined, '/admin/config.json'), {
    name: 'Gori',
    ...integrationInfo,
  });
});

test("background: a plugin's task runs after core's, and its failure is logged and stops nothing", async (t) => {
  const { store } = await setup(t);
  const lines = [];
  const seen = [];
  const report = await runBackgroundTasks({
    store,
    now: Date.parse('2026-12-09T12:00:00Z'),
    log: (line) => lines.push(line),
    plugins: [
      {
        name: 'broken',
        background: async () => {
          throw new RangeError('x');
        },
      },
      {
        name: 'cloud',
        background: async ({ store: given, now }) => {
          seen.push(given === store, now);
          return { exported: 2 };
        },
      },
    ],
  });
  assert.deepEqual(report['plugin.cloud'], { exported: 2 });
  assert.deepEqual(seen, [true, Date.parse('2026-12-09T12:00:00Z')]);
  assert.deepEqual(lines, [
    'background_task_failed task=plugin.broken error=RangeError',
  ]);
  assert.ok(report.approvals && report.webhooks);
  assert.deepEqual(
    Object.keys(await runBackgroundTasks({ store, log: () => {} })).sort(),
    ['approvals', 'daily', 'triggers', 'webhooks'],
  );
});

test("store: a plugin's store methods and migrations reach @gorihq/storage through storeOptions", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'gori-plugin-migrations-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'postgres'));
  writeFileSync(
    join(folder, 'cloud_0001_notes.sql'),
    'CREATE TABLE cloud_notes (id TEXT PRIMARY KEY);',
  );
  const cloud = {
    name: 'cloud',
    store: {
      migrations: [folder],
      extend: ({ run, all }) => ({
        addNote: (id) => run('INSERT INTO cloud_notes (id) VALUES (?)', [id]),
        notes: async () =>
          (await all('SELECT id FROM cloud_notes', [])).map((row) => row.id),
      }),
    },
  };
  const { store } = await setup(t, storeOptions([cloud]));
  await store.addNote('n1');
  assert.deepEqual(await store.notes(), ['n1']);
  assert.deepEqual(storeOptions([]), { extend: undefined, migrations: [] });
  const twice = storeOptions([
    cloud,
    { name: 'other', store: { extend: () => ({ notes: () => [] }) } },
  ]);
  assert.throws(() => twice.extend({}), /notes/);
});
