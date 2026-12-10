import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, json, tick, waitFor } from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const workspaces = {
  items: [
    { id: 'w1', name: 'Acme' },
    { id: 'w2', name: 'Beta' },
  ],
  next_cursor: null,
};
const execution = (n, over = {}) => ({
  id: `ex-${n}`,
  principal: 'workspace',
  channel: 'mcp',
  workspace_id: 'w1',
  api_key_id: `key-${n}-abcdef`,
  tool_id: 'kakao_search.search_places',
  outcome: 'success',
  error_code: null,
  http_status: 200,
  provider_attempts: 1,
  duration_ms: 120,
  started_at: `2026-11-2${n}T10:00:00.000Z`,
  client: 'Claude-User/1.0',
  ...over,
});

function setup(pages, { hash = '#/executions', extra = {} } = {}) {
  const urls = [];
  const routes = {
    'GET workspaces': () => workspaces,
    'GET executions': (url) => {
      urls.push(String(url));
      const cursor = new URL(url, 'http://x').searchParams.get('cursor');
      return pages[cursor ?? 'first'];
    },
    ...extra,
  };
  return { urls, ...boot({ routes, session: signedIn, hash }) };
}
const rows = (document) => [...document.querySelectorAll('tbody tr')];
const select = (window, element, value) => {
  element.value = value;
  element.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('the table shows time, tool, outcome, status, duration and key, and the API gets the default filters', async () => {
  const { app, document, urls } = setup({
    first: {
      items: [
        execution(1),
        execution(2, {
          outcome: 'error',
          error_code: 'provider_error',
          http_status: 502,
          api_key_id: null,
          client: null,
          principal: 'operator',
          workspace_id: null,
        }),
      ],
      next_cursor: null,
    },
  });
  await app.start();
  assert.equal(urls[0], '/v1/admin/executions?since=7d&limit=50');
  assert.equal(rows(document).length, 2);
  assert.match(rows(document)[0].textContent, /kakao_search\.search_places/);
  assert.match(rows(document)[0].textContent, /key-1-ab/);
  assert.match(rows(document)[0].textContent, /120 ms/);
  assert.match(rows(document)[0].textContent, /Claude-User\/1\.0/);
  assert.match(rows(document)[1].textContent, /Error/);
  assert.match(rows(document)[1].textContent, /502/);
  assert.match(rows(document)[1].textContent, /—/);
  assert.equal(
    rows(document)[0].querySelector('td:last-child code').textContent,
    'key-1-ab',
  );
});

test('workspace and range come from the hash query, go to the API, and changing them navigates (Review: shareable links)', async () => {
  const { app, document, window, urls } = setup(
    { first: { items: [execution(1)], next_cursor: null } },
    { hash: '#/executions?workspace=operator&since=30d' },
  );
  await app.start();
  assert.equal(
    urls[0],
    '/v1/admin/executions?workspace=operator&since=30d&limit=50',
  );
  assert.equal(
    document.querySelector('select[name=workspace]').value,
    'operator',
  );
  assert.equal(document.querySelector('select[name=since]').value, '30d');
  select(window, document.querySelector('select[name=workspace]'), 'w1');
  await waitFor(() => urls.length === 2, 'second request');
  assert.equal(window.location.hash, '#/executions?workspace=w1&since=30d');
  assert.equal(urls[1], '/v1/admin/executions?workspace=w1&since=30d&limit=50');
  await waitFor(
    () => document.querySelector('select[name=workspace]'),
    'filters after the new render',
  );
  assert.deepEqual(
    [...document.querySelector('select[name=workspace]').options].map(
      (option) => option.value,
    ),
    ['', 'operator', 'w1', 'w2'],
  );
});

test('an unknown range in the link falls back to seven days', async () => {
  const { app, urls } = setup(
    { first: { items: [], next_cursor: null } },
    { hash: '#/executions?since=forever' },
  );
  await app.start();
  assert.match(urls[0], /since=7d/);
});

test('tool and outcome filter the loaded rows without refetching, say so, and update the link', async () => {
  const { app, document, window, urls } = setup({
    first: {
      items: [
        execution(1),
        execution(2, {
          tool_id: 'dart.list_disclosures',
          outcome: 'error',
          http_status: 502,
        }),
      ],
      next_cursor: 'c1',
    },
  });
  await app.start();
  assert.match(
    document.querySelector('[data-note=inpage]').textContent,
    /only the rows already loaded/,
  );
  fill(window, document.querySelector('input[name=tool]'), 'dart');
  assert.equal(rows(document).length, 1);
  assert.match(rows(document)[0].textContent, /dart\.list_disclosures/);
  select(window, document.querySelector('select[name=outcome]'), 'success');
  assert.equal(rows(document).length, 0);
  assert.match(
    document.querySelector('main').textContent,
    /No loaded rows match/,
  );
  await tick();
  assert.equal(urls.length, 1, 'no refetch');
  assert.equal(window.location.hash, '#/executions?tool=dart&outcome=success');
});

test('in-page filters from the link are applied on load', async () => {
  const { app, document } = setup(
    {
      first: {
        items: [execution(1), execution(2, { outcome: 'error' })],
        next_cursor: null,
      },
    },
    { hash: '#/executions?outcome=error' },
  );
  await app.start();
  assert.equal(rows(document).length, 1);
  assert.equal(document.querySelector('select[name=outcome]').value, 'error');
});

test('load more follows the cursor, appends without duplicates and stops at the end', async () => {
  const { app, document, urls } = setup({
    first: { items: [execution(1), execution(2)], next_cursor: 'c1' },
    c1: { items: [execution(2), execution(3)], next_cursor: null },
  });
  await app.start();
  document.querySelector('[data-action=load-more]').click();
  await waitFor(() => rows(document).length === 3, 'three rows');
  assert.equal(urls[1], '/v1/admin/executions?since=7d&limit=50&cursor=c1');
  assert.equal(document.querySelector('[data-action=load-more]'), null);
});

test('a row opens a side sheet with the recorded fields only', async () => {
  const { app, document } = setup({
    first: {
      items: [
        { ...execution(1), secret_extra: 'LEAK-ME', request_body: 'LEAK-BODY' },
      ],
      next_cursor: null,
    },
  });
  await app.start();
  rows(document)[0].querySelector('[data-action=open-details]').click();
  const sheet = document.querySelector('dialog.ds-sheet[open]');
  assert.ok(sheet);
  const labels = [...sheet.querySelectorAll('dt')].map((dt) => dt.textContent);
  assert.deepEqual(labels, [
    'id',
    'started_at',
    'principal',
    'channel',
    'workspace_id',
    'api_key_id',
    'tool_id',
    'outcome',
    'error_code',
    'http_status',
    'provider_attempts',
    'duration_ms',
    'client',
  ]);
  assert.ok(!sheet.textContent.includes('LEAK'));
  assert.match(sheet.textContent, /ex-1/);
  assert.match(sheet.querySelectorAll('dd')[3].textContent, /mcp/);
  sheet.querySelector('[data-action=close-sheet]').click();
  assert.equal(document.querySelector('dialog'), null);
});

test('hostile data in tool, error code and key renders as text (Review Focus 2)', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const { app, document } = setup({
    first: {
      items: [
        execution(1, {
          tool_id: hostile,
          error_code: '<script>x</script>',
          outcome: 'error',
          api_key_id: '"><svg onload=1>',
          client: hostile,
        }),
      ],
      next_cursor: null,
    },
  });
  await app.start();
  const main = document.querySelector('main');
  assert.equal(main.querySelectorAll('img, script, svg[onload]').length, 0);
  assert.ok(main.textContent.includes(hostile));
  rows(document)[0].querySelector('[data-action=open-details]').click();
  const sheet = document.querySelector('dialog[open]');
  assert.equal(sheet.querySelectorAll('img, script, svg[onload]').length, 0);
  assert.ok(sheet.textContent.includes('<script>x</script>'));
});

