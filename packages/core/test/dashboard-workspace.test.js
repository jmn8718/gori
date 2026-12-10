import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createHandler } from '../src/handler.js';
import {
  authorize,
  MEMBER_ACTIONS,
  ADMIN_ACTIONS,
} from '../src/admin/authorize.js';
import { onlyPublic } from './integration-helpers.js';

const ORIGIN = 'https://gori.test';
const MAIL = { GORI_EMAIL_PROVIDER: 'mailpit', GORI_EMAIL_FROM: 'g@gori.test' };
const GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
const json = (body) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
  });

// A real SQLite store, a fake fetch (mail and Google), a captured log, and a waitUntil drained after each call.
async function setup(t, env = { GORI_PUBLIC_URL: ORIGIN, ...MAIL }) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-dash-ws-'));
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
  const fetcher = async (url, init) => {
    if (String(url) === 'https://oauth2.googleapis.com/token')
      return json({
        access_token: 'acc',
        refresh_token: 'ref',
        expires_in: 3600,
        scope: `openid email ${GMAIL}`,
      });
    if (String(url).includes('userinfo'))
      return json({ email: 'me@example.com', sub: '1' });
    if (String(url).includes('oauth2.googleapis.com'))
      return new Response('{}');
    sent.push(JSON.parse(init.body));
    return new Response('{}');
  };
  const handle = createHandler(env, {
    store,
    fetcher,
    log: (line) => logs.push(line),
    createAudit: (actor) => createAdmin(store, { actor }),
  });
  const raw = async (method, url, { body, cookie, origin = ORIGIN } = {}) => {
    const headers = {};
    if (method !== 'GET') {
      headers.origin = origin;
      headers['content-type'] = 'application/json';
    }
    if (cookie) headers.cookie = cookie;
    const response = await handle(
      new Request(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { waitUntil: (promise) => pending.push(promise) },
    );
    await Promise.all(pending.splice(0));
    return response;
  };
  const call = (method, path, options) =>
    raw(method, `${ORIGIN}/v1/dashboard/${path}`, options);
  const signIn = async (email) => {
    const before = sent.length;
    await call('POST', 'sign-in', { body: { email } });
    assert.equal(sent.length, before + 1);
    const code = /\b(\d{8})\b/.exec(sent.at(-1).Text)[1];
    const response = await call('POST', 'sign-in/verify', {
      body: { email, code },
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  };
  return { store, sent, logs, call, raw, signIn };
}

// Two workspaces with the same kinds of resources; the member belongs to A only.
async function seed(store) {
  onlyPublic(['gmail']);
  const make = async (name) => {
    const w = await store.createWorkspace(name);
    const { user } = await store.addMember(w.id, `owner@${name}.test`, {
      addedBy: 'admin-key',
    });
    const other = await store.addMember(w.id, `other@${name}.test`, {
      addedBy: 'admin-key',
    });
    const key = await store.createApiKey(w.id, 'k');
    const credential = await store.addProviderCredentials(
      w.id,
      'kakao_search',
      'Main',
      { restApiKey: 'secret-kakao' },
    );
    await store.setWorkspaceOAuthApp(w.id, 'google', {
      clientId: 'cid',
      clientSecret: 'csecret',
      scopes: ['openid', 'email', GMAIL],
    });
    const connection = await store.upsertConnection({
      workspaceId: w.id,
      provider: 'google',
      integration: 'gmail',
      label: 'work',
      accountRef: `acct@${name}.test`,
      scopes: ['openid', 'email', GMAIL],
      tokens: {
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });
    const invite = await store.createInvite(w.id, `new@${name}.test`, {
      invitedBy: 'admin-key',
    });
    return {
      id: w.id,
      user,
      otherUserId: other.user.id,
      keyId: key.id,
      connectionId: connection.id,
      credentialId: credential.id,
      inviteId: invite.id,
    };
  };
  return { a: await make('a'), b: await make('b') };
}

// Every workspace-scoped member route, with a valid body.
const ROUTES = [
  ['GET', (w) => `workspaces/${w.id}`],
  ['GET', (w) => `workspaces/${w.id}/keys`],
  ['POST', (w) => `workspaces/${w.id}/keys`, { name: 'new key' }],
  ['DELETE', (w) => `workspaces/${w.id}/keys/${w.keyId}`],
  ['GET', (w) => `workspaces/${w.id}/credentials`],
  [
    'POST',
    (w) => `workspaces/${w.id}/credentials`,
    { provider: 'dart', label: 'Main', secrets: { apiKey: 'x' } },
  ],
  [
    'PATCH',
    (w) => `workspaces/${w.id}/credentials/${w.credentialId}`,
    { label: 'Renamed', secrets: { restApiKey: 'y' } },
  ],
  ['DELETE', (w) => `workspaces/${w.id}/credentials/${w.credentialId}`],
  ['GET', (w) => `workspaces/${w.id}/oauth-apps`],
  ['PUT', (w) => `workspaces/${w.id}/oauth-apps/google`, { client_id: 'cid' }],
  [
    'PUT',
    (w) => `workspaces/${w.id}/integrations/gmail`,
    { key_source: 'own' },
  ],
  ['GET', (w) => `workspaces/${w.id}/connections`],
  [
    'POST',
    (w) => `workspaces/${w.id}/connections/start`,
    { provider: 'gmail' },
  ],
  [
    'PATCH',
    (w) => `workspaces/${w.id}/connections/${w.connectionId}`,
    { label: 'renamed' },
  ],
  ['DELETE', (w) => `workspaces/${w.id}/connections/${w.connectionId}`],
  ['GET', (w) => `workspaces/${w.id}/members`],
  ['POST', (w) => `workspaces/${w.id}/invites`, { email: 'Someone@X.test' }],
  ['DELETE', (w) => `workspaces/${w.id}/invites/${w.inviteId}`],
  ['DELETE', (w) => `workspaces/${w.id}/members/${w.otherUserId}`],
  ['DELETE', (w) => `workspaces/${w.id}/oauth-apps/google`],
  ['GET', (w) => `workspaces/${w.id}/executions`],
  ['GET', (w) => `workspaces/${w.id}/usage?by=day`],
];

test('a member of A gets 404 workspace_not_found on every route of B or of a missing workspace, changing nothing, and succeeds on A', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a, b } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const before = {
    members: await store.listMembers(b.id),
    invites: await store.listInvites(b.id),
    keys: await store.listApiKeys(b.id),
    audit: (await store.listAuditEvents({ workspaceId: b.id })).length,
  };

  for (const target of [b, { ...b, id: 'no-such-workspace' }]) {
    for (const [method, path, body] of ROUTES) {
      const response = await call(method, path(target), { cookie, body });
      assert.equal(response.status, 404, `${method} ${path(target)}`);
      assert.equal(
        (await response.json()).error,
        'workspace_not_found',
        `${method} ${path(target)}`,
      );
    }
  }
  assert.deepEqual(await store.listMembers(b.id), before.members);
  assert.deepEqual(await store.listInvites(b.id), before.invites);
  assert.deepEqual(await store.listApiKeys(b.id), before.keys);
  assert.equal(
    (await store.listAuditEvents({ workspaceId: b.id })).length,
    before.audit,
  );
  assert.equal((await store.listConnections(b.id)).length, 1);

  for (const [method, path, body] of ROUTES) {
    const response = await call(method, path(a), { cookie, body });
    assert.equal(
      response.status,
      200,
      `${method} ${path(a)}: ${await response.clone().text()}`,
    );
  }
});

test("a member lists only its own workspace's executions; the workspace query is ignored and pages follow the cursor", async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a, b } = await seed(store);
  const record = (workspaceId, toolId, startedAt, over = {}) =>
    store.recordExecution({
      principal: 'workspace',
      workspaceId,
      toolId,
      outcome: 'success',
      httpStatus: 200,
      providerAttempts: 1,
      durationMs: 5,
      startedAt,
      ...over,
    });
  await record(a.id, 'kakao_search.search_places', '2026-12-01T00:00:00.000Z');
  await record(a.id, 'gmail.search_messages', '2026-12-02T00:00:00.000Z', {
    outcome: 'error',
    errorCode: 'provider_error',
    httpStatus: 502,
  });
  await record(b.id, 'dart.list_disclosures', '2026-12-03T00:00:00.000Z');
  await store.recordExecution({
    principal: 'operator',
    toolId: 'dart.get_company',
    outcome: 'success',
    httpStatus: 200,
    providerAttempts: 1,
    durationMs: 5,
    startedAt: '2026-12-03T00:00:00.000Z',
  });
  const cookie = await signIn('owner@a.test');

  const all = await (
    await call('GET', `workspaces/${a.id}/executions`, { cookie })
  ).json();
  assert.deepEqual(
    all.items.map((item) => item.tool_id),
    ['gmail.search_messages', 'kakao_search.search_places'],
  );
  assert.equal(all.items[0].error_code, 'provider_error');
  assert.equal(all.next_cursor, null);
  for (const workspace of [b.id, 'operator', '']) {
    const response = await call(
      'GET',
      `workspaces/${a.id}/executions?workspace=${workspace}`,
      { cookie },
    );
    assert.deepEqual(
      (await response.json()).items.map((item) => item.workspace_id),
      [a.id, a.id],
      workspace,
    );
  }
  const first = await (
    await call('GET', `workspaces/${a.id}/executions?limit=1`, { cookie })
  ).json();
  assert.deepEqual(
    first.items.map((item) => item.tool_id),
    ['gmail.search_messages'],
  );
  const second = await (
    await call(
      'GET',
      `workspaces/${a.id}/executions?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,
      { cookie },
    )
  ).json();
  assert.deepEqual(
    second.items.map((item) => item.tool_id),
    ['kakao_search.search_places'],
  );
  assert.equal(
    (
      await (
        await call('GET', `workspaces/${a.id}/executions?limit=0`, { cookie })
      ).json()
    ).error,
    'invalid_input',
  );
  assert.equal(
    (await call('GET', `workspaces/${a.id}/executions`)).status,
    401,
  );
});

test("an execution id finds that call, whatever its age, and only in the member's own workspace", async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a, b } = await seed(store);
  const record = (id, workspaceId) =>
    store.recordExecution({
      id,
      principal: 'workspace',
      workspaceId,
      toolId: 'kakao_search.search_places',
      outcome: 'error',
      errorCode: 'provider_error',
      httpStatus: 502,
      providerAttempts: 1,
      durationMs: 5,
      startedAt: '2020-01-01T00:00:00.000Z',
    });
  await record('ex-a', a.id);
  await record('ex-b', b.id);
  const cookie = await signIn('owner@a.test');
  const found = await (
    await call('GET', `workspaces/${a.id}/executions?id=ex-a&since=24h`, {
      cookie,
    })
  ).json();
  assert.deepEqual(
    found.items.map((item) => item.id),
    ['ex-a'],
  );
  assert.deepEqual(
    (
      await (
        await call('GET', `workspaces/${a.id}/executions?id=ex-b`, { cookie })
      ).json()
    ).items,
    [],
  );
});

test('operator-only routes do not exist under /v1/dashboard', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  for (const [method, path, body] of [
    ['PUT', `workspaces/${a.id}/quota`, { monthly_call_limit: 5 }],
    ['GET', 'workspaces'],
    ['POST', 'workspaces', { name: 'x' }],
    ['GET', 'integrations'],
    ['PUT', 'oauth/providers/google', { client_id: 'x' }],
    ['POST', 'credentials/rotate'],
    ['GET', 'usage'],
    ['GET', 'audit'],
    ['GET', 'executions'],
  ]) {
    const response = await call(method, path, { cookie, body });
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.equal((await response.json()).error, 'not_found');
  }
});

test('authorize lets a member do only member actions, and workspace actions only for a confirmed workspace', () => {
  const member = {
    kind: 'member',
    actor: 'user:u1',
    userId: 'u1',
    email: 'm@x.test',
  };
  for (const action of ADMIN_ACTIONS.filter(
    (action) => !MEMBER_ACTIONS.includes(action),
  ))
    assert.throws(
      () => authorize(member, action, { workspaceId: 'w1' }),
      { code: 'forbidden' },
      action,
    );
  assert.throws(() => authorize(member, 'api_key.create'), {
    code: 'forbidden',
  });
  authorize(member, 'api_key.create', { workspaceId: 'w1' });
  authorize(member, 'provider.read');
  for (const action of ['member.read', 'member.invite', 'member.remove'])
    assert.ok(ADMIN_ACTIONS.includes(action));
});

test('the member workspace view shows quota, rate limits and allowed integrations only', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const view = await (
    await call('GET', `workspaces/${a.id}`, { cookie })
  ).json();
  assert.deepEqual(Object.keys(view).sort(), [
    'id',
    'integrations',
    'name',
    'quota',
    'rate_limits',
  ]);
  assert.deepEqual(
    view.integrations.map((entry) => entry.id),
    ['gmail'],
  );
  const providers = await (
    await call('GET', 'oauth/providers', { cookie })
  ).json();
  assert.equal(providers[0].client_id, undefined);
  assert.equal((await call('GET', 'providers', { cookie })).status, 200);
});

test('member writes are audited as user:<id>', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  assert.equal(
    (
      await call('POST', `workspaces/${a.id}/keys`, {
        cookie,
        body: { name: 'mine' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('POST', `workspaces/${a.id}/invites`, {
        cookie,
        body: { email: 'x@y.test' },
      })
    ).status,
    200,
  );
  const events = (await store.listAuditEvents({ workspaceId: a.id })).filter(
    (event) =>
      ['api_key.create', 'workspace.invite.create'].includes(event.action),
  );
  assert.equal(events.length, 2);
  for (const event of events) assert.equal(event.actor, `user:${a.user.id}`);
});

test('removing the last member is 409 last_member', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  assert.equal(
    (
      await call('DELETE', `workspaces/${a.id}/members/${a.otherUserId}`, {
        cookie,
      })
    ).status,
    200,
  );
  const last = await call('DELETE', `workspaces/${a.id}/members/${a.user.id}`, {
    cookie,
  });
  assert.equal(last.status, 409);
  assert.equal((await last.json()).error, 'last_member');
  assert.equal(
    (await call('DELETE', `workspaces/${a.id}/members/nobody`, { cookie }))
      .status,
    404,
  );
  assert.equal((await store.listMembers(a.id)).length, 1);
});

test('a user removed from every workspace gets 404 workspace_not_found', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  await store.removeMember(a.id, a.user.id);
  const response = await call('GET', `workspaces/${a.id}/keys`, { cookie });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, 'workspace_not_found');
});

test('an invite is emailed with its link, listed with the link, and its token never reaches the audit log', async (t) => {
  const { store, sent, logs, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const response = await call('POST', `workspaces/${a.id}/invites`, {
    cookie,
    body: { email: ' New.Person@X.test ', lang: 'en' },
  });
  assert.equal(response.status, 200);
  const invite = await response.json();
  assert.deepEqual(Object.keys(invite).sort(), [
    'email',
    'expires_at',
    'id',
    'name',
    'url',
  ]);
  assert.equal(invite.name, null);
  assert.equal(invite.email, 'new.person@x.test');
  assert.match(
    invite.url,
    /^https:\/\/gori\.test\/dashboard\/#\/invite\/[A-Za-z0-9_-]{43}$/,
  );
  const mail = sent.at(-1);
  assert.deepEqual(mail.To, [{ Email: 'new.person@x.test' }]);
  assert.ok(mail.Text.includes(invite.url));
  const token = invite.url.split('/').at(-1);

  const { members, invites } = await (
    await call('GET', `workspaces/${a.id}/members`, { cookie })
  ).json();
  assert.deepEqual(members.map((m) => m.email).sort(), [
    'other@a.test',
    'owner@a.test',
  ]);
  assert.deepEqual(
    invites.find((entry) => entry.id === invite.id),
    invite,
  );
  assert.ok(
    invites.every(
      (entry) =>
        Object.keys(entry).sort().join() === 'email,expires_at,id,name,url',
    ),
  );

  const audit = JSON.stringify(
    await store.listAuditEvents({ workspaceId: a.id }),
  );
  assert.ok(!audit.includes(token));
  assert.ok(!logs.some((line) => line.includes(token)));

  assert.equal(
    (
      await call('DELETE', `workspaces/${a.id}/invites/${invite.id}`, {
        cookie,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('DELETE', `workspaces/${a.id}/invites/${invite.id}`, {
        cookie,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await call('POST', `workspaces/${a.id}/invites`, {
        cookie,
        body: { email: 'not-an-email' },
      })
    ).status,
    400,
  );
});

test('with no email provider an invite link is logged in development only', async (t) => {
  for (const [GORI_ENV, logged] of [
    ['development', true],
    ['production', false],
  ]) {
    const { store, logs, call } = await setup(t, {
      GORI_PUBLIC_URL: ORIGIN,
      GORI_ENV,
    });
    const { a } = await seed(store);
    const { token } = await store.signIn('owner@a.test');
    const invite = await (
      await call('POST', `workspaces/${a.id}/invites`, {
        cookie: `__Host-gori_session=${token}`,
        body: { email: 'p@x.test' },
      })
    ).json();
    const secret = invite.url.split('/').at(-1);
    if (logged)
      assert.ok(
        logs.includes(`invite_link email=p@x.test url=${invite.url}`),
        logs.join('\n'),
      );
    else
      assert.ok(!logs.some((line) => line.includes(secret)), logs.join('\n'));
  }
});

test('a connection started from the member dashboard returns to /dashboard', async (t) => {
  const { store, call, raw, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const started = await (
    await call('POST', `workspaces/${a.id}/connections/start`, {
      cookie,
      body: { provider: 'gmail', label: 'new' },
    })
  ).json();
  const state = new URL(started.authorize_url).searchParams.get('state');
  const callback = await raw(
    'GET',
    `${ORIGIN}/v1/oauth/callback?code=c&state=${encodeURIComponent(state)}`,
  );
  assert.equal(callback.status, 302);
  assert.equal(
    callback.headers.get('location'),
    `https://gori.test/dashboard/#/workspaces/${a.id}/integrations/gmail?oauth=connected`,
  );
});

