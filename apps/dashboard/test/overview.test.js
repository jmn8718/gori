import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, json, waitFor } from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const day = (key, count, error, avg) => ({
  key,
  count,
  success: count - error,
  error,
  avg_duration_ms: avg,
});
const failure = (n, over = {}) => ({
  id: `ex-${n}`,
  outcome: 'error',
  tool_id: 'kakao_search.search_places',
  error_code: 'provider_error',
  http_status: 502,
  started_at: '2026-11-25T10:00:00.000Z',
  ...over,
});

function routes(overrides = {}) {
  const calls = [];
  const table = {
    'GET usage': (url) => {
      calls.push(String(url));
      return String(url).includes('by=tool')
        ? [
            {
              key: 'kakao_search.search_places',
              count: 3,
              success: 2,
              error: 1,
              avg_duration_ms: 200,
            },
            {
              key: 'dart.list_disclosures',
              count: 1,
              success: 1,
              error: 0,
              avg_duration_ms: 100,
            },
          ]
        : [day('2026-11-24', 1, 0, 100), day('2026-11-25', 3, 1, 200)];
    },
    'GET executions': (url) => {
      calls.push(String(url));
      return {
        items: [
          failure(1),
          {
            id: 'ex-ok',
            outcome: 'success',
            tool_id: 'kakao_search.search_places',
            started_at: '2026-11-25T11:00:00.000Z',
          },
          failure(2),
        ],
        next_cursor: null,
      };
    },
    'GET workspaces': (url) => {
      calls.push(String(url));
      return { items: [{ id: 'a' }, { id: 'b' }], next_cursor: null };
    },
    ...overrides,
  };
  return { table, calls };
}

test('the overview requests the last seven days in parallel and shows the tiles', async () => {
  const { table, calls } = routes();
  const { app, document } = boot({ routes: table, session: signedIn });
  await app.start();
  assert.deepEqual(
    calls.sort(),
    [
      '/v1/admin/executions?limit=20',
      '/v1/admin/usage?by=day&since=7d',
      '/v1/admin/usage?by=tool&since=7d',
      '/v1/admin/workspaces?limit=200',
    ].sort(),
  );
  const tiles = [
    ...document.querySelectorAll('[data-section=tiles] .ds-stat'),
  ].map((tile) => tile.textContent);
  assert.equal(tiles.length, 4);
  assert.match(tiles[0], /4/);
  assert.match(tiles[1], /1/);
  assert.match(tiles[1], /25\.0%/);
  assert.match(tiles[2], /175 ms/);
  assert.match(tiles[3], /2/);
});

test('usage by day and by tool are tables with ids in monospace', async () => {
  const { app, document } = boot({ routes: routes().table, session: signedIn });
  await app.start();
  const tables = [...document.querySelectorAll('main table')];
  assert.equal(tables.length, 2);
  assert.equal(tables[0].querySelectorAll('tbody tr').length, 2);
  assert.equal(
    tables[0].querySelectorAll('thead th.ds-num').length,
    3,
    'numeric column headers are right-aligned like their cells',
  );
  assert.deepEqual(
    [...tables[1].querySelectorAll('tbody th code')].map(
      (code) => code.textContent,
    ),
    ['kakao_search.search_places', 'dart.list_disclosures'],
  );
});

test('the overview shows recent calls grouped by day that open the call, and no year card or heatmap', async () => {
  const now = new Date().toISOString();
  const { table, calls } = routes({
    'GET executions': (url) => {
      calls.push(String(url));
      return {
        items: [
          {
            id: 'ex-now',
            outcome: 'success',
            tool_id: 'kakao_search.search_places',
            started_at: now,
          },
          failure(1),
        ],
        next_cursor: null,
      };
    },
  });
  const { app, document, window } = boot({ routes: table, session: signedIn });
  await app.start();
  assert.ok(calls.includes('/v1/admin/executions?limit=20'));
  assert.equal(
    document.querySelector('[data-section=activity-overview], .heatmap'),
    null,
  );
  assert.equal(
    document
      .querySelector('[data-section=recent-activity]')
      .closest('.ds-card'),
    null,
    'the Recent activity title is not in a card',
  );
  const groups = [
    ...document.querySelectorAll('[data-section=recent-activity] h3'),
  ].map((heading) => heading.textContent);
  assert.equal(groups[0], 'Today');
  assert.equal(groups.length, 2);
  const rows = [
    ...document.querySelectorAll(
      '[data-section=recent-activity] [data-execution]',
    ),
  ];
  assert.match(rows[0].textContent, /kakao_search\.search_places/);
  assert.match(rows[0].textContent, /OK/);
  assert.match(rows[1].textContent, /provider_error/);
  rows[1].click();
  assert.equal(window.location.hash, '#/executions?id=ex-1');
});

