import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '../src/sqlite.js';
import { createD1Store } from '../src/d1.js';
import { d1Binding } from './d1-double.js';

function d1Fixture() {
  const binding = d1Binding();
  return {
    store: createD1Store(binding),
    cleanup: () => binding.db.close(),
  };
}
function sqliteFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gori-trig-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'));
  return {
    store,
    cleanup: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const iso = (ms) => new Date(ms).toISOString();
const base = (workspaceId, extra = {}) => ({
  workspaceId,
  userId: 'u1',
  triggerId: 'dart.new_disclosures',
  credentialId: 'cred-1',
  config: { corp_codes: ['00126380'] },
  intervalMinutes: 15,
  ...extra,
});

for (const [name, open] of [
  ['SQLite', sqliteFixture],
  ['D1 contract', d1Fixture],
]) {
  const fresh = async () => {
    const fx = open();
    return { ...fx, w: await fx.store.createWorkspace('Acme') };
  };

  test(`${name}: a trigger instance is created due at once, listed, and deleted`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      const made = await store.createTriggerInstance(base(w.id));
      assert.equal(made.status, 'enabled');
      assert.equal(made.cursor, null);
      assert.deepEqual(made.config, { corp_codes: ['00126380'] });
      assert.equal(made.interval_minutes, 15);
      assert.equal(made.credential_id, 'cred-1');
      assert.equal(made.connection_id, null);
      assert.ok(made.next_poll_at <= new Date().toISOString());
      const other = await store.createTriggerInstance(
        base(w.id, { userId: 'u2', credentialId: null, connectionId: 'c-1' }),
      );
      // Two rows made in the same millisecond tie on created_at, so compare the ids as a set.
      assert.deepEqual(
        (await store.listTriggerInstances(w.id)).map((row) => row.id).sort(),
        [made.id, other.id].sort(),
      );
      assert.deepEqual(
        (await store.listTriggerInstances(w.id, { userId: 'u2' })).map(
          (row) => row.id,
        ),
        [other.id],
      );
      assert.equal(await store.getTriggerInstance('other', made.id), null);
      assert.equal(await store.deleteTriggerInstance('other', made.id), false);
      assert.equal(await store.deleteTriggerInstance(w.id, made.id), true);
      assert.equal(await store.getTriggerInstance(w.id, made.id), null);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: invalid trigger instance input is refused`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      for (const extra of [
        { credentialId: null },
        { connectionId: 'c-1' },
        { config: null },
        { config: [] },
        { intervalMinutes: 0 },
        { intervalMinutes: 1.5 },
        { triggerId: '' },
        { userId: null },
      ])
        await assert.rejects(
          store.createTriggerInstance(base(w.id, extra)),
          TypeError,
        );
      assert.deepEqual(await store.listTriggerInstances(w.id), []);
    } finally {
      await cleanup();
    }
  });

  test(`${name}: disabling is reported once, and enabling takes a new baseline`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      const made = await store.createTriggerInstance(base(w.id));
      const claimNow = () =>
        store.claimDueTriggerInstances({
          nowIso: iso(Date.now() + 1000),
          untilIso: iso(Date.now() + 300000),
          limit: 5,
        });
      await claimNow();
      await store.recordTriggerPoll(made.id, {
        cursor: '20261210000123',
        nextPollAt: iso(Date.now() - 1000),
      });
      // Claimed again: the poll that is running when the instance is switched off and on.
      await claimNow();
      assert.equal(
        await store.setTriggerInstanceStatus(
          w.id,
          made.id,
          'disabled',
          'connection_expired',
        ),
        true,
      );
      assert.equal(
        await store.setTriggerInstanceStatus(w.id, made.id, 'disabled', 'x'),
        false,
      );
      const disabled = await store.getTriggerInstance(w.id, made.id);
      assert.equal(disabled.status_reason, 'connection_expired');
      assert.equal(disabled.cursor, '20261210000123');
      assert.equal(
        await store.setTriggerInstanceStatus(w.id, made.id, 'enabled'),
        true,
      );
      const enabled = await store.getTriggerInstance(w.id, made.id);
      assert.equal(enabled.status, 'enabled');
      assert.equal(enabled.status_reason, null);
      assert.equal(enabled.cursor, null);
      assert.ok(enabled.next_poll_at <= new Date().toISOString());
      // The poll that was running finishes late: its old cursor must not come back, or the next poll would fire the backlog.
      await store.recordTriggerPoll(made.id, {
        cursor: '20261210000999',
        nextPollAt: iso(Date.now() + 60000),
      });
      const after = await store.getTriggerInstance(w.id, made.id);
      assert.equal(after.cursor, null);
      assert.equal(after.next_poll_at, enabled.next_poll_at);
      // Nor once the next run has claimed it: a poll writes only under its own claim.
      const untilIso = iso(Date.now() + 300000);
      await store.claimDueTriggerInstances({
        nowIso: iso(Date.now() + 1000),
        untilIso,
        limit: 5,
      });
      await store.recordTriggerPoll(made.id, {
        cursor: '20261210000999',
        nextPollAt: iso(Date.now() + 60000),
        claimedUntil: iso(Date.now() - 1),
      });
      assert.equal(
        (await store.getTriggerInstance(w.id, made.id)).cursor,
        null,
      );
      await store.recordTriggerPoll(made.id, {
        cursor: '20261210001000',
        nextPollAt: iso(Date.now() + 60000),
        claimedUntil: untilIso,
      });
      assert.equal(
        (await store.getTriggerInstance(w.id, made.id)).cursor,
        '20261210001000',
      );
      await assert.rejects(
        store.setTriggerInstanceStatus(w.id, made.id, 'paused'),
        TypeError,
      );
    } finally {
      await cleanup();
    }
  });

  test(`${name}: due instances are claimed once, oldest first, up to the limit; a poll is recorded`, async () => {
    const { store, w, cleanup } = await fresh();
    try {
      const nowMs = Date.now() + 1000;
      const a = await store.createTriggerInstance(base(w.id));
      const b = await store.createTriggerInstance(base(w.id));
      const c = await store.createTriggerInstance(base(w.id));
      await store.setTriggerInstanceStatus(w.id, c.id, 'disabled', 'manual');
      const claim = (limit, at = nowMs) =>
        store.claimDueTriggerInstances({
          nowIso: iso(at),
          untilIso: iso(at + 300000),
          limit,
        });
      // a and b can share a due time, so which comes first is not fixed: one claim takes one, the next the other.
      const [x] = await claim(1);
      const [y, ...rest] = await claim(25);
      assert.deepEqual([x.id, y.id].sort(), [a.id, b.id].sort());
      assert.deepEqual(rest, []);
      assert.deepEqual(await claim(25), []);
      await store.recordTriggerPoll(x.id, {
        cursor: '20261210000001',
        nextPollAt: iso(nowMs),
      });
      assert.deepEqual(
        (await claim(25, nowMs + 1)).map((row) => row.id),
        [x.id],
      );
      await store.recordTriggerPoll(x.id, {
        errorCode: 'provider_error',
        nextPollAt: iso(nowMs + 900000),
      });
      const polled = await store.getTriggerInstance(w.id, x.id);
      assert.equal(polled.cursor, '20261210000001');
      assert.equal(polled.last_error_code, 'provider_error');
      assert.equal(polled.next_poll_at, iso(nowMs + 900000));
      assert.ok(polled.last_polled_at);
      assert.deepEqual(await claim(25), []);
      // y's claim lapses after five minutes; x is due again after fifteen, behind y, which has been due longer.
      assert.deepEqual(
        (await claim(25, nowMs + 300001)).map((row) => row.id),
        [y.id],
      );
      assert.deepEqual(
        (await claim(25, nowMs + 900000)).map((row) => row.id),
        [y.id, x.id],
      );
    } finally {
      await cleanup();
    }
  });
}