test('a signed-in member reads the tool catalog; without a session it is 401', async (t) => {
  const { store, call, signIn } = await setup(t);
  await seed(store);
  const cookie = await signIn('owner@a.test');
  const response = await call('GET', 'tools', { cookie });
  assert.equal(response.status, 200);
  const catalog = await response.json();
  assert.ok(catalog.length > 0);
  // `scope` only on a tool that needs OAuth permissions.
  assert.ok(
    catalog.every(
      (tool) =>
        Object.keys(tool)
          .filter((key) => key !== 'scope')
          .sort()
          .join() === 'description,id,inputSchema,provider,summary,title',
    ),
  );
  assert.deepEqual(
    catalog.find((tool) => tool.id === 'gmail.send_email').scope,
    ['https://www.googleapis.com/auth/gmail.send'],
  );
  assert.equal((await call('GET', 'tools')).status, 401);
});

test("routes on the member's own workspace with another workspace's resource ids are 404 and change nothing", async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a, b } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const before = {
    members: await store.listMembers(b.id),
    invites: await store.listInvites(b.id),
    keys: await store.listApiKeys(b.id),
    connections: await store.listConnections(b.id),
    credentials: await store.listProviderCredentials(b.id),
  };
  for (const [method, path, body] of [
    ['DELETE', `workspaces/${a.id}/keys/${b.keyId}`],
    [
      'PATCH',
      `workspaces/${a.id}/credentials/${b.credentialId}`,
      { label: 'stolen', secrets: { restApiKey: 'z' } },
    ],
    ['DELETE', `workspaces/${a.id}/credentials/${b.credentialId}`],
    [
      'PATCH',
      `workspaces/${a.id}/connections/${b.connectionId}`,
      { label: 'stolen' },
    ],
    ['DELETE', `workspaces/${a.id}/connections/${b.connectionId}`],
    ['DELETE', `workspaces/${a.id}/members/${b.otherUserId}`],
    ['DELETE', `workspaces/${a.id}/invites/${b.inviteId}`],
  ])
    assert.equal(
      (await call(method, path, { cookie, body })).status,
      404,
      `${method} ${path}`,
    );
  assert.deepEqual(await store.listMembers(b.id), before.members);
  assert.deepEqual(await store.listInvites(b.id), before.invites);
  assert.deepEqual(await store.listApiKeys(b.id), before.keys);
  assert.deepEqual(await store.listConnections(b.id), before.connections);
  assert.deepEqual(
    await store.listProviderCredentials(b.id),
    before.credentials,
  );
});