test('no executions shows a single empty message and zero tiles', async () => {
  const { app, document } = boot({
    routes: routes({
      'GET usage': () => [],
      'GET executions': () => ({ items: [], next_cursor: null }),
    }).table,
    session: signedIn,
  });
  await app.start();
  assert.match(
    document.querySelector('main').textContent,
    /No executions in the last 7 days/,
  );
  assert.ok(
    document.querySelector('main .ds-empty').closest('.overview-section'),
    'the empty state is spaced from the tiles like every other block',
  );
  assert.equal(document.querySelectorAll('main table').length, 0);
  assert.equal(
    document.querySelectorAll('[data-section=tiles] .ds-stat').length,
    4,
  );
});

test('one failing request degrades only its section', async () => {
  const { app, document } = boot({
    routes: routes({
      'GET executions': () => json({ error: 'internal_error' }, 500),
    }).table,
    session: signedIn,
  });
  await app.start();
  assert.equal(
    document.querySelectorAll('[data-section=tiles] .ds-stat').length,
    4,
    'tiles still render',
  );
  assert.equal(
    document.querySelectorAll('main table').length,
    2,
    'usage tables still render',
  );
  assert.equal(
    document.querySelector('[data-section=recent-activity] code').textContent,
    'internal_error',
  );
});

test('a workspaces failure shows the error in the tiles section', async () => {
  const { app, document } = boot({
    routes: routes({
      'GET workspaces': () => json({ error: 'internal_error' }, 500),
    }).table,
    session: signedIn,
  });
  await app.start();
  assert.equal(
    document.querySelector('[data-section=tiles] code').textContent,
    'internal_error',
  );
  assert.equal(document.querySelectorAll('main table').length, 2);
});

test('hostile tool ids render as text (Review Focus 2)', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const { app, document } = boot({
    routes: routes({
      'GET usage': (url) =>
        String(url).includes('by=tool')
          ? [
              {
                key: hostile,
                count: 1,
                success: 0,
                error: 1,
                avg_duration_ms: 1,
              },
            ]
          : [day('2026-11-25', 1, 1, 1)],
      'GET executions': () => ({
        items: [
          failure(1, { tool_id: hostile, error_code: '<script>x</script>' }),
        ],
        next_cursor: null,
      }),
    }).table,
    session: signedIn,
  });
  await app.start();
  const main = document.querySelector('main');
  assert.equal(main.querySelectorAll('img, script').length, 0);
  assert.ok(main.textContent.includes(hostile));
});

test('a 401 on any overview request returns to sign-in', async () => {
  const { app, document } = boot({
    routes: routes({ 'GET usage': () => json({ error: 'unauthorized' }, 401) })
      .table,
    session: signedIn,
  });
  await app.start();
  await waitFor(() => document.querySelector('input#admin-key'), 'sign-in');
});

test('Retry in a failed section reloads the overview', async () => {
  let fail = true;
  const { app, document } = boot({
    routes: routes({
      'GET executions': () =>
        fail
          ? json({ error: 'internal_error' }, 500)
          : { items: [failure(1)], next_cursor: null },
    }).table,
    session: signedIn,
  });
  await app.start();
  fail = false;
  document
    .querySelector('[data-section=recent-activity] [data-action=retry]')
    .click();
  await waitFor(
    () =>
      document.querySelectorAll(
        '[data-section=recent-activity] [data-execution]',
      ).length === 1,
    'recent list',
  );
});

test('numbers and times follow the language', async () => {
  const { app, document } = boot({
    routes: routes().table,
    session: signedIn,
    language: 'ko-KR',
  });
  await app.start();
  assert.match(document.querySelector('main').textContent, /실행/);
  assert.match(
    document.querySelector('[data-section=recent-activity]').textContent,
    /최근 활동/,
  );
});
