import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStore } from '@gorihq/storage/sqlite';
import { generateKey, parseKeyRing } from '@gorihq/storage/crypto';
import { runTriggers } from '../src/triggers.js';
import { runBackgroundTasks } from '../src/background.js';
import { checkIntegrations, BUILT_IN } from '../src/catalog.js';
import { generateWebhookSecret } from '../src/webhooks.js';

const MINUTE = 60000;
// Instances are due from their creation, by the real clock, so runs happen just after it.
const NOW = Date.now() + MINUTE;
// The Korean calendar day OpenDART dates filings by, as YYYYMMDD.
const DAY = new Date(NOW + 9 * 3600000)
  .toISOString()
  .slice(0, 10)
  .replaceAll('-', '');
const iso = (ms) => new Date(ms).toISOString();

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gori-core-trig-'));
  const store = openSqliteStore(join(dir, 'gori.sqlite'), {
    keyRing: await parseKeyRing(`k1:${generateKey()}`),
  });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ws = await store.createWorkspace('Acme');
  await store.putWebhookSubscription(ws.id, {
    url: 'https://hooks.example.com/gori',
    events: ['trigger.fired', 'trigger.disabled'],
    secret: generateWebhookSecret(),
  });
  const key = await store.addProviderCredentials(ws.id, 'dart', 'Main', {
    apiKey: 'dart-key-1',
  });
  const watch = (corpCodes = ['00126380'], extra = {}) =>
    store.createTriggerInstance({
      workspaceId: ws.id,
      userId: 'u1',
      triggerId: 'dart.new_disclosures',
      credentialId: key.id,
      config: { corp_codes: corpCodes },
      intervalMinutes: 15,
      ...extra,
    });
  // The events in the outbox, oldest first, as their payloads.
  const events = async () =>
    (
      await store.claimWebhookDeliveries({
        nowIso: iso(Date.now() + 3600000),
        untilIso: iso(Date.now() + 7200000),
        limit: 100,
      })
    ).map((row) => JSON.parse(row.payload));
  return { store, ws, key, watch, events };
}
// OpenDART's list.json: `lists` maps a corp_code to its filings' rcept_no values. Records each request.
function dart(lists = {}, { status = '000', http = 200 } = {}) {
  const calls = [];
  const fetcher = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (http !== 200)
      return new Response('secret provider body', { status: http });
    const list = (lists[parsed.searchParams.get('corp_code')] ?? []).map(
      (rcept_no) => ({ rcept_no, report_nm: 'not forwarded' }),
    );
    return Response.json(
      status === '000' && list.length === 0
        ? { status: '013', message: 'no data' }
        : { status, message: 'x', list },
    );
  };
  return { calls, fetcher };
}
const run = (store, fetcher, at = NOW, extra = {}) =>
  runTriggers({ store, fetch: fetcher, now: at, log: () => {}, ...extra });

test('the first poll takes a baseline and sends nothing; later polls send each new filing once, with ids only', async (t) => {
  const { store, ws, watch, events } = await setup(t);
  const made = await watch(['00126380', '00164779']);
  const first = dart({ '00126380': [`${DAY}000100`] });
  assert.deepEqual(await run(store, first.fetcher), {
    polled: 1,
    fired: 0,
    disabled: 0,
    deferred: 0,
    failed: 0,
  });
  assert.equal(first.calls.length, 2);
  const asked = first.calls[0].searchParams;
  assert.equal(asked.get('crtfc_key'), 'dart-key-1');
  assert.equal(asked.get('bgn_de'), DAY);
  assert.equal(asked.get('end_de'), DAY);
  let row = await store.getTriggerInstance(ws.id, made.id);
  assert.equal(row.cursor, `${DAY}000100`);
  assert.equal(row.next_poll_at, iso(NOW + 15 * MINUTE));
  assert.deepEqual(await events(), []);

  // Not due yet: nothing is polled.
  assert.equal((await run(store, first.fetcher, NOW + 5 * MINUTE)).polled, 0);

  const later = dart({
    '00126380': [`${DAY}000100`, `${DAY}000300`],
    '00164779': [`${DAY}000200`],
  });
  const report = await run(store, later.fetcher, NOW + 15 * MINUTE);
  assert.equal(report.fired, 2);
  row = await store.getTriggerInstance(ws.id, made.id);
  assert.equal(row.cursor, `${DAY}000300`);
  // The outbox does not keep the order events were added in, so compare them by rcept_no.
  const sent = (await events()).sort((a, b) =>
    a.data.event.rcept_no < b.data.event.rcept_no ? -1 : 1,
  );
  assert.deepEqual(
    sent.map((event) => [event.type, event.data]),
    [
      [
        'trigger.fired',
        {
          workspace_id: ws.id,
          trigger_instance_id: made.id,
          trigger_id: 'dart.new_disclosures',
          user_id: 'u1',
          event: { rcept_no: `${DAY}000200`, corp_code: '00164779' },
        },
      ],
      [
        'trigger.fired',
        {
          workspace_id: ws.id,
          trigger_instance_id: made.id,
          trigger_id: 'dart.new_disclosures',
          user_id: 'u1',
          event: { rcept_no: `${DAY}000300`, corp_code: '00126380' },
        },
      ],
    ],
  );
  assert.doesNotMatch(JSON.stringify(sent), /not forwarded|dart-key-1/);

  // The same filings again: nothing new.
  assert.equal((await run(store, later.fetcher, NOW + 30 * MINUTE)).fired, 0);
});

