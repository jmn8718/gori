import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { createAdmin } from '@gorihq/storage/admin';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { createHandler } from '../src/handler.js';

const ORIGIN = 'https://gori.test';
const MAIL = { GORI_EMAIL_PROVIDER: 'mailpit', GORI_EMAIL_FROM: 'g@gori.test' };

// A real SQLite store in a temp dir, a fake mail fetch, a captured log, and a waitUntil the test drains after each call.
async function setup(
  t,
  env = { GORI_PUBLIC_URL: ORIGIN, ...MAIL },
  { withStore = true } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-dash-'));
  const path = join(dir, 'gori.sqlite');
  const store = withStore
    ? openSqliteStore(path, {
        keyRing: await parseKeyRing(`k1:${generateKey()}`),
      })
    : undefined;
  t.after(async () => {
    await store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sent = [];
  const logs = [];
  const pending = [];
  const fetcher = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response('{}');
  };
  const handle = createHandler(env, {
    store,
    fetcher,
    log: (line) => logs.push(line),
    createAudit: (actor) => createAdmin(store, { actor }),
  });
  const call = async (
    method,
    path,
    { body, cookie, origin = ORIGIN, type = 'application/json', address } = {},
  ) => {
    const headers = {};
    if (method !== 'GET') {
      if (origin) headers.origin = origin;
      if (type) headers['content-type'] = type;
    }
    if (cookie) headers.cookie = cookie;
    const response = await handle(
      new Request(`${ORIGIN}/v1/dashboard/${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { waitUntil: (promise) => pending.push(promise), clientAddress: address },
    );
    await Promise.all(pending.splice(0));
    return response;
  };
  const exec = (sql, ...args) => {
    const side = new DatabaseSync(path);
    try {
      side.prepare(sql).run(...args);
    } finally {
      side.close();
    }
  };
  const query = (sql, ...args) => {
    const side = new DatabaseSync(path);
    try {
      return side
        .prepare(sql)
        .all(...args)
        .map((row) => ({ ...row }));
    } finally {
      side.close();
    }
  };
  const codeIn = (mail) => /\b(\d{8})\b/.exec(mail.Text)?.[1];
  // Requests a code for the email and signs in with it; returns the cookie pair.
  const signIn = async (email) => {
    const before = sent.length;
    assert.equal(
      (await call('POST', 'sign-in', { body: { email } })).status,
      202,
    );
    assert.equal(sent.length, before + 1);
    const response = await call('POST', 'sign-in/verify', {
      body: { email, code: codeIn(sent.at(-1)) },
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  };
  return { store, sent, logs, call, exec, query, codeIn, signIn };
}

test('sign-in sends a code to members and invited emails only, and always answers 202', async (t) => {
  const { store, sent, call, codeIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'member@x.test', { addedBy: 'admin-key' });
  await store.createInvite(w.id, 'invited@x.test', { invitedBy: 'admin-key' });

  const unknown = await call('POST', 'sign-in', {
    body: { email: 'nobody@x.test' },
  });
  assert.deepEqual(
    [unknown.status, await unknown.json()],
    [202, { sent: true }],
  );
  assert.equal(sent.length, 0);

  const member = await call('POST', 'sign-in', {
    body: { email: ' Member@X.test ' },
  });
  assert.deepEqual([member.status, await member.json()], [202, { sent: true }]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].To, [{ Email: 'member@x.test' }]);
  assert.match(codeIn(sent[0]), /^\d{8}$/);

  assert.equal(
    (await call('POST', 'sign-in', { body: { email: 'invited@x.test' } }))
      .status,
    202,
  );
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].To, [{ Email: 'invited@x.test' }]);
});

test('the sixth sign-in request in 15 minutes answers 202 and sends nothing', async (t) => {
  const { store, sent, call, exec } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(
      (await call('POST', 'sign-in', { body: { email: 'm@x.test' } })).status,
      202,
    );
    exec('DELETE FROM sign_in_codes'); // as if each code were used or expired
  }
  assert.equal(sent.length, 5);
});

test('a request while a live code exists answers 202 and neither sends nor replaces it', async (t) => {
  const { store, sent, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  const first = await call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  const again = await call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  assert.deepEqual(
    [first.status, again.status, await again.json()],
    [202, 202, { sent: true }],
  );
  assert.equal(sent.length, 1);
  assert.equal(
    (await store.currentSignInCode('m@x.test')).code,
    sent[0].Text.match(/\b(\d{8})\b/)[1],
  );
});

test('one client address is limited to 20 sign-in requests in 15 minutes, whatever the emails', async (t) => {
  const { store, sent, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  for (let i = 0; i < 22; i += 1)
    await store.addMember(w.id, `m${i}@x.test`, { addedBy: 'admin-key' });
  for (let i = 0; i < 22; i += 1)
    assert.equal(
      (
        await call('POST', 'sign-in', {
          body: { email: `m${i}@x.test` },
          address: '203.0.113.7',
        })
      ).status,
      202,
    );
  assert.equal(sent.length, 20);
  // Another address is not affected.
  await call('POST', 'sign-in', {
    body: { email: 'm21@x.test' },
    address: '203.0.113.8',
  });
  assert.equal(sent.length, 21);
});

test('the 21st sign-in request in a day answers 202 and sends nothing', async (t) => {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-12-04T00:00:00.000Z'),
  });
  const { store, sent, call, exec } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  // One request every 16 minutes stays under the 15-minute limit; all 21 fall on the same day.
  for (let i = 0; i < 21; i += 1) {
    assert.equal(
      (await call('POST', 'sign-in', { body: { email: 'm@x.test' } })).status,
      202,
    );
    exec('DELETE FROM sign_in_codes');
    t.mock.timers.tick(16 * 60 * 1000);
  }
  assert.equal(sent.length, 20);
});

test('a sign-in request with a control character in the email is 400 invalid_input and sends nothing', async (t) => {
  const { store, sent, call, query } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  for (const email of ['m\u0000@x.test', 'm@x.test\n']) {
    const response = await call('POST', 'sign-in', { body: { email } });
    assert.deepEqual(
      [response.status, (await response.json()).error],
      [400, 'invalid_input'],
    );
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(query('SELECT * FROM sign_in_requests'), []);
});

test('a sign-in request for an unknown email writes nothing', async (t) => {
  const { sent, call, query } = await setup(t);
  for (let i = 0; i < 3; i += 1)
    assert.equal(
      (await call('POST', 'sign-in', { body: { email: 'nobody@x.test' } }))
        .status,
      202,
    );
  assert.equal(sent.length, 0);
  assert.deepEqual(query('SELECT * FROM sign_in_requests'), []);
  assert.deepEqual(query('SELECT * FROM sign_in_codes'), []);
});

test('verify sets the __Host-gori_session cookie with exactly HttpOnly, SameSite=Lax, Path=/ and Secure', async (t) => {
  const { store, sent, call, codeIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  await call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  const response = await call('POST', 'sign-in/verify', {
    body: { email: 'M@x.test', code: codeIn(sent[0]) },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.user.email, 'm@x.test');
  assert.deepEqual(body.workspaces, [{ id: w.id, name: 'Acme' }]);
  const [pair, ...attributes] = response.headers.get('set-cookie').split('; ');
  assert.match(pair, /^__Host-gori_session=[A-Za-z0-9_-]{20,}$/);
  assert.deepEqual(attributes.sort(), [
    'HttpOnly',
    'Max-Age=2592000',
    'Path=/',
    'SameSite=Lax',
    'Secure',
  ]);
});

test('with an http public URL the cookie is gori_session and not Secure', async (t) => {
  const { store, sent, call, codeIn } = await setup(t, {
    GORI_PUBLIC_URL: 'http://localhost:8787',
    ...MAIL,
  });
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  await call('POST', 'sign-in', {
    body: { email: 'm@x.test' },
    origin: 'http://localhost:8787',
  });
  const response = await call('POST', 'sign-in/verify', {
    body: { email: 'm@x.test', code: codeIn(sent[0]) },
    origin: 'http://localhost:8787',
  });
  assert.equal(response.status, 200);
  const [pair, ...attributes] = response.headers.get('set-cookie').split('; ');
  assert.match(pair, /^gori_session=[A-Za-z0-9_-]{20,}$/);
  assert.deepEqual(attributes.sort(), [
    'HttpOnly',
    'Max-Age=2592000',
    'Path=/',
    'SameSite=Lax',
  ]);
  assert.equal((await call('GET', 'me', { cookie: pair })).status, 200);
  assert.equal(
    (await call('GET', 'me', { cookie: `__Host-${pair}` })).status,
    401,
  );
  const out = await call('POST', 'sign-out', {
    cookie: pair,
    origin: 'http://localhost:8787',
  });
  assert.match(out.headers.get('set-cookie'), /^gori_session=; /);
  assert.equal((await call('GET', 'me', { cookie: pair })).status, 401);
});

test('on https only __Host-gori_session is read, and two of them are signed out', async (t) => {
  const { store, call, signIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  const cookie = await signIn('m@x.test');
  assert.equal((await call('GET', 'me', { cookie })).status, 200);
  assert.equal(
    (await call('GET', 'me', { cookie: cookie.replace('__Host-', '') })).status,
    401,
  );
  const planted = '__Host-gori_session=planted';
  for (const both of [
    `${planted}; ${cookie}`,
    `${cookie}; ${planted}`,
    `${cookie}; ${cookie}`,
  ]) {
    const response = await call('GET', 'me', { cookie: both });
    assert.deepEqual(
      [response.status, await response.json()],
      [401, { error: 'unauthorized' }],
    );
  }
});

test('a wrong code is invalid_code, and after 5 wrong tries the right code is too', async (t) => {
  const { store, sent, call, codeIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  await call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  const code = codeIn(sent[0]);
  const wrong = code === '00000000' ? '11111111' : '00000000';
  for (let i = 0; i < 5; i += 1) {
    const response = await call('POST', 'sign-in/verify', {
      body: { email: 'm@x.test', code: wrong },
    });
    assert.deepEqual(
      [response.status, await response.json()],
      [400, { error: 'invalid_code' }],
    );
  }
  const response = await call('POST', 'sign-in/verify', {
    body: { email: 'm@x.test', code },
  });
  assert.deepEqual(
    [response.status, await response.json()],
    [400, { error: 'invalid_code' }],
  );
  assert.equal(response.headers.get('set-cookie'), null);
});

test('me lists the workspaces; after sign-out me is 401', async (t) => {
  const { store, call, signIn } = await setup(t);
  const a = await store.createWorkspace('Acme');
  const b = await store.createWorkspace('Beta');
  await store.createWorkspace('Other');
  await store.addMember(a.id, 'm@x.test', { addedBy: 'admin-key' });
  await store.addMember(b.id, 'm@x.test', { addedBy: 'admin-key' });
  const cookie = await signIn('m@x.test');
  const me = await call('GET', 'me', { cookie });
  assert.equal(me.status, 200);
  const body = await me.json();
  assert.equal(body.user.email, 'm@x.test');
  assert.deepEqual(body.workspaces, [
    { id: a.id, name: 'Acme' },
    { id: b.id, name: 'Beta' },
  ]);

  const out = await call('POST', 'sign-out', { cookie });
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /^__Host-gori_session=; /);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  const after = await call('GET', 'me', { cookie });
  assert.deepEqual(
    [after.status, await after.json()],
    [401, { error: 'unauthorized' }],
  );
  assert.equal((await call('GET', 'me')).status, 401);
  assert.equal(
    (await call('GET', 'me', { cookie: '__Host-gori_session=forged' })).status,
    401,
  );
});

test('an expired session cookie is 401', async (t) => {
  const { store, call, exec, signIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  const cookie = await signIn('m@x.test');
  exec(
    'UPDATE user_sessions SET last_seen_at = ?',
    new Date(Date.now() - 15 * 86400000).toISOString(),
  );
  assert.equal((await call('GET', 'me', { cookie })).status, 401);
});

test('a user removed from every workspace sees no workspaces, and a later sign-in sends nothing unless invited', async (t) => {
  const { store, sent, call, signIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  const { user } = await store.addMember(w.id, 'm@x.test', {
    addedBy: 'admin-key',
  });
  const cookie = await signIn('m@x.test');
  await store.removeMember(w.id, user.id);
  assert.deepEqual(
    (await (await call('GET', 'me', { cookie })).json()).workspaces,
    [],
  );
  const before = sent.length;
  await call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  assert.equal(sent.length, before);
  await store.createInvite(w.id, 'm@x.test', { invitedBy: 'admin-key' });
  await call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  assert.equal(sent.length, before + 1);
});

test('writes need the public origin and a JSON content type', async (t) => {
  const { sent, call } = await setup(t);
  for (const origin of [null, 'https://evil.test', 'https://gori.test:444']) {
    const response = await call('POST', 'sign-in', {
      body: { email: 'm@x.test' },
      origin,
    });
    assert.deepEqual(
      [response.status, await response.json()],
      [403, { error: 'forbidden' }],
    );
  }
  for (const type of [null, 'text/plain']) {
    const response = await call('POST', 'sign-in', {
      body: { email: 'm@x.test' },
      type,
    });
    assert.deepEqual(
      [response.status, await response.json()],
      [415, { error: 'unsupported_media_type' }],
    );
  }
  assert.equal(
    (await call('POST', 'sign-out', { origin: 'https://evil.test' })).status,
    403,
  );
  assert.equal(
    (await call('POST', 'sign-in', { body: { email: 'not-an-email' } })).status,
    400,
  );
  assert.equal(sent.length, 0);
});

test('invites: read and accept with the invited email', async (t) => {
  const { store, call, signIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  const invite = await store.createInvite(w.id, 'new@x.test', {
    invitedBy: 'admin-key',
  });
  assert.equal((await call('GET', `invites/${invite.token}`)).status, 401);
  assert.equal(
    (await call('POST', `invites/${invite.token}/accept`)).status,
    401,
  );

  const cookie = await signIn('new@x.test');
  const read = await call('GET', `invites/${invite.token}`, { cookie });
  assert.deepEqual(
    [read.status, await read.json()],
    [200, { workspace: { id: w.id, name: 'Acme' }, email: 'new@x.test' }],
  );
  const accepted = await call('POST', `invites/${invite.token}/accept`, {
    cookie,
  });
  assert.deepEqual(
    [accepted.status, await accepted.json()],
    [200, { workspace: { id: w.id, name: 'Acme' } }],
  );
  assert.deepEqual(
    (await (await call('GET', 'me', { cookie })).json()).workspaces,
    [{ id: w.id, name: 'Acme' }],
  );
  // Used now.
  const again = await call('POST', `invites/${invite.token}/accept`, {
    cookie,
  });
  assert.deepEqual(
    [again.status, await again.json()],
    [404, { error: 'invite_not_found' }],
  );
  const events = await store.listAuditEvents({});
  assert.ok(JSON.stringify(events).includes('workspace.invite.accept'));
  assert.ok(!JSON.stringify(events).includes(invite.token));
});

test('invites: another signed-in email is 403, revoked and expired tokens are 404', async (t) => {
  const { store, call, exec, signIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'other@x.test', { addedBy: 'admin-key' });
  const cookie = await signIn('other@x.test');
  const invite = await store.createInvite(w.id, 'new@x.test', {
    invitedBy: 'admin-key',
  });
  for (const [method, path] of [
    ['GET', `invites/${invite.token}`],
    ['POST', `invites/${invite.token}/accept`],
  ]) {
    const response = await call(method, path, { cookie });
    assert.deepEqual(
      [response.status, await response.json()],
      [403, { error: 'invite_email_mismatch' }],
    );
  }
  await store.revokeInvite(w.id, invite.id);
  const expired = await store.createInvite(w.id, 'other2@x.test', {
    invitedBy: 'admin-key',
  });
  exec(
    'UPDATE workspace_invites SET expires_at = ? WHERE id = ?',
    new Date(Date.now() - 1000).toISOString(),
    expired.id,
  );
  for (const token of [invite.token, expired.token, 'unknown']) {
    for (const [method, path] of [
      ['GET', `invites/${token}`],
      ['POST', `invites/${token}/accept`],
    ]) {
      const response = await call(method, path, { cookie });
      assert.deepEqual(
        [response.status, await response.json()],
        [404, { error: 'invite_not_found' }],
      );
    }
  }
});

test('development with no provider logs the code; production logs nothing with it', async (t) => {
  const dev = await setup(t, {
    GORI_PUBLIC_URL: ORIGIN,
    GORI_ENV: 'development',
  });
  const w = await dev.store.createWorkspace('Acme');
  await dev.store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  await dev.call('POST', 'sign-in', { body: { email: 'm@x.test' } });
  const { code } = await dev.store.currentSignInCode('m@x.test');
  assert.deepEqual(dev.logs, [`sign_in_code email=m@x.test code=${code}`]);

  const prod = await setup(t, {
    GORI_PUBLIC_URL: ORIGIN,
    GORI_ENV: 'production',
  });
  const w2 = await prod.store.createWorkspace('Acme');
  await prod.store.addMember(w2.id, 'm@x.test', { addedBy: 'admin-key' });
  assert.equal(
    (await prod.call('POST', 'sign-in', { body: { email: 'm@x.test' } }))
      .status,
    202,
  );
  const current = await prod.store.currentSignInCode('m@x.test');
  assert.ok(prod.logs.every((line) => !line.includes(current.code)));
  assert.equal(prod.sent.length, 0);
});

test('a failed send logs one safe line and still answers 202', async (t) => {
  const { store, logs } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  // A second handler on the same store, with a failing mail fetch.
  const failing = createHandler(
    { GORI_PUBLIC_URL: ORIGIN, ...MAIL },
    {
      store,
      fetcher: async () => new Response('m@x.test', { status: 500 }),
      log: (line) => logs.push(line),
    },
  );
  const pending = [];
  const response = await failing(
    new Request(`${ORIGIN}/v1/dashboard/sign-in`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: '{"email":"m@x.test"}',
    }),
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);
  assert.equal(response.status, 202);
  assert.deepEqual(logs, ['email_failed provider=mailpit status=500']);
  // The undelivered code is gone, so the next request can issue and send a new one.
  assert.equal(await store.currentSignInCode('m@x.test'), null);
});

test('two simultaneous sign-in requests create one code and send one email', async (t) => {
  const { store, sent, call } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  const both = await Promise.all([
    call('POST', 'sign-in', { body: { email: 'm@x.test' } }),
    call('POST', 'sign-in', { body: { email: 'm@x.test' } }),
  ]);
  assert.deepEqual(
    both.map((r) => r.status),
    [202, 202],
  );
  assert.equal(sent.length, 1);
  assert.equal(
    (await store.currentSignInCode('m@x.test')).code,
    sent[0].Text.match(/\b(\d{8})\b/)[1],
  );
});

test('without GORI_PUBLIC_URL or without a store, /v1/dashboard/me is 404', async (t) => {
  for (const [env, options] of [
    [{ ...MAIL }, {}],
    [{ GORI_PUBLIC_URL: ORIGIN, ...MAIL }, { withStore: false }],
  ]) {
    const { call } = await setup(t, env, options);
    const response = await call('GET', 'me');
    assert.deepEqual(
      [response.status, await response.json()],
      [404, { error: 'not_found' }],
    );
  }
});

test('unknown dashboard paths are 404 and a wrong method is 405', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('GET', 'nope')).status, 404);
  assert.equal((await call('GET', 'sign-in')).status, 405);
});

test('PATCH me sets, trims and clears the name; GET me shows it; bad names are 400 and change nothing', async (t) => {
  const { store, call, signIn } = await setup(t);
  const w = await store.createWorkspace('Acme');
  await store.addMember(w.id, 'm@x.test', { addedBy: 'admin-key' });
  const cookie = await signIn('m@x.test');
  assert.equal(
    (await (await call('GET', 'me', { cookie })).json()).user.name,
    null,
  );

  const set = await call('PATCH', 'me', {
    cookie,
    body: { name: '  Mia Park ' },
  });
  assert.equal(set.status, 200);
  const user = await set.json();
  assert.deepEqual(user, { id: user.id, email: 'm@x.test', name: 'Mia Park' });
  assert.deepEqual(
    (await (await call('GET', 'me', { cookie })).json()).user,
    user,
  );
  const events = (await store.listAuditEvents({})).filter(
    (e) => e.action === 'user.name.set',
  );
  assert.deepEqual(
    events.map((e) => [e.actor, e.target_id, e.details]),
    [[`user:${user.id}`, user.id, { name: 'Mia Park' }]],
  );

  for (const name of ['x'.repeat(101), 'a\u0000b', 'line\n', 7, undefined]) {
    const bad = await call('PATCH', 'me', {
      cookie,
      body: name === undefined ? {} : { name },
    });
    assert.deepEqual(
      [bad.status, (await bad.json()).error],
      [400, 'invalid_input'],
    );
  }
  assert.equal((await store.findUser('m@x.test')).name, 'Mia Park');

  for (const name of ['', null]) {
    await call('PATCH', 'me', { cookie, body: { name: 'Again' } });
    const cleared = await call('PATCH', 'me', { cookie, body: { name } });
    assert.deepEqual(
      [cleared.status, (await cleared.json()).name],
      [200, null],
    );
  }
  assert.equal(
    (
      await call('PATCH', 'me', {
        cookie,
        body: { name: 'X' },
        origin: 'https://evil.test',
      })
    ).status,
    403,
  );
  assert.equal(
    (await call('PATCH', 'me', { body: { name: 'X' } })).status,
    401,
  );
});
