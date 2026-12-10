import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createHandler } from '../src/handler.js';

const ORIGIN = 'https://gori.test';
const KEY = 'k'.repeat(40);
const MAIL = { GORI_EMAIL_PROVIDER: 'mailpit', GORI_EMAIL_FROM: 'g@gori.test' };

async function setup(t, extra = MAIL) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-adm-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'), {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sent = [];
  const logs = [];
  const pending = [];
  const env = { GORI_ADMIN_KEY: KEY, GORI_PUBLIC_URL: ORIGIN, ...extra };
  const handle = createHandler(env, {
    store,
    fetcher: async (url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response('{}');
    },
    log: (line) => logs.push(line),
    createAudit: (actor) => createAdmin(store, { actor }),
  });
  const call = async (method, path, body) => {
    const response = await handle(
      new Request(`${ORIGIN}/v1/admin/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${KEY}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body && JSON.stringify(body),
      }),
      { waitUntil: (p) => pending.push(p) },
    );
    await Promise.all(pending.splice(0));
    return { status: response.status, body: await response.json() };
  };
  return { store, sent, logs, call };
}

test('the operator adds a member directly, who can then sign in', async (t) => {
  const { store, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  const added = await call('POST', `workspaces/${w.id}/members`, {
    email: ' New@X.test ',
  });
  assert.equal(added.status, 201);
  assert.equal(added.body.email, 'new@x.test');
  const list = await call('GET', `workspaces/${w.id}/members`);
  assert.deepEqual(
    list.body.members.map((m) => [m.email, m.added_by, m.code]),
    [['new@x.test', 'admin-key', null]],
  );
  await store.createSignInCodeIfNone('new@x.test');
  assert.equal(await store.hasOpenInvite('new@x.test'), false);
  assert.equal((await store.listUserWorkspaces(added.body.user_id)).length, 1);
});

test('the members view shows current codes for members and invitees, and the invite link', async (t) => {
  const { store, call, sent } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await call('POST', `workspaces/${w.id}/members`, { email: 'm@x.test' });
  const invite = await call('POST', `workspaces/${w.id}/invites`, {
    email: 'i@x.test',
  });
  assert.equal(invite.status, 200);
  assert.match(
    invite.body.url,
    /^https:\/\/gori\.test\/dashboard\/#\/invite\//,
  );
  assert.equal(sent.length, 1);
  const { code: memberCode } = await store.createSignInCodeIfNone('m@x.test');
  const { code: inviteeCode } = await store.createSignInCodeIfNone('i@x.test');
  const { members, invites } = (await call('GET', `workspaces/${w.id}/members`))
    .body;
  assert.equal(members[0].code.code, memberCode);
  assert.ok(members[0].code.expires_at);
  assert.equal(invites[0].code.code, inviteeCode);
  assert.equal(invites[0].url, invite.body.url);
});

test('the operator can remove the last member and revoke an invite', async (t) => {
  const { store, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  const {
    body: { user_id },
  } = await call('POST', `workspaces/${w.id}/members`, { email: 'm@x.test' });
  assert.equal(
    (await call('DELETE', `workspaces/${w.id}/members/${user_id}`)).status,
    200,
  );
  const {
    body: { id },
  } = await call('POST', `workspaces/${w.id}/invites`, { email: 'i@x.test' });
  assert.equal(
    (await call('DELETE', `workspaces/${w.id}/invites/${id}`)).status,
    200,
  );
  assert.deepEqual((await call('GET', `workspaces/${w.id}/members`)).body, {
    members: [],
    invites: [],
  });
  assert.equal(
    (await call('POST', 'workspaces/nope/members', { email: 'a@x.test' })).body
      .error,
    'not_found',
  );
});

test('with email off the invite link is logged in development; audit has no code or token', async (t) => {
  const { store, call, logs } = await setup(t, { GORI_ENV: 'development' });
  const w = await store.createWorkspace('Acme');
  await call('POST', `workspaces/${w.id}/members`, { email: 'm@x.test' });
  const invite = await call('POST', `workspaces/${w.id}/invites`, {
    email: 'i@x.test',
  });
  assert.ok(logs.some((line) => line.includes(invite.body.url)));
  const { code } = await store.createSignInCodeIfNone('m@x.test');
  const audit = JSON.stringify((await call('GET', 'audit')).body);
  assert.match(audit, /workspace\.member\.add/);
  assert.ok(!audit.includes(code));
  assert.ok(!audit.includes(invite.body.url.split('/').pop()));
});

test('an invite whose email preparation fails still answers with the link and logs only the error name', async (t) => {
  const { store, call, logs, sent } = await setup(t);
  const w = await store.createWorkspace('Acme');
  // The service's own existence check reads the workspace first; every later read fails.
  const read = store.getWorkspace.bind(store);
  let reads = 0;
  store.getWorkspace = async (id) => {
    reads += 1;
    if (reads > 1) throw new TypeError('boom i@x.test SECRET');
    return read(id);
  };
  const invite = await call('POST', `workspaces/${w.id}/invites`, {
    email: 'i@x.test',
  });
  assert.equal(invite.status, 200);
  assert.deepEqual(Object.keys(invite.body).sort(), [
    'email',
    'expires_at',
    'id',
    'name',
    'url',
  ]);
  assert.match(
    invite.body.url,
    /^https:\/\/gori\.test\/dashboard\/#\/invite\//,
  );
  assert.equal(await store.hasOpenInvite('i@x.test'), true);
  assert.equal(sent.length, 0);
  assert.deepEqual(logs, ['invite_email_failed error=TypeError']);
});

test('an email with a control character is 400 invalid_input and adds nothing', async (t) => {
  const { store, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  for (const email of ['m\u0000@x.test', 'm@x.test\n', 'm@x.\ntest']) {
    const added = await call('POST', `workspaces/${w.id}/members`, { email });
    assert.deepEqual([added.status, added.body.error], [400, 'invalid_input']);
  }
  assert.deepEqual(
    (await call('GET', `workspaces/${w.id}/members`)).body.members,
    [],
  );
});

test('without GORI_PUBLIC_URL an invite is 409 public_url_not_configured and stores nothing; members still list', async (t) => {
  const { store, call, sent } = await setup(t, {
    ...MAIL,
    GORI_PUBLIC_URL: undefined,
  });
  const w = await store.createWorkspace('Acme');
  const invite = await call('POST', `workspaces/${w.id}/invites`, {
    email: 'i@x.test',
  });
  assert.deepEqual(
    [invite.status, invite.body.error],
    [409, 'public_url_not_configured'],
  );
  assert.deepEqual(await store.listInvites(w.id), []);
  assert.equal(sent.length, 0);
  await store.createInvite(w.id, 'old@x.test', { invitedBy: 'admin-key' });
  const list = await call('GET', `workspaces/${w.id}/members`);
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.invites.map((i) => [i.email, i.url]),
    [['old@x.test', null]],
  );
});

test('adding an existing member again is not audited twice', async (t) => {
  const { store, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await call('POST', `workspaces/${w.id}/members`, { email: 'm@x.test' });
  await call('POST', `workspaces/${w.id}/members`, { email: 'm@x.test' });
  const events = (await store.listAuditEvents({ workspaceId: w.id })).filter(
    (e) => e.action === 'workspace.member.add',
  );
  assert.equal(events.length, 1);
});

test('the operator adds and invites with an optional name, and the list shows it', async (t) => {
  const { store, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  const added = await call('POST', `workspaces/${w.id}/members`, {
    email: 'm@x.test',
    name: ' Mo ',
  });
  assert.deepEqual(
    [added.status, added.body.email, added.body.name],
    [201, 'm@x.test', 'Mo'],
  );
  assert.equal(
    (await call('POST', `workspaces/${w.id}/members`, { email: 'n@x.test' }))
      .body.name,
    null,
  );
  const invite = await call('POST', `workspaces/${w.id}/invites`, {
    email: 'i@x.test',
    name: 'Ivy',
  });
  assert.equal(invite.body.name, 'Ivy');
  const list = (await call('GET', `workspaces/${w.id}/members`)).body;
  assert.deepEqual(
    list.members.map((m) => [m.email, m.name]),
    [
      ['m@x.test', 'Mo'],
      ['n@x.test', null],
    ],
  );
  assert.deepEqual(
    list.invites.map((i) => [i.email, i.name]),
    [['i@x.test', 'Ivy']],
  );
  for (const name of ['x'.repeat(101), 'a\nb', 5]) {
    const bad = await call('POST', `workspaces/${w.id}/members`, {
      email: 'z@x.test',
      name,
    });
    assert.deepEqual([bad.status, bad.body.error], [400, 'invalid_input']);
  }
  assert.equal(await store.findUser('z@x.test'), null);
});