test('a provider failure keeps the cursor, records a code (never the body) and retries at the next interval', async (t) => {
  const { store, ws, watch, events } = await setup(t);
  const made = await watch();
  await run(store, dart({ '00126380': [`${DAY}000100`] }).fetcher);
  for (const failing of [
    dart({}, { http: 500 }),
    dart({ '00126380': [`${DAY}000900`] }, { status: '020' }),
  ]) {
    const at = Date.parse(
      (await store.getTriggerInstance(ws.id, made.id)).next_poll_at,
    );
    const report = await run(store, failing.fetcher, at);
    assert.equal(report.failed, 1);
    const row = await store.getTriggerInstance(ws.id, made.id);
    assert.equal(row.cursor, `${DAY}000100`);
    assert.equal(row.status, 'enabled');
    assert.match(row.last_error_code, /^provider_(error|rate_limited)$/);
    assert.equal(row.next_poll_at, iso(at + 15 * MINUTE));
  }
  assert.deepEqual(await events(), []);
});

test('a failure to queue an event keeps the cursor and records a code, so the next poll sends the event', async (t) => {
  const { store, ws, watch, events } = await setup(t);
  const made = await watch();
  await run(store, dart({ '00126380': [`${DAY}000100`] }).fetcher);
  const later = dart({ '00126380': [`${DAY}000100`, `${DAY}000300`] });
  const broken = {
    ...store,
    enqueueWebhookEvent: async () => {
      throw new Error('database is down');
    },
  };
  const report = await run(broken, later.fetcher, NOW + 15 * MINUTE);
  assert.equal(report.failed, 1);
  assert.equal(report.fired, 0);
  let row = await store.getTriggerInstance(ws.id, made.id);
  assert.equal(row.cursor, `${DAY}000100`);
  assert.equal(row.last_error_code, 'webhook_enqueue_failed');
  assert.equal(row.next_poll_at, iso(NOW + 30 * MINUTE));

  assert.equal((await run(store, later.fetcher, NOW + 30 * MINUTE)).fired, 1);
  row = await store.getTriggerInstance(ws.id, made.id);
  assert.equal(row.cursor, `${DAY}000300`);
  assert.equal(row.last_error_code, null);
  assert.deepEqual(
    (await events()).map((event) => event.data.event.rcept_no),
    [`${DAY}000300`],
  );
});

test('an instance that throws is a failed poll that waits for its interval, and the instances claimed with it are still polled', async (t) => {
  const { store, ws, key, watch } = await setup(t);
  const other = await store.addProviderCredentials(ws.id, 'dart', 'Other', {
    apiKey: 'dart-key-2',
  });
  const bad = await watch();
  const good = await watch(['00164779'], { credentialId: other.id });
  const logs = [];
  const broken = {
    ...store,
    getProviderCredentials: async (workspaceId, id) => {
      if (id === key.id) throw new Error('secret detail');
      return store.getProviderCredentials(workspaceId, id);
    },
  };
  const { calls, fetcher } = dart();
  const report = await run(broken, fetcher, NOW, {
    log: (line) => logs.push(line),
  });
  assert.deepEqual([report.failed, report.polled], [1, 1]);
  assert.equal(calls.length, 1);
  assert.deepEqual(logs, [
    'trigger_instance_failed trigger=dart.new_disclosures error=Error',
  ]);
  const failed = await store.getTriggerInstance(ws.id, bad.id);
  assert.equal(failed.last_error_code, 'internal_error');
  assert.equal(failed.next_poll_at, iso(NOW + 15 * MINUTE));
  const polled = await store.getTriggerInstance(ws.id, good.id);
  assert.equal(polled.last_error_code, null);
  assert.notEqual(polled.last_polled_at, null);
});

