import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createHandler } from '../src/handler.js';
import { tools } from '../src/tools.js';

// Member approvals (#77): writes on a workspace's saved key wait for a signed-in member on the dashboard.
const ORIGIN = 'https://gori.test';
const KEYED = 'dart.get_company';
const catalog = tools.map((tool) =>
  tool.id === KEYED ? { ...tool, access: 'write', approval: 'required' } : tool,
);
const INPUT = { corp_code: '00126380' };

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-dash-apr-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'), {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sent = [];
  const dart = [];
  const fetcher = async (url, init) => {
    if (String(url).includes('opendart')) {
      dart.push(String(url));
      return Response.json({ status: '000', corp_name: 'Acme' });
    }
    sent.push(JSON.parse(init.body));
    return new Response('{}');
  };
  const env = {
    GORI_PUBLIC_URL: ORIGIN,
    GORI_EMAIL_PROVIDER: 'mailpit',
    GORI_EMAIL_FROM: 'g@gori.test',
  };
  const handle = createHandler(env, {
    store,
    fetcher,
    catalog,
    log: () => {},
    createAudit: (actor) => createAdmin(store, { actor }),
  });
  const call = async (method, path, { body, cookie } = {}) => {
    const headers = cookie ? { cookie } : {};
    if (method !== 'GET') {
      headers.origin = ORIGIN;
      headers['content-type'] = 'application/json';
    }
    const pending = [];
    const response = await handle(
      new Request(`${ORIGIN}/v1/dashboard/${path}`, {
        method,
        headers,
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      }),
      { waitUntil: (promise) => pending.push(promise) },
    );
    await Promise.all(pending);
    return response;
  };
  const signIn = async (email) => {
    await call('POST', 'sign-in', { body: { email } });
    const code = /\b(\d{8})\b/.exec(sent.at(-1).Text)[1];
    return (
      await call('POST', 'sign-in/verify', { body: { email, code } })
    ).headers
      .get('set-cookie')
      .split(';')[0];
  };
  const ws = await store.createWorkspace('Acme');
  const other = await store.createWorkspace('Other');
  const { user } = await store.addMember(ws.id, 'me@acme.test', {
    addedBy: 'admin-key',
  });
  await store.addMember(other.id, 'stranger@other.test', {
    addedBy: 'admin-key',
  });
  const key = await store.addProviderCredentials(ws.id, 'dart', 'Main', {
    apiKey: 'dart-key',
  });
  const apiKey = await store.createApiKey(ws.id, 'agent');
  const hold = (extra = {}) =>
    store.createApproval({
      workspaceId: ws.id,
      userId: '',
      apiKeyId: apiKey.id,
      toolId: KEYED,
      connectionId: key.id,
      input: INPUT,
      idempotencyKey: `k-${crypto.randomUUID()}`,
      fingerprint: 'f',
      ttlMs: 900000,
      approver: 'members',
      ...extra,
    });
  return {
    store,
    ws,
    other,
    user,
    key,
    apiKey,
    hold,
    call,
    signIn,
    dart,
    handle,
    sent,
  };
}
const path = (ws, id = '', action = '') =>
  `workspaces/${ws.id}/approvals${id ? `/${id}` : ''}${action ? `/${action}` : ''}`;

