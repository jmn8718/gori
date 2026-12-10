import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { generateKey, parseKeyRing } from '../src/crypto.js';
import { d1Binding } from './d1-double.js';

function d1Fixture({ keyRing } = {}) {
  const binding = d1Binding();
  const { db } = binding;
  return {
    store: createD1Store(binding, { keyRing }),
    exec: (sql, ...args) => db.prepare(sql).run(...args),
    query: (sql, ...args) =>
      db
        .prepare(sql)
        .all(...args)
        .map((row) => ({ ...row })),
    reopen: async (ring) => createD1Store(binding, { keyRing: ring }),
    cleanup: () => db.close(),
  };
}
function sqliteFixture({ keyRing } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-members-'));
  const path = join(dir, 'gori.sqlite');
  let store = openSqliteStore(path, { keyRing });
  return {
    get store() {
      return store;
    },
    exec: (sql, ...args) => {
      const side = new DatabaseSync(path);
      try {
        side.exec('PRAGMA foreign_keys = ON');
        side.prepare(sql).run(...args);
      } finally {
        side.close();
      }
    },
    query: (sql, ...args) => {
      const side = new DatabaseSync(path);
      try {
        return side
          .prepare(sql)
          .all(...args)
          .map((row) => ({ ...row }));
      } finally {
        side.close();
      }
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
import { createAdmin } from '../src/admin.js';
const ring = async () => parseKeyRing(`k1:${generateKey()}`);
const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  test(`${name}: members are idempotent and emails are normalised`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      const first = await store.addMember(w.id, ' A@X.com ', {
        addedBy: 'admin-key',
      });
      assert.equal(first.created, true);
      assert.equal(first.user.email, 'a@x.com');
      const second = await store.addMember(w.id, 'a@x.com', {
        addedBy: 'admin-key',
      });
      assert.deepEqual(
        [second.created, second.user.id],
        [false, first.user.id],
      );
      const members = await store.listMembers(w.id);
      assert.equal(members.length, 1);
      assert.deepEqual(
        [
          members[0].email,
          members[0].role,
          members[0].added_by,
          members[0].last_sign_in_at,
        ],
        ['a@x.com', 'admin', 'admin-key', null],
      );
      assert.deepEqual(await store.findUser(' A@x.com'), first.user);
      assert.equal(await store.findUser('none@x.com'), null);
      assert.equal(await store.isMember(w.id, first.user.id), true);
      assert.deepEqual(await store.listUserWorkspaces(first.user.id), [
        { id: w.id, name: 'Acme' },
      ]);
      assert.equal(await store.removeMember(w.id, first.user.id), true);
      assert.equal(await store.removeMember(w.id, first.user.id), false);
      assert.equal(await store.isMember(w.id, first.user.id), false);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: inviting again leaves only the newer invite, and accepting joins once`, async () => {
    const { store, exec, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      const old = await store.createInvite(w.id, 'B@x.com', {
        invitedBy: 'admin-key',
      });
      assert.equal(await store.hasOpenInvite(' b@x.com'), true);
      assert.equal(await store.hasOpenInvite('c@x.com'), false);
      const fresh = await store.createInvite(w.id, 'b@x.com', {
        invitedBy: 'admin-key',
      });
      assert.match(fresh.token, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(await store.findInvite(old.token), null);
      assert.deepEqual(await store.findInvite(fresh.token), {
        id: fresh.id,
        workspace_id: w.id,
        workspace_name: 'Acme',
        email: 'b@x.com',
        expires_at: fresh.expires_at,
      });
      const listed = await store.listInvites(w.id);
      assert.deepEqual(
        listed.map((i) => [i.id, i.token, i.email, i.invited_by]),
        [[fresh.id, fresh.token, 'b@x.com', 'admin-key']],
      );
      const { user: other } = await store.addMember(w.id, 'other@x.com', {
        addedBy: 'admin-key',
      });
      assert.equal(
        await store.acceptInvite(fresh.token, other.id),
        null,
        'another user cannot accept',
      );
      assert.equal(
        await store.acceptInvite(fresh.token, 'no-such-user'),
        null,
        'an unknown user cannot accept',
      );
      await assert.rejects(
        () => store.acceptInvite(fresh.token, undefined),
        TypeError,
      );
      assert.ok(
        await store.findInvite(fresh.token),
        'failed accepts leave the invite open',
      );
      const { user } = await store.addMember(w.id, 'b@x.com', {
        addedBy: 'admin-key',
      });
      await store.removeMember(w.id, user.id);
      assert.deepEqual(await store.acceptInvite(fresh.token, user.id), {
        workspace_id: w.id,
      });
      assert.equal(await store.isMember(w.id, user.id), true);
      assert.equal(await store.acceptInvite(fresh.token, user.id), null);
      assert.equal(await store.findInvite(fresh.token), null);
      assert.equal(await store.hasOpenInvite('b@x.com'), false);

      const { user: eu } = await store.addMember(w.id, 'e@x.com', {
        addedBy: 'admin-key',
      });
      const expired = await store.createInvite(w.id, 'e@x.com', {
        invitedBy: 'admin-key',
      });
      await exec(
        'UPDATE workspace_invites SET expires_at = ? WHERE id = ?',
        ago(1),
        expired.id,
      );
      assert.equal(await store.acceptInvite(expired.token, eu.id), null);
      assert.equal(await store.findInvite(expired.token), null);
      assert.deepEqual(await store.listInvites(w.id), []);

      const reinvite = await store.createInvite(w.id, 'e@x.com', {
        invitedBy: 'admin-key',
      });
      assert.deepEqual(
        (await store.listInvites(w.id)).map((i) => i.id),
        [reinvite.id],
        'an expired open invite does not block a new one',
      );
      await assert.rejects(
        async () =>
          exec(
            `INSERT INTO workspace_invites (id, workspace_id, email, token_hash, key_id, token_ciphertext, invited_by, created_at, expires_at)
        VALUES ('dup', ?, 'e@x.com', 'h', 'k1', 'c', 'x', 'now', 'later')`,
            w.id,
          ),
        'a second open invite for the pair is rejected',
      );
      const { user: lu } = await store.signIn('l@x.com');
      const late = await store.createInvite(w.id, 'l@x.com', {
        invitedBy: 'admin-key',
      });
      await exec(
        'UPDATE workspace_invites SET revoked_at = ? WHERE id = ?',
        new Date().toISOString(),
        late.id,
      );
      assert.equal(await store.acceptInvite(late.token, lu.id), null);
      assert.equal(
        await store.isMember(w.id, lu.id),
        false,
        'a revoked invite adds nobody',
      );
      const { user: ru } = await store.addMember(w.id, 'r@x.com', {
        addedBy: 'admin-key',
      });
      const revoked = await store.createInvite(w.id, 'r@x.com', {
        invitedBy: 'admin-key',
      });
      assert.equal(await store.revokeInvite(w.id, revoked.id), true);
      assert.equal(await store.revokeInvite(w.id, revoked.id), false);
      assert.equal(await store.acceptInvite(revoked.token, ru.id), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a sign-in code works once, expires with attempts and is replaced by a new one`, async () => {
    const { store, exec, cleanup } = open({ keyRing: await ring() });
    try {
      const { code, expires_at } =
        await store.createSignInCodeIfNone(' A@x.com ');
      assert.match(code, /^\d{8}$/);
      assert.ok(expires_at > new Date().toISOString());
      assert.deepEqual((await store.currentSignInCode('a@x.com')).code, code);
      // No hash of the code is stored or used: a hash of 8 digits could be reversed by anyone who reads the table.
      await exec("UPDATE sign_in_codes SET code_hash = 'unused'");
      assert.equal(await store.verifySignInCode('a@x.com', '00000000'), false);
      // A code sealed with a key that has left the ring is a wrong code, not a throw.
      await exec("UPDATE sign_in_codes SET key_id = 'gone'");
      assert.equal(await store.verifySignInCode('a@x.com', code), false);
      await exec("UPDATE sign_in_codes SET key_id = 'k1'");
      assert.equal(await store.verifySignInCode('a@x.com', code), true);
      assert.equal(await store.verifySignInCode('a@x.com', code), false);
      assert.equal(await store.currentSignInCode('a@x.com'), null);

      const second = await store.createSignInCodeIfNone('a@x.com');
      for (let n = 0; n < 5; n += 1)
        assert.equal(
          await store.verifySignInCode(
            'a@x.com',
            second.code === '00000000' ? '11111111' : '00000000',
          ),
          false,
        );
      assert.equal(
        await store.verifySignInCode('a@x.com', second.code),
        false,
        'five wrong attempts lock the code',
      );

      const b = await store.createSignInCodeIfNone('a@x.com');
      assert.ok(b, 'a locked code is replaced');
      assert.equal((await store.currentSignInCode('a@x.com')).code, b.code);
      await exec('UPDATE sign_in_codes SET expires_at = ?', ago(1));
      assert.equal(await store.verifySignInCode('a@x.com', b.code), false);
      assert.equal(await store.currentSignInCode('a@x.com'), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: createSignInCodeIfNone keeps a usable code and discardSignInCode removes only that code`, async () => {
    const { store, exec, cleanup } = open({ keyRing: await ring() });
    try {
      const first = await store.createSignInCodeIfNone('a@x.com');
      assert.match(first.code, /^\d{8}$/);
      assert.equal(await store.createSignInCodeIfNone('a@x.com'), null);
      assert.equal((await store.currentSignInCode('a@x.com')).code, first.code);

      await exec('UPDATE sign_in_codes SET expires_at = ?', ago(1));
      const second = await store.createSignInCodeIfNone('a@x.com');
      assert.ok(second);
      assert.equal(
        (await store.currentSignInCode('a@x.com')).code,
        second.code,
      );

      await store.discardSignInCode('a@x.com', first.code);
      assert.equal(
        (await store.currentSignInCode('a@x.com')).code,
        second.code,
      );
      await store.discardSignInCode('a@x.com', second.code);
      assert.equal(await store.currentSignInCode('a@x.com'), null);

      // A code locked by wrong attempts is not usable either.
      const locked = await store.createSignInCodeIfNone('a@x.com');
      for (let n = 0; n < 5; n += 1)
        await store.verifySignInCode('a@x.com', 'wrong');
      assert.equal(await store.currentSignInCode('a@x.com'), null);
      assert.ok(await store.createSignInCodeIfNone('a@x.com'));
      assert.notEqual(locked, null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: sign-in requests count per window`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      // Windows within the last day: older ones are pruned on every call, so fixed dates would expire with the calendar.
      const w1 = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const w2 = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      assert.deepEqual(
        [
          await store.noteSignInRequest('A@x.com', w1),
          await store.noteSignInRequest(' a@x.com', w1),
          await store.noteSignInRequest('a@x.com', w1),
        ],
        [1, 2, 3],
      );
      assert.equal(await store.noteSignInRequest('a@x.com', w2), 1);
      assert.equal(await store.noteSignInRequest('b@x.com', w1), 1);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a code locked by five wrong attempts is not shown`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const { code } = await store.createSignInCodeIfNone('a@x.com');
      for (let n = 0; n < 5; n += 1)
        await store.verifySignInCode(
          'a@x.com',
          code === '00000000' ? '11111111' : '00000000',
        );
      assert.equal(await store.currentSignInCode('a@x.com'), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: expired request windows, codes and sessions are pruned on a later write`, async () => {
    const { store, exec, query, cleanup } = open({ keyRing: await ring() });
    try {
      await store.noteSignInRequest('old@x.com', ago(2));
      await store.createSignInCodeIfNone('old@x.com');
      await exec('UPDATE sign_in_codes SET expires_at = ?', ago(1));
      const stale = await store.signIn('old@x.com');
      await exec('UPDATE user_sessions SET expires_at = ?', ago(1));
      await store.noteSignInRequest('new@x.com', new Date().toISOString());
      await store.createSignInCodeIfNone('new@x.com');
      const fresh = await store.signIn('new@x.com');
      assert.deepEqual(query('SELECT email FROM sign_in_requests'), [
        { email: 'new@x.com' },
      ]);
      assert.deepEqual(query('SELECT email FROM sign_in_codes'), [
        { email: 'new@x.com' },
      ]);
      assert.equal(await store.getSession(stale.token), null);
      assert.deepEqual(query('SELECT user_id FROM user_sessions'), [
        { user_id: fresh.user.id },
      ]);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: sessions resolve, expire by idle time and by age, and can be deleted`, async () => {
    const { store, exec, cleanup } = open({ keyRing: await ring() });
    try {
      const signed = await store.signIn('S@x.com');
      assert.equal(signed.user.email, 's@x.com');
      assert.ok(signed.expires_at > new Date().toISOString());
      assert.equal((await store.signIn('s@x.com')).user.id, signed.user.id);
      const got = await store.getSession(signed.token);
      assert.equal(got.user.id, signed.user.id);
      assert.ok(got.session_id);
      await store.deleteSession(signed.token);
      assert.equal(await store.getSession(signed.token), null);
      assert.equal(await store.getSession('nope'), null);

      const idle = await store.signIn('s@x.com');
      await exec(
        'UPDATE user_sessions SET last_seen_at = ? WHERE id = ?',
        ago(15),
        (await store.getSession(idle.token)).session_id,
      );
      assert.equal(await store.getSession(idle.token), null);
      const old = await store.signIn('s@x.com');
      await exec(
        'UPDATE user_sessions SET created_at = ? WHERE id = ?',
        ago(31),
        (await store.getSession(old.token)).session_id,
      );
      assert.equal(await store.getSession(old.token), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: signing in records last_sign_in_at on the member`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      await store.addMember(w.id, 'a@x.com', { addedBy: 'admin-key' });
      await store.signIn('a@x.com');
      assert.ok((await store.listMembers(w.id))[0].last_sign_in_at);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: rotation keeps codes and invite tokens readable and reports unreadable ones`, async () => {
    const k0 = `k0:${generateKey()}`;
    const k1 = `k1:${generateKey()}`;
    const fx = open({ keyRing: await parseKeyRing(k0) });
    try {
      const w = await fx.store.createWorkspace('Acme');
      const { code } = await fx.store.createSignInCodeIfNone('a@x.com');
      const invite = await fx.store.createInvite(w.id, 'b@x.com', {
        invitedBy: 'admin-key',
      });
      const withK1 = await fx.reopen(await parseKeyRing(`${k1},${k0}`));
      assert.deepEqual(await withK1.rotateCredentials(), {
        rotated: 2,
        failed: [],
      });
      assert.equal((await withK1.currentSignInCode('a@x.com')).code, code);
      assert.equal((await withK1.listInvites(w.id))[0].token, invite.token);
      await withK1.createSignInCodeIfNone('c@x.com');
      const only1 = await fx.reopen(await parseKeyRing(k1));
      assert.equal((await only1.currentSignInCode('c@x.com')).code.length, 8);
      const lost = await fx.reopen(
        await parseKeyRing(`k2:${generateKey()},${k1}`),
      );
      await fx.exec(
        "UPDATE sign_in_codes SET key_id = 'k0' WHERE email = 'c@x.com'",
      );
      const report = await lost.rotateCredentials();
      assert.equal(report.rotated, 2);
      assert.deepEqual(
        report.failed.map((f) => f.kind),
        ['sign_in_code'],
      );
    } finally {
      await fx.cleanup();
    }
  });

  test(`${name}: deleting a workspace removes its members and invites`, async () => {
    const { store, exec, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      const { user } = await store.addMember(w.id, 'a@x.com', {
        addedBy: 'admin-key',
      });
      await store.createInvite(w.id, 'b@x.com', { invitedBy: 'admin-key' });
      await exec('DELETE FROM workspaces WHERE id = ?', w.id);
      assert.deepEqual(await store.listMembers(w.id), []);
      assert.deepEqual(await store.listInvites(w.id), []);
      assert.deepEqual(await store.listUserWorkspaces(user.id), []);
      assert.deepEqual(await store.findUser('a@x.com'), user);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: a user name is set, cleared and never overwritten by an add or an invite`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const w = await store.createWorkspace('Acme');
      const added = await store.addMember(w.id, 'a@x.com', {
        addedBy: 'admin-key',
        name: 'Ana',
      });
      assert.deepEqual(added.user, {
        id: added.user.id,
        email: 'a@x.com',
        name: 'Ana',
      });
      assert.equal(
        (
          await store.addMember(w.id, 'a@x.com', {
            addedBy: 'admin-key',
            name: 'Other',
          })
        ).user.name,
        'Ana',
        'a set name is kept',
      );
      assert.deepEqual(await store.setUserName(added.user.id, '  Ana Kim  '), {
        id: added.user.id,
        email: 'a@x.com',
        name: 'Ana Kim',
      });
      assert.equal((await store.findUser('a@x.com')).name, 'Ana Kim');
      assert.deepEqual(
        (await store.listMembers(w.id)).map((m) => [m.email, m.name]),
        [['a@x.com', 'Ana Kim']],
      );
      const { token } = await store.signIn('a@x.com');
      assert.deepEqual((await store.getSession(token)).user, {
        id: added.user.id,
        email: 'a@x.com',
        name: 'Ana Kim',
      });
      assert.equal((await store.setUserName(added.user.id, '')).name, null);
      assert.equal((await store.setUserName(added.user.id, null)).name, null);
      assert.equal((await store.signIn('a@x.com')).user.name, null);
      assert.equal(await store.setUserName('no-such-user', 'X'), null);
      for (const bad of ['x'.repeat(101), 'a\nb', 'tab\there', 42])
        await assert.rejects(
          () => store.setUserName(added.user.id, bad),
          TypeError,
        );
      assert.equal(
        (
          await store.addMember(w.id, 'a@x.com', {
            addedBy: 'admin-key',
            name: 'Filled',
          })
        ).user.name,
        'Filled',
        'an add names a user who has none',
      );
      await assert.rejects(
        () =>
          store.addMember(w.id, 'z@x.com', {
            addedBy: 'admin-key',
            name: 'z'.repeat(101),
          }),
        TypeError,
      );

      const invite = await store.createInvite(w.id, 'b@x.com', {
        invitedBy: 'admin-key',
        name: ' Bo ',
      });
      assert.equal(invite.name, 'Bo');
      assert.deepEqual(
        (await store.listInvites(w.id)).map((i) => [i.email, i.name]),
        [['b@x.com', 'Bo']],
      );
      const { user: b } = await store.signIn('b@x.com');
      assert.equal(b.name, null);
      await store.acceptInvite(invite.token, b.id);
      assert.equal(
        (await store.findUser('b@x.com')).name,
        'Bo',
        'accepting names a user who has none',
      );

      const named = (await store.signIn('c@x.com')).user;
      await store.setUserName(named.id, 'Cy');
      const other = await store.createInvite(w.id, 'c@x.com', {
        invitedBy: 'admin-key',
        name: 'Not Cy',
      });
      await store.acceptInvite(other.token, named.id);
      assert.equal(
        (await store.findUser('c@x.com')).name,
        'Cy',
        'accepting keeps a set name',
      );
      assert.equal(
        (await store.createInvite(w.id, 'd@x.com', { invitedBy: 'admin-key' }))
          .name,
        null,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: audited member and invite actions never record tokens or codes`, async () => {
    const { store, cleanup } = open({ keyRing: await ring() });
    try {
      const admin = createAdmin(store, { actor: 'admin-key' });
      const w = await admin.createWorkspace('Acme');
      const added = await admin.addMember(w.id, 'A@x.com');
      assert.equal(added.created, true);
      const invite = await admin.createInvite(w.id, 'b@x.com');
      const { code } = await store.createSignInCodeIfNone('b@x.com');
      const user = (await store.signIn('b@x.com')).user;
      assert.deepEqual(await admin.acceptInvite(invite.token, user.id), {
        workspace_id: w.id,
      });
      const second = await admin.createInvite(w.id, 'c@x.com');
      assert.equal(await admin.revokeInvite(w.id, second.id), true);
      assert.equal(await admin.removeMember(w.id, added.user.id), true);
      const events = await store.listAuditEvents({ workspaceId: w.id });
      assert.deepEqual(events.map((e) => e.action).sort(), [
        'workspace.create',
        'workspace.invite.accept',
        'workspace.invite.create',
        'workspace.invite.create',
        'workspace.invite.revoke',
        'workspace.member.add',
        'workspace.member.remove',
      ]);
      const text = JSON.stringify(events);
      for (const secret of [invite.token, second.token, code])
        assert.ok(!text.includes(secret));
      assert.deepEqual(
        events.find((e) => e.action === 'workspace.member.add').details,
        { email: 'a@x.com' },
      );
      assert.deepEqual(await admin.setUserName(user.id, 'Bea'), {
        id: user.id,
        email: 'b@x.com',
        name: 'Bea',
      });
      const named = (await store.listAuditEvents({})).find(
        (e) => e.action === 'user.name.set',
      );
      assert.deepEqual(
        [named.target_id, named.details],
        [user.id, { name: 'Bea' }],
      );
    } finally {
      await cleanup();
    }
  });
}
