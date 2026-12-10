import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, waitFor } from './helpers.js';

const quota = {
  limit: null,
  source: null,
  period: '2026-12',
  used: 0,
  remaining: null,
  resets_at: '2027-01-01T00:00:00.000Z',
};
const execution = (n, over = {}) => ({
  id: `ex-${n}`,
  principal: 'workspace',
  channel: 'http',
  workspace_id: 'w1',
  api_key_id: 'key-1',
  tool_id: 'kakao_search.search_places',
  outcome: 'success',
  error_code: null,
  http_status: 200,
  provider_attempts: 1,
  duration_ms: 50,
  started_at: `2026-12-0${n}T10:00:00.000Z`,
  ...over,
});

// The workspace page on the Activity tab; `pages` answers the executions route by cursor ('first' without one).
function setup(mode, pages, { language } = {}) {
  const admin = mode === 'admin';
  const urls = [];
  const path = admin ? 'executions' : 'workspaces/w1/executions';
  const routes = {
    'GET workspaces/w1': () =>
      admin
        ? {
            id: 'w1',
            name: 'Acme',
            created_at: '2026-12-01T00:00:00.000Z',
            quota,
            integrations: [],
          }
        : { id: 'w1', name: 'Acme', quota, integrations: [] },
    [`GET ${path}`]: (url) => {
      urls.push(String(url));
      return pages[
        new URL(url, 'http://x').searchParams.get('cursor') ?? 'first'
      ];
    },
    [`GET ${admin ? 'usage' : 'workspaces/w1/usage'}`]: (url) => {
      urls.push(String(url));
      return String(url).includes('by=tool')
        ? [
            { key: 'kakao_search.search_places', count: 3 },
            { key: 'gmail.get_message', count: 1 },
          ]
        : [{ key: '2026-12-01', count: 4 }];
    },
  };
  if (!admin)
    routes['GET me'] = () => ({
      user: { id: 'u1', email: 'ana@example.com' },
      workspaces: [{ id: 'w1', name: 'Acme' }],
    });
  const booted = boot({
    mode: admin ? undefined : 'member',
    routes,
    hash: '#/workspaces/w1?tab=activity',
    language,
    session: admin ? { 'gori-admin-key': ADMIN_KEY } : {},
  });
  return { urls, ...booted };
}
const rows = (document) => [
  ...document.querySelectorAll('[data-panel=activity] tbody tr'),
];

for (const mode of ['member', 'admin']) {
  const first =
    mode === 'admin'
      ? '/v1/admin/executions?workspace=w1&limit=50'
      : '/v1/dashboard/workspaces/w1/executions?limit=50';

  test(`${mode}: the Activity tab lists time, integration, tool and status for this workspace only`, async () => {
    const { app, document, urls, calls } = setup(mode, {
      first: {
        items: [
          execution(2),
          execution(1, {
            tool_id: 'gmail.search_messages',
            outcome: 'error',
            error_code: 'provider_error',
            http_status: 502,
          }),
        ],
        next_cursor: null,
      },
    });
    await app.start();
    await waitFor(() => rows(document).length === 2, 'rows');
    assert.equal(
      document
        .querySelector('[data-tab=activity]')
        .getAttribute('aria-current'),
      'page',
    );
    assert.deepEqual(
      urls.filter((url) => url.includes('executions')),
      [first],
    );
    const cells = (row) =>
      [...row.querySelectorAll('th, td')]
        .slice(1)
        .map((cell) => cell.textContent);
    assert.deepEqual(cells(rows(document)[0]).slice(1), [
      'Kakao Search',
      'kakao_search.search_places',
      'OK',
    ]);
    assert.deepEqual(cells(rows(document)[1]).slice(1), [
      'Gmail',
      'gmail.search_messages',
      'provider_error',
    ]);
    assert.equal(
      document.querySelector('[data-panel=activity] select[name=workspace]'),
      null,
      'no workspace filter',
    );
    assert.equal(document.querySelector('[data-action=load-more]'), null);
    if (mode === 'member')
      assert.equal(
        calls.filter(({ url }) => String(url).includes('/v1/admin/')).length,
        0,
      );
  });

  test(`${mode}: Load more on the Activity tab follows the cursor`, async () => {
    const { app, document, urls } = setup(mode, {
      first: { items: [execution(3), execution(2)], next_cursor: 'c1' },
      c1: { items: [execution(2), execution(1)], next_cursor: null },
    });
    await app.start();
    await waitFor(() => rows(document).length === 2, 'first page');
    document.querySelector('[data-action=load-more]').click();
    await waitFor(() => rows(document).length === 3, 'three rows');
    assert.equal(
      urls.filter((url) => url.includes('executions'))[1],
      `${first}&cursor=c1`,
    );
    assert.equal(document.querySelector('[data-action=load-more]'), null);
  });

  test(`${mode}: an empty Activity tab says there are no tool calls, in Korean too`, async () => {
    const english = setup(mode, { first: { items: [], next_cursor: null } });
    await english.app.start();
    await waitFor(
      () =>
        /No tool calls yet/.test(
          english.document.querySelector('[data-panel=activity]')
            ?.textContent ?? '',
        ),
      'empty state',
    );
    const korean = setup(
      mode,
      { first: { items: [], next_cursor: null } },
      { language: 'ko-KR' },
    );
    await korean.app.start();
    await waitFor(
      () =>
        /아직 도구 호출이 없습니다/.test(
          korean.document.querySelector('[data-panel=activity]')?.textContent ??
            '',
        ),
      'Korean empty state',
    );
    assert.equal(
      korean.document.querySelector('[data-tab=activity]').textContent,
      '활동',
    );
  });

  test(`${mode}: the Activity tab opens with a year of this workspace's calls: heatmap, total and most used integration`, async () => {
    const { app, document, urls } = setup(mode, {
      first: { items: [], next_cursor: null },
    });
    await app.start();
    const year = await waitFor(
      () =>
        document.querySelector(
          '[data-panel=activity] [data-section=activity-overview]',
        ),
      'year block',
    );
    const usage =
      mode === 'admin'
        ? '/v1/admin/usage?by=day&since=365d&workspace=w1'
        : '/v1/dashboard/workspaces/w1/usage?by=day&since=365d';
    assert.ok(urls.includes(usage), urls.join('\n'));
    assert.equal(year.closest('.ds-card'), null, 'not in a card');
    assert.equal(
      year.querySelector('h2'),
      null,
      'no title: the header already says Activity',
    );
    assert.equal(
      year.querySelector('[role=img]').getAttribute('aria-label'),
      '4 tool calls in the past year',
    );
    assert.equal(year.querySelectorAll('.heat').length, 371);
    assert.match(year.querySelector('[data-stat=calls]').textContent, /4/);
    assert.match(
      year.querySelector('[data-stat=most-used]').textContent,
      /Kakao/,
    );
  });
}

test('the year block on the Activity tab follows the language', async () => {
  const { app, document } = setup(
    'member',
    { first: { items: [], next_cursor: null } },
    { language: 'ko-KR' },
  );
  await app.start();
  const year = await waitFor(
    () => document.querySelector('[data-section=activity-overview] [role=img]'),
    'heatmap',
  );
  assert.match(year.getAttribute('aria-label'), /지난 1년간 도구 호출 4회/);
});