test('a removed key disables the instance with a reason and sends trigger.disabled once', async (t) => {
  const { store, ws, key, watch, events } = await setup(t);
  const made = await watch();
  await store.deleteProviderCredentials(ws.id, key.id);
  const fetcher = dart();
  assert.equal((await run(store, fetcher.fetcher)).disabled, 1);
  assert.equal(fetcher.calls.length, 0);
  const row = await store.getTriggerInstance(ws.id, made.id);
  assert.equal(row.status, 'disabled');
  assert.equal(row.status_reason, 'connection_not_found');
  assert.equal(
    (await run(store, fetcher.fetcher, NOW + 60 * MINUTE)).disabled,
    0,
  );
  assert.deepEqual(
    (await events()).map((event) => [event.type, event.data]),
    [
      [
        'trigger.disabled',
        {
          workspace_id: ws.id,
          trigger_instance_id: made.id,
          trigger_id: 'dart.new_disclosures',
          user_id: 'u1',
          status: 'disabled',
          status_reason: 'connection_not_found',
        },
      ],
    ],
  );
});

test('an instance bound to a connection that is gone is disabled', async (t) => {
  const { store, ws, watch } = await setup(t);
  const made = await watch(undefined, {
    credentialId: null,
    connectionId: 'no-such-connection',
  });
  await run(store, dart().fetcher);
  assert.equal(
    (await store.getTriggerInstance(ws.id, made.id)).status_reason,
    'connection_not_found',
  );
});

test('an unknown trigger or a config the trigger no longer accepts disables the instance', async (t) => {
  const { store, ws, key } = await setup(t);
  const unknown = await store.createTriggerInstance({
    workspaceId: ws.id,
    triggerId: 'dart.gone',
    credentialId: key.id,
    config: {},
    intervalMinutes: 15,
  });
  const invalid = await store.createTriggerInstance({
    workspaceId: ws.id,
    triggerId: 'dart.new_disclosures',
    credentialId: key.id,
    config: { corp_codes: ['bad'] },
    intervalMinutes: 15,
  });
  assert.equal((await run(store, dart().fetcher)).disabled, 2);
  assert.equal(
    (await store.getTriggerInstance(ws.id, unknown.id)).status_reason,
    'trigger_unavailable',
  );
  assert.equal(
    (await store.getTriggerInstance(ws.id, invalid.id)).status_reason,
    'config_invalid',
  );
});

test('a run spends at most its budget of provider requests; the rest wait for a later run', async (t) => {
  const { store, watch } = await setup(t);
  const tenCompanies = Array.from({ length: 10 }, (_, i) =>
    String(10000000 + i),
  );
  for (let i = 0; i < 3; i += 1) await watch(tenCompanies);
  const fetcher = dart();
  const report = await run(store, fetcher.fetcher);
  assert.equal(report.polled, 2);
  assert.equal(report.deferred, 1);
  assert.equal(fetcher.calls.length, 20);
  // The deferred instance is polled once its claim lapses.
  const next = await run(store, fetcher.fetcher, NOW + 5 * MINUTE + 1);
  assert.equal(next.polled, 1);
});

test('the background job runs the triggers task', async (t) => {
  const { store, watch } = await setup(t);
  await watch();
  const report = await runBackgroundTasks({
    store,
    fetch: dart({ '00126380': [`${DAY}000100`] }).fetcher,
    // Read here, not NOW: the instance is due from its creation, which is after NOW when this file has run for over a minute.
    now: Date.now() + MINUTE,
    log: () => {},
  });
  assert.equal(report.triggers.polled, 1);
});

test('only built-in integrations may declare triggers, and each trigger is checked', () => {
  const trigger = {
    id: 'acme.new_things',
    config: { type: 'object' },
    parse: (config) => config,
    cost: () => 1,
    poll: async () => ({ cursor: 'x', events: [] }),
  };
  const acme = (extra) => ({
    id: 'acme',
    kind: 'platform_key',
    name: { en: 'Acme', ko: 'Acme' },
    credentials: ['apiKey'],
    tools: [
      {
        id: 'acme.get',
        access: 'read',
        title: 'Get',
        summary: 'Get.',
        description: 'Get.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        output: { type: 'object', properties: { ok: { type: 'boolean' } } },
        parse: (input) => input,
        run: async () => ({ status: 200, data: {}, providerAttempts: 1 }),
      },
    ],
    ...extra,
  });
  assert.throws(
    () => checkIntegrations([acme({ triggers: [trigger] })]),
    /internal to built-in integrations/,
  );
  checkIntegrations([acme({ triggers: [trigger], [BUILT_IN]: true })]);
  for (const bad of [
    { ...trigger, id: 'other.new_things' },
    { ...trigger, poll: undefined },
    { ...trigger, config: undefined },
  ])
    assert.throws(
      () => checkIntegrations([acme({ triggers: [bad], [BUILT_IN]: true })]),
      /Trigger/,
    );
  assert.throws(
    () =>
      checkIntegrations([
        acme({ triggers: [trigger, trigger], [BUILT_IN]: true }),
      ]),
    /duplicate trigger id/,
  );
});
