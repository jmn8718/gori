import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createAdminService } from '../src/admin/service.js';
import { tools } from '../src/tools.js';

const TOOL = 'kakao.list_calendars';
// A write-marked copy of a real tool stands in as the only write, whatever the real catalog holds.
const catalog = tools
  .filter((tool) => tool.access !== 'write')
  .map((tool) =>
    tool.id === TOOL
      ? { ...tool, access: 'write', approval: 'required' }
      : tool,
  );
const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const rejects = (promise, code) =>
  assert.rejects(promise, { name: 'AdminError', code });

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-adm-appr-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'), {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const service = createAdminService({
    store,
    createAudit: (actor) => createAdmin(store, { actor }),
    catalog,
  });
  const ws = await store.createWorkspace('Acme');
  const other = await store.createWorkspace('Other');
  const {
    user: { id: userId },
  } = await store.addMember(ws.id, 'm@x.test', { addedBy: 'test' });
  const member = {
    kind: 'member',
    actor: `user:${userId}`,
    userId,
    email: 'm@x.test',
  };
  const { id: connectionId } = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'kakao',
    integration: 'kakao',
    label: 'me',
    accountRef: 'k-1',
    scopes: [],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  });
  const audits = async (action) =>
    (await store.listAuditEvents({ workspaceId: ws.id })).filter(
      (event) => event.action === action,
    );
  return { store, service, ws, other, member, connectionId, audits };
}

test('a member sets and reads a tool policy, and the change is audited', async (t) => {
  const { service, ws, member, audits } = await setup(t);
  assert.deepEqual(await service.getToolPolicies(member, ws.id), {
    policies: [
      {
        tool_id: TOOL,
        default: 'required',
        approval: 'required',
        approver: 'owner',
      },
    ],
    workspace_default: null,
    instance_default: null,
  });
  assert.deepEqual(
    await service.setToolPolicy(member, ws.id, TOOL, { approval: 'none' }),
    { tool_id: TOOL, approval: 'none' },
  );
  assert.equal(
    (await service.getToolPolicies(member, ws.id)).policies[0].approval,
    'none',
  );
  await service.setToolPolicy(member, ws.id, TOOL, { approval: null });
  assert.equal(
    (await service.getToolPolicies(member, ws.id)).policies[0].approval,
    'required',
  );
  // Both events can land in the same millisecond, and audit ids are random, so their order is not fixed: each is found by its change.
  const events = (await audits('approval_policy.set')).map((e) => e.details);
  assert.deepEqual(
    events.sort((a, b) => String(a.from).localeCompare(String(b.from))),
    [
      { tool_id: TOOL, from: 'none', to: null },
      { tool_id: TOOL, from: null, to: 'none' },
    ],
  );
});

test('a policy needs a write tool and a valid value', async (t) => {
  const { service, ws, member } = await setup(t);
  await rejects(
    service.setToolPolicy(member, ws.id, 'kakao.get_profile', {
      approval: 'none',
    }),
    'invalid_input',
  );
  await rejects(
    service.setToolPolicy(member, ws.id, 'nope.nope', { approval: 'none' }),
    'invalid_input',
  );
  await rejects(
    service.setToolPolicy(member, ws.id, TOOL, { approval: 'maybe' }),
    'invalid_input',
  );
});

test('a member of another workspace is refused', async (t) => {
  const { service, other, member } = await setup(t);
  await rejects(
    service.getToolPolicies(member, other.id),
    'workspace_not_found',
  );
  await rejects(
    service.setToolPolicy(member, other.id, TOOL, { approval: 'none' }),
    'workspace_not_found',
  );
  await rejects(
    service.setConnectionApprovalSignin(member, other.id, 'c', {
      approval_signin: 'quick',
    }),
    'workspace_not_found',
  );
  await rejects(
    service.getToolPolicies(
      { kind: 'admin', actor: 'x', role: 'viewer' },
      other.id,
    ),
    'forbidden',
  );
});

test('approval sign-in is set, listed and audited', async (t) => {
  const { service, ws, member, connectionId, audits } = await setup(t);
  assert.equal(
    (await service.listConnections(member, ws.id))[0].approval_signin,
    'restricted',
  );
  assert.deepEqual(
    await service.setConnectionApprovalSignin(member, ws.id, connectionId, {
      approval_signin: 'quick',
    }),
    { id: connectionId, approval_signin: 'quick' },
  );
  assert.equal(
    (await service.listConnections(owner, ws.id))[0].approval_signin,
    'quick',
  );
  assert.deepEqual(
    (await audits('connection.approval_signin.set'))[0].details,
    { from: 'restricted', to: 'quick' },
  );
  await rejects(
    service.setConnectionApprovalSignin(member, ws.id, connectionId, {
      approval_signin: 'always',
    }),
    'invalid_input',
  );
  await rejects(
    service.setConnectionApprovalSignin(member, ws.id, 'missing', {
      approval_signin: 'quick',
    }),
    'not_found',
  );
});