test('empty, failing and unauthorized states', async () => {
  const empty = setup({ first: { items: [], next_cursor: null } });
  await empty.app.start();
  assert.match(
    empty.document.querySelector('main').textContent,
    /No executions match/,
  );
  const failing = setup(
    {},
    {
      extra: { 'GET executions': () => json({ error: 'internal_error' }, 500) },
    },
  );
  await failing.app.start();
  assert.equal(
    failing.document.querySelector('main code').textContent,
    'internal_error',
  );
  const unauthorized = setup(
    {},
    { extra: { 'GET executions': () => json({ error: 'unauthorized' }, 401) } },
  );
  await unauthorized.app.start();
  await waitFor(
    () => unauthorized.document.querySelector('input#admin-key'),
    'sign-in',
  );
});

test('a failing workspace list still shows the table, with All and Operator only', async () => {
  const { app, document } = setup(
    { first: { items: [execution(1)], next_cursor: null } },
    {
      extra: { 'GET workspaces': () => json({ error: 'internal_error' }, 500) },
    },
  );
  await app.start();
  assert.equal(rows(document).length, 1);
  assert.deepEqual(
    [...document.querySelector('select[name=workspace]').options].map(
      (option) => option.value,
    ),
    ['', 'operator'],
  );
});

test('the language switch re-renders the table in Korean', async () => {
  const { app, document, window } = setup({
    first: { items: [execution(1)], next_cursor: null },
  });
  await app.start();
  await app.navigate('#/settings');
  select(window, document.querySelector('select[data-action=language]'), 'ko');
  await app.navigate('#/executions');
  await waitFor(
    () => /도구/.test(document.querySelector('thead')?.textContent ?? ''),
    'Korean headers',
  );
});

