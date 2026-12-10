import test from 'node:test';
import assert from 'node:assert/strict';
import dart from '../src/dart/index.js';

const trigger = dart.triggers.find(
  (item) => item.id === 'dart.new_disclosures',
);
const secrets = { apiKey: 'k-1' };
// A list.json answer per corp_code; records each request's query.
function lists(byCorp, init = {}) {
  const calls = [];
  const fetch = async (url) => {
    const query = new URL(url).searchParams;
    calls.push(query);
    if (init.status) return new Response('provider body', init);
    const list = (byCorp[query.get('corp_code')] ?? []).map((rcept_no) => ({
      rcept_no,
    }));
    return Response.json(
      list.length ? { status: '000', list } : { status: '013' },
    );
  };
  return { calls, fetch };
}

test('config is a list of 1 to 10 distinct 8-digit company codes, and costs one request each', () => {
  assert.deepEqual(trigger.parse({ corp_codes: ['00126380'] }), {
    corp_codes: ['00126380'],
  });
  const ten = Array.from({ length: 10 }, (_, i) => String(10000000 + i));
  assert.equal(trigger.cost(trigger.parse({ corp_codes: ten })), 10);
  for (const bad of [
    null,
    {},
    { corp_codes: [] },
    { corp_codes: ['123'] },
    { corp_codes: [12345678] },
    { corp_codes: ['00126380', '00126380'] },
    { corp_codes: [...ten, '20000000'] },
    { corp_codes: ['00126380'], extra: true },
  ])
    assert.equal(trigger.parse(bad), null);
});

test('the first poll starts at the newest filing of the Korean day, or at its start', async () => {
  // 2026-12-09 23:30 UTC is 2026-12-10 08:30 in Korea.
  const now = Date.parse('2026-12-09T23:30:00.000Z');
  const config = { corp_codes: ['00126380', '00164779'] };
  const empty = lists({});
  assert.deepEqual(
    await trigger.poll({
      config,
      cursor: null,
      secrets,
      fetch: empty.fetch,
      now,
    }),
    { cursor: '20261210000000', events: [] },
  );
  assert.deepEqual(
    [empty.calls[0].get('bgn_de'), empty.calls[0].get('end_de')],
    ['20261210', '20261210'],
  );
  assert.equal(empty.calls[0].get('crtfc_key'), 'k-1');
  const some = lists({ '00164779': ['20261210000042'] });
  assert.deepEqual(
    await trigger.poll({
      config,
      cursor: null,
      secrets,
      fetch: some.fetch,
      now,
    }),
    { cursor: '20261210000042', events: [] },
  );
});

test("later polls read from the cursor's day and return only newer filings, oldest first", async () => {
  const now = Date.parse('2026-12-11T01:00:00.000Z');
  const { calls, fetch } = lists({
    '00126380': ['20261211000005', '20261210000500', '20261210000100'],
    '00164779': ['20261210000300'],
  });
  const result = await trigger.poll({
    config: { corp_codes: ['00126380', '00164779'] },
    cursor: '20261210000100',
    secrets,
    fetch,
    now,
  });
  assert.deepEqual(result, {
    cursor: '20261211000005',
    events: [
      { rcept_no: '20261210000300', corp_code: '00164779' },
      { rcept_no: '20261210000500', corp_code: '00126380' },
      { rcept_no: '20261211000005', corp_code: '00126380' },
    ],
  });
  assert.deepEqual(
    [calls[0].get('bgn_de'), calls[0].get('end_de')],
    ['20261210', '20261211'],
  );
});

test('a failed request fails the whole poll with a stable code, so the cursor does not move', async () => {
  const config = { corp_codes: ['00126380'] };
  const now = Date.now();
  assert.deepEqual(
    await trigger.poll({
      config,
      cursor: '20261210000100',
      secrets,
      fetch: lists({}, { status: 500 }).fetch,
      now,
    }),
    { error: 'provider_error' },
  );
  assert.deepEqual(
    await trigger.poll({
      config,
      cursor: '20261210000100',
      secrets,
      fetch: async () => {
        throw new Error('down');
      },
      now,
    }),
    { error: 'provider_unavailable' },
  );
});