test('required is refused on a write tool that cannot be approved', async (t) => {
  const { store, ws, member } = await setup(t);
  // An OAuth connection whose provider has no forced sign-in: nobody can approve it.
  const fixture = {
    ...tools.find((tool) => tool.id === 'kakao_search.search_places'),
    id: 'kakao_search.fixture_write',
    access: 'write',
    approval: 'none',
    connection: { provider: 'nobody' },
  };
  // A write on a saved key: workspace members approve it (#77).
  const keyed = {
    ...tools.find((tool) => tool.id === 'kakao_search.search_places'),
    id: 'kakao_search.keyed_write',
    access: 'write',
    approval: 'none',
  };
  const service = createAdminService({
    store,
    createAudit: (actor) => createAdmin(store, { actor }),
    catalog: [...catalog, fixture, keyed],
  });
  await rejects(
    service.setToolPolicy(member, ws.id, fixture.id, { approval: 'required' }),
    'invalid_input',
  );
  assert.deepEqual(
    await service.setToolPolicy(member, ws.id, fixture.id, {
      approval: 'none',
    }),
    { tool_id: fixture.id, approval: 'none' },
  );
  assert.deepEqual(
    await service.setToolPolicy(member, ws.id, keyed.id, {
      approval: 'required',
    }),
    { tool_id: keyed.id, approval: 'required' },
  );
});

test('setApprovalDefault stores the * row and getToolPolicies reports it', async (t) => {
  const { service, ws, member } = await setup(t);
  assert.deepEqual(
    await service.setApprovalDefault(member, ws.id, { approval: 'none' }),
    { approval: 'none' },
  );
  const after = await service.getToolPolicies(member, ws.id);
  assert.equal(after.workspace_default, 'none');
  assert.deepEqual(after.policies, [
    { tool_id: TOOL, default: 'none', approval: 'none', approver: 'owner' },
  ]);
  await service.setToolPolicy(member, ws.id, TOOL, { approval: 'required' });
  assert.deepEqual((await service.getToolPolicies(member, ws.id)).policies, [
    { tool_id: TOOL, default: 'none', approval: 'required', approver: 'owner' },
  ]);
  await service.setApprovalDefault(member, ws.id, { approval: null });
  assert.equal(
    (await service.getToolPolicies(member, ws.id)).workspace_default,
    null,
  );
});

test('setApprovalDefault rejects other values, and setToolPolicy still rejects *', async (t) => {
  const { service, ws, member } = await setup(t);
  await rejects(
    service.setApprovalDefault(member, ws.id, { approval: 'yes' }),
    'invalid_input',
  );
  await rejects(service.setApprovalDefault(member, ws.id, {}), 'invalid_input');
  await rejects(
    service.setToolPolicy(member, ws.id, '*', { approval: 'none' }),
    'invalid_input',
  );
});

test('the approval default needs the permission and a workspace the member belongs to', async (t) => {
  const { service, ws, other, member } = await setup(t);
  await rejects(
    service.setApprovalDefault(
      { kind: 'admin', actor: 'x', role: 'viewer' },
      ws.id,
      { approval: 'none' },
    ),
    'forbidden',
  );
  await rejects(
    service.setApprovalDefault(member, other.id, { approval: 'none' }),
    'workspace_not_found',
  );
});

test('the audit event records tool_id * with old and new values', async (t) => {
  const { service, ws, member, audits } = await setup(t);
  await service.setApprovalDefault(member, ws.id, { approval: 'required' });
  await service.setApprovalDefault(member, ws.id, { approval: null });
  // Both events can share a millisecond, and then their order is the ids' (random), so compare them in a fixed order.
  const details = (await audits('approval_policy.set'))
    .map((event) => event.details)
    .sort((a, b) => (a.from === null ? -1 : b.from === null ? 1 : 0));
  assert.deepEqual(details, [
    { tool_id: '*', from: null, to: 'required' },
    { tool_id: '*', from: 'required', to: null },
  ]);
});

test('instance_default reflects GORI_APPROVAL_DEFAULT', async (t) => {
  const { store, ws, member } = await setup(t);
  const service = createAdminService({
    store,
    createAudit: (actor) => createAdmin(store, { actor }),
    catalog,
    env: { GORI_APPROVAL_DEFAULT: 'none' },
  });
  const result = await service.getToolPolicies(member, ws.id);
  assert.equal(result.instance_default, 'none');
  assert.deepEqual(result.policies, [
    { tool_id: TOOL, default: 'none', approval: 'none', approver: 'owner' },
  ]);
});

test('with the real catalog, getToolPolicies lists every write tool and no read tool', async (t) => {
  const { store, member, ws } = await setup(t);
  const service = createAdminService({
    store,
    createAudit: (actor) => createAdmin(store, { actor }),
  });
  const ids = (await service.getToolPolicies(member, ws.id)).policies
    .map((policy) => policy.tool_id)
    .sort();
  const writes = tools
    .filter((tool) => tool.access === 'write')
    .map((tool) => tool.id)
    .sort();
  assert.ok(writes.length > 20);
  assert.deepEqual(ids, writes);
});