test('a failing Load more shows the error code with Retry and keeps the rows (Review Focus 4)', async () => {
  let fail = true;
  const { app, document } = setup(
    { first: { items: [execution(1)], next_cursor: 'c1' } },
    {
      extra: {
        'GET executions': (url) => {
          const cursor = new URL(url, 'http://x').searchParams.get('cursor');
          if (!cursor) return { items: [execution(1)], next_cursor: 'c1' };
          return fail
            ? json({ error: 'internal_error' }, 500)
            : { items: [execution(2)], next_cursor: null };
        },
      },
    },
  );
  await app.start();
  document.querySelector('[data-action=load-more]').click();
  await waitFor(
    () =>
      document.querySelector('.toolbar-end code')?.textContent ===
      'internal_error',
    'error in the load-more slot',
  );
  assert.equal(rows(document).length, 1);
  fail = false;
  document.querySelector('.toolbar-end [data-action=retry]').click();
  await waitFor(() => rows(document).length === 2, 'rows after Retry');
});

test('the first column is a narrow icon button that opens the details; the time is the plain row heading', async () => {
  const { app, document } = setup({
    first: { items: [execution(1)], next_cursor: null },
  });
  await app.start();
  const [first, second] = (
    await waitFor(() => document.querySelector('tbody tr'), 'row')
  ).children;
  assert.ok(first.classList.contains('cell-icon'));
  const button = first.querySelector('button[data-action=open-details]');
  assert.ok(button.querySelector('svg'));
  assert.equal(button.getAttribute('aria-label'), 'Open details');
  assert.equal(second.tagName, 'TH');
  assert.equal(second.querySelector('button'), null);
  assert.ok(document.querySelector('thead th .ds-sr-only'));
  button.click();
  assert.ok(document.querySelector('dialog.ds-sheet[open]'));
});

test('an execution id in the link loads that call alone and opens its details', async () => {
  const { app, document, urls } = setup(
    {
      first: {
        items: [
          execution(3, { outcome: 'error', error_code: 'provider_error' }),
        ],
        next_cursor: null,
      },
    },
    { hash: '#/executions?id=ex-3' },
  );
  await app.start();
  assert.equal(urls[0], '/v1/admin/executions?id=ex-3&limit=50');
  assert.equal(rows(document).length, 1);
  const sheet = await waitFor(
    () => document.querySelector('dialog[open]'),
    'details',
  );
  assert.match(sheet.textContent, /ex-3/);
});

test('typing an execution id and pressing Enter looks it up', async () => {
  const { app, document, window } = setup({
    first: { items: [execution(1)], next_cursor: null },
  });
  await app.start();
  const field = document.querySelector('input[name=id]');
  field.value = ' ex-9 ';
  field.form.dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  );
  await waitFor(
    () =>
      window.location.hash === '#/executions?since=7d&id=ex-9' ||
      window.location.hash.includes('id=ex-9'),
    'navigated',
  );
  assert.match(window.location.hash, /id=ex-9/);
});

test('the Executions page opens with a year of calls that follows its workspace filter', async () => {
  const usage = [];
  const { app, document } = setup(
    { first: { items: [execution(1)], next_cursor: null } },
    {
      hash: '#/executions?workspace=w1',
      extra: {
        'GET usage': (url) => {
          usage.push(String(url));
          return String(url).includes('by=tool')
            ? [{ key: 'dart.list_disclosures', count: 2 }]
            : [{ key: '2026-11-21', count: 2 }];
        },
      },
    },
  );
  await app.start();
  const year = await waitFor(
    () => document.querySelector('[data-section=activity-overview]'),
    'year block',
  );
  assert.deepEqual(usage.sort(), [
    '/v1/admin/usage?by=day&since=365d&workspace=w1',
    '/v1/admin/usage?by=tool&since=365d&workspace=w1',
  ]);
  assert.equal(
    year.querySelector('[role=img]').getAttribute('aria-label'),
    '2 tool calls in the past year',
  );
  assert.match(
    year.querySelector('[data-stat=most-used]').textContent,
    /OpenDART/,
  );
  assert.equal(rows(document).length, 1, 'the table still renders below');
});

test('a failing usage request shows its error in the year block and keeps the table', async () => {
  const { app, document } = setup(
    { first: { items: [execution(1)], next_cursor: null } },
    { extra: { 'GET usage': () => json({ error: 'internal_error' }, 500) } },
  );
  await app.start();
  await waitFor(() => rows(document).length === 1, 'table');
  assert.equal(
    document.querySelector('[data-section=activity-overview] code').textContent,
    'internal_error',
  );
});