test('lists pending member approvals, newest first, without input; owner approvals never show', async (t) => {
  const { store, ws, hold, call, signIn } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const first = await hold();
  const conn = await store.upsertConnection({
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
  await store.createApproval({
    workspaceId: ws.id,
    userId: '',
    apiKeyId: 'k',
    toolId: 'kakao.x',
    connectionId: conn.id,
    input: {},
    idempotencyKey: 'o',
    fingerprint: 'f',
    ttlMs: 900000,
  });
  const res = await call('GET', path(ws), { cookie });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(
    body.approvals.map((entry) => entry.approval_id),
    [first.id],
  );
  const [entry] = body.approvals;
  assert.deepEqual(
    [
      entry.status,
      entry.tool_id,
      entry.tool_title,
      entry.connection_label,
      entry.approver,
    ],
    ['pending', KEYED, 'OpenDART company overview', 'Main', 'members'],
  );
  assert.equal('input' in entry, false);
  assert.equal(body.next_cursor, null);
});

test('detail shows the input while pending and hides it once settled', async (t) => {
  const { ws, hold, call, signIn } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const made = await hold();
  assert.deepEqual(
    (await (await call('GET', path(ws, made.id), { cookie })).json()).input,
    INPUT,
  );
  assert.equal(
    (await call('POST', path(ws, made.id, 'deny'), { cookie })).status,
    200,
  );
  const after = await (await call('GET', path(ws, made.id), { cookie })).json();
  assert.equal(after.status, 'denied');
  assert.equal('input' in after, false);
});

test('approve runs the write once and records the member who decided', async (t) => {
  const { store, ws, user, hold, call, signIn, dart } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const made = await hold();
  const res = await call('POST', path(ws, made.id, 'approve'), { cookie });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'approved');
  assert.ok(body.execution_id);
  assert.equal(dart.length, 1);
  const row = await store.getApproval(ws.id, made.id);
  assert.deepEqual([row.status, row.decidedBy], ['approved', user.id]);
  const event = (await store.listAuditEvents({ workspaceId: ws.id })).find(
    (e) => e.action === 'approval.approved',
  );
  assert.equal(event.actor, `user:${user.id}`);
  assert.equal(event.details.decided_by, user.id);
});

test('two approvals at once run the write once', async (t) => {
  const { ws, hold, call, signIn, dart } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const made = await hold();
  const results = await Promise.all(
    [1, 2].map(() => call('POST', path(ws, made.id, 'approve'), { cookie })),
  );
  assert.deepEqual(results.map((r) => r.status).toSorted(), [200, 409]);
  assert.equal(
    (await results.find((r) => r.status === 409).json()).error,
    'approval_settled',
  );
  assert.equal(dart.length, 1);
});

test('approve after expiry answers approval_settled, calls nothing and audits the expiry once', async (t) => {
  const { store, ws, hold, call, signIn, dart } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const made = await hold({ ttlMs: -1000 });
  const res = await call('POST', path(ws, made.id, 'approve'), { cookie });
  assert.deepEqual(
    [res.status, (await res.json()).error],
    [409, 'approval_settled'],
  );
  await call('POST', path(ws, made.id, 'deny'), { cookie });
  assert.equal(dart.length, 0);
  assert.equal((await store.getApproval(ws.id, made.id)).status, 'expired');
  assert.equal(
    (await store.listAuditEvents({ workspaceId: ws.id })).filter(
      (e) => e.action === 'approval.expired',
    ).length,
    1,
  );
  assert.deepEqual(
    (await (await call('GET', path(ws), { cookie })).json()).approvals,
    [],
    'an expired approval is not pending',
  );
});

test('deny settles denied with the member and audits it', async (t) => {
  const { store, ws, user, hold, call, signIn, dart } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const made = await hold();
  const res = await call('POST', path(ws, made.id, 'deny'), { cookie });
  assert.deepEqual([res.status, (await res.json()).status], [200, 'denied']);
  assert.deepEqual(
    [(await store.getApproval(ws.id, made.id)).decidedBy, dart.length],
    [user.id, 0],
  );
  assert.equal(
    (await store.listAuditEvents({ workspaceId: ws.id })).find(
      (e) => e.action === 'approval.denied',
    ).actor,
    `user:${user.id}`,
  );
  assert.equal(
    (await call('POST', path(ws, made.id, 'approve'), { cookie })).status,
    409,
  );
});

test('a member of another workspace gets workspace_not_found; an owner approval or unknown id is approval_not_found', async (t) => {
  const { store, ws, hold, call, signIn, dart } = await setup(t);
  const made = await hold();
  const stranger = await signIn('stranger@other.test');
  for (const [method, action] of [
    ['GET', ''],
    ['POST', 'approve'],
    ['POST', 'deny'],
  ]) {
    const res = await call(method, path(ws, made.id, action), {
      cookie: stranger,
    });
    assert.deepEqual(
      [res.status, (await res.json()).error],
      [404, 'workspace_not_found'],
      action,
    );
  }
  assert.equal((await store.getApproval(ws.id, made.id)).status, 'pending');
  const cookie = await signIn('me@acme.test');
  const conn = await store.upsertConnection({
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
  const owner = await store.createApproval({
    workspaceId: ws.id,
    userId: '',
    apiKeyId: 'k',
    toolId: 'kakao.x',
    connectionId: conn.id,
    input: {},
    idempotencyKey: 'o',
    fingerprint: 'f',
    ttlMs: 900000,
  });
  for (const id of [owner.id, 'apr_nope']) {
    const res = await call('POST', path(ws, id, 'approve'), { cookie });
    assert.deepEqual(
      [res.status, (await res.json()).error],
      [404, 'approval_not_found'],
      id,
    );
  }
  assert.equal(
    (await call('GET', path(ws), {})).status,
    401,
    'no session, no approvals',
  );
  assert.equal(dart.length, 0);
});

test('the saved key was deleted before approval: failed connection_not_approvable, no provider call', async (t) => {
  const { store, ws, key, hold, call, signIn, dart } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const made = await hold();
  await store.deleteProviderCredentials(ws.id, key.id);
  await store.addProviderCredentials(ws.id, 'dart', 'Main', {
    apiKey: 'replaced',
  });
  const res = await call('POST', path(ws, made.id, 'approve'), { cookie });
  const body = await res.json();
  assert.deepEqual(
    [res.status, body.status, body.error],
    [200, 'failed', 'connection_not_approvable'],
  );
  assert.equal(dart.length, 0);
});

test('the saved key was renamed or deleted before approval: failed connection_not_approvable', async (t) => {
  const { store, ws, key, hold, call, signIn, dart } = await setup(t);
  const cookie = await signIn('me@acme.test');
  const named = await hold({ input: { ...INPUT, connection: 'Main' } });
  await store.updateProviderCredentials(ws.id, key.id, { label: 'Renamed' });
  const renamed = await (
    await call('POST', path(ws, named.id, 'approve'), { cookie })
  ).json();
  assert.deepEqual(
    [renamed.status, renamed.error],
    ['failed', 'connection_not_approvable'],
  );
  const only = await hold();
  await store.deleteProviderCredentials(ws.id, key.id);
  const deleted = await (
    await call('POST', path(ws, only.id, 'approve'), { cookie })
  ).json();
  assert.deepEqual(
    [deleted.status, deleted.error],
    ['failed', 'connection_not_approvable'],
  );
  assert.equal(dart.length, 0);
});

test('member decisions reach the workspace webhook like link decisions', async (t) => {
  const { store, ws, hold, call, signIn } = await setup(t);
  await store.putWebhookSubscription(ws.id, {
    url: 'https://hooks.example.com/',
    events: ['approval.denied', 'approval.approved'],
    secret: 'whsec_c2VjcmV0',
  });
  const cookie = await signIn('me@acme.test');
  await call('POST', path(ws, (await hold()).id, 'deny'), { cookie });
  await call('POST', path(ws, (await hold()).id, 'approve'), { cookie });
  assert.deepEqual(
    (await store.listWebhookDeliveries(ws.id))
      .map((row) => row.event_type)
      .toSorted(),
    ['approval.approved', 'approval.denied'],
  );
});

// #48: someone is told when a write waits.
test('a held write on a saved key queues approval.requested and emails every member the dashboard link', async (t) => {
  const { store, ws, apiKey, handle, sent } = await setup(t);
  await store.addMember(ws.id, 'two@acme.test', { addedBy: 'admin-key' });
  await store.putWebhookSubscription(ws.id, {
    url: 'https://hooks.example.com/',
    events: ['approval.requested'],
    secret: 'whsec_c2VjcmV0',
  });
  const events = [];
  const enqueue = store.enqueueWebhookEvent.bind(store);
  store.enqueueWebhookEvent = (event) => {
    events.push(event.payload);
    return enqueue(event);
  };
  const background = [];
  const response = await handle(
    new Request(`${ORIGIN}/v1/tools/${KEYED}/execute`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'held-1',
      },
      body: JSON.stringify({ input: INPUT }),
    }),
    { waitUntil: (promise) => background.push(promise) },
  );
  await Promise.all(background);
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.approver, 'members');
  assert.deepEqual(
    (await store.listWebhookDeliveries(ws.id)).map((row) => row.event_type),
    ['approval.requested'],
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'approval.requested');
  assert.deepEqual(events[0].data, {
    workspace_id: ws.id,
    approval_id: body.approval_id,
    tool_id: KEYED,
    user_id: '',
    status: 'pending',
    approver: 'members',
    expires_at: body.expires_at,
  });
  assert.deepEqual(sent.map((mail) => mail.To[0].Email).toSorted(), [
    'me@acme.test',
    'two@acme.test',
  ]);
  for (const mail of sent) {
    assert.ok(mail.Text.includes(body.approval_url));
    assert.ok(mail.Text.includes(KEYED));
    assert.ok(!JSON.stringify(mail).includes(INPUT.corp_code));
  }
  // A second write held while the first still waits sends its event but no more email.
  const again = await handle(
    new Request(`${ORIGIN}/v1/tools/${KEYED}/execute`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'held-2',
      },
      body: JSON.stringify({ input: INPUT }),
    }),
    { waitUntil: (promise) => background.push(promise) },
  );
  await Promise.all(background);
  assert.equal(again.status, 202);
  assert.equal(events.length, 2);
  assert.equal(sent.length, 2);
  // Once nothing older waits, the next held write is announced again.
  await store.settleApproval(ws.id, body.approval_id, {
    from: 'pending',
    to: 'denied',
  });
  await store.settleApproval(ws.id, (await again.json()).approval_id, {
    from: 'pending',
    to: 'denied',
  });
  await handle(
    new Request(`${ORIGIN}/v1/tools/${KEYED}/execute`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey.token}`,
        'content-type': 'application/json',
        'idempotency-key': 'held-3',
      },
      body: JSON.stringify({ input: INPUT }),
    }),
    { waitUntil: (promise) => background.push(promise) },
  );
  await Promise.all(background);
  assert.equal(sent.length, 4);
});