test('a member invites with an optional name; both lists show names, and the email greets by name', async (t) => {
  const { store, sent, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  await call('PATCH', 'me', { cookie, body: { name: 'Owner One' } });
  const response = await call('POST', `workspaces/${a.id}/invites`, {
    cookie,
    body: { email: 'n@x.test', name: ' Nia <Lee> ', lang: 'en' },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).name, 'Nia <Lee>');
  assert.match(sent.at(-1).Text, /Nia <Lee>/);
  assert.match(sent.at(-1).HTML, /Nia &lt;Lee&gt;/);
  const { members, invites } = await (
    await call('GET', `workspaces/${a.id}/members`, { cookie })
  ).json();
  assert.deepEqual(members.map((m) => [m.email, m.name]).sort(), [
    ['other@a.test', null],
    ['owner@a.test', 'Owner One'],
  ]);
  assert.equal(invites.find((i) => i.email === 'n@x.test').name, 'Nia <Lee>');
  const bad = await call('POST', `workspaces/${a.id}/invites`, {
    cookie,
    body: { email: 'o@x.test', name: 'x'.repeat(101) },
  });
  assert.deepEqual(
    [bad.status, (await bad.json()).error],
    [400, 'invalid_input'],
  );
  assert.equal(await store.hasOpenInvite('o@x.test'), false);
});
test("a member's 51st invite of the day is 429 invite_limit_reached and sends nothing", async (t) => {
  const { store, sent, call, signIn } = await setup(t);
  const { a } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const day = new Date().toISOString().slice(0, 10);
  for (let count = 0; count < 49; count += 1)
    await store.noteSignInRequest(`invite:${a.id}`, day);
  const invite = (email) =>
    call('POST', `workspaces/${a.id}/invites`, { cookie, body: { email } });
  assert.equal((await invite('fifty@x.test')).status, 200);
  const emails = sent.length;
  const refused = await invite('over@x.test');
  assert.deepEqual(
    [refused.status, (await refused.json()).error],
    [429, 'invite_limit_reached'],
  );
  assert.equal(sent.length, emails);
  assert.equal(await store.hasOpenInvite('over@x.test'), false);
});

test('a member manages custom MCP servers only where the mcp integration is enabled, and only in its own workspace', async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a, b } = await seed(store);
  const cookie = await signIn('owner@a.test');
  const add = (id) =>
    call('POST', `workspaces/${id}/mcp-servers`, {
      cookie,
      body: { name: 'Acme', url: 'https://mcp.example.com/mcp' },
    });
  const off = await add(a.id);
  assert.deepEqual(
    [off.status, (await off.json()).error],
    [403, 'integration_not_enabled'],
  );
  assert.deepEqual(
    await (
      await call('GET', `workspaces/${a.id}/mcp-servers`, { cookie })
    ).json(),
    [],
  );
  onlyPublic(['gmail', 'mcp']);
  // Enabled, the save reaches the remote server; this fake one does not answer as MCP.
  const on = await add(a.id);
  assert.deepEqual(
    [on.status, (await on.json()).error],
    [502, 'mcp_server_unavailable'],
  );
  for (const response of [
    await add(b.id),
    await call('GET', `workspaces/${b.id}/mcp-servers`, { cookie }),
  ])
    assert.equal(response.status, 404);
});

test("a member reads its own workspace's usage by day or tool, never another's", async (t) => {
  const { store, call, signIn } = await setup(t);
  const { a, b } = await seed(store);
  const record = (workspaceId, toolId, startedAt) =>
    store.recordExecution({
      principal: 'workspace',
      workspaceId,
      toolId,
      outcome: 'success',
      httpStatus: 200,
      providerAttempts: 1,
      durationMs: 5,
      startedAt,
    });
  await record(a.id, 'kakao_search.search_places', '2026-12-01T00:00:00.000Z');
  await record(a.id, 'kakao_search.search_places', '2026-12-02T00:00:00.000Z');
  await record(b.id, 'dart.list_disclosures', '2026-12-02T00:00:00.000Z');
  const cookie = await signIn('owner@a.test');
  const byTool = await (
    await call('GET', `workspaces/${a.id}/usage?by=tool&since=2026-01-01`, {
      cookie,
    })
  ).json();
  assert.deepEqual(
    byTool.map((row) => [row.key, row.count]),
    [['kakao_search.search_places', 2]],
  );
  const byDay = await (
    await call('GET', `workspaces/${a.id}/usage?by=day&since=2026-01-01`, {
      cookie,
    })
  ).json();
  assert.deepEqual(
    byDay.map((row) => row.key),
    ['2026-12-01', '2026-12-02'],
  );
  assert.equal(
    (await call('GET', `workspaces/${b.id}/usage?by=day`, { cookie })).status,
    404,
  );
  assert.equal(
    (
      await (
        await call('GET', `workspaces/${a.id}/usage?by=nope`, { cookie })
      ).json()
    ).error,
    'invalid_input',
  );
});
