import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, json, waitFor } from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const workspaces = { items: [{ id: 'w1', name: 'Acme' }], next_cursor: null };
const event = (n, over = {}) => ({
  id: `ev-${n}`,
  workspace_id: 'w1',
  action: 'api_key.create',
  target_id: `key-${n}`,
  actor: 'admin-key',
  details: { name: 'agent' },
  created_at: `2026-11-2${n}T10:00:00.000Z`,
  ...over,
});

function setup(pages, { hash = '#/audit', extra = {} } = {}) {
  const urls = [];
  const routes = {
    'GET workspaces': () => workspaces,
    'GET audit': (url) => {
      urls.push(String(url));
      return pages[
        new URL(url, 'http://x').searchParams.get('cursor') ?? 'first'
      ];
    },
    ...extra,
  };
  return { urls, ...boot({ routes, session: signedIn, hash }) };
}
const rows = (document) => [...document.querySelectorAll('tbody tr')];

test('the audit table shows time, actor, action, target and details; default filters go to the API', async () => {
  const { app, document, urls } = setup({
    first: {
      items: [
        event(1),
        event(2, {
          workspace_id: null,
          action: 'credential.rotate',
          target_id: null,
          details: { rotated: 2, failed: 0 },
        }),
      ],
      next_cursor: null,
    },
  });
  await app.start();
  assert.equal(urls[0], '/v1/admin/audit?since=7d&limit=50');
  assert.match(document.querySelector('h1').textContent, /Audit log/);
  assert.equal(rows(document).length, 2);
  assert.deepEqual(
    [...rows(document)[0].querySelectorAll('code')]
      .map((code) => code.textContent)
      .slice(0, 3),
    ['admin-key', 'api_key.create', 'key-1'],
  );
  assert.match(rows(document)[0].textContent, /"name":"agent"/);
  assert.match(rows(document)[1].textContent, /"rotated":2/);
  assert.equal(
    document.querySelector('[data-note=inpage]'),
    null,
    'the audit log has no in-page filters',
  );
});

test('workspace and range come from the link', async () => {
  const { app, document, urls } = setup(
    { first: { items: [event(1)], next_cursor: null } },
    { hash: '#/audit?workspace=w1&since=24h' },
  );
  await app.start();
  assert.equal(urls[0], '/v1/admin/audit?workspace=w1&since=24h&limit=50');
  assert.equal(document.querySelector('select[name=workspace]').value, 'w1');
});

test('load more appends without duplicates', async () => {
  const { app, document, urls } = setup({
    first: { items: [event(1), event(2)], next_cursor: 'c1' },
    c1: { items: [event(2), event(3)], next_cursor: null },
  });
  await app.start();
  document.querySelector('[data-action=load-more]').click();
  await waitFor(() => rows(document).length === 3, 'three rows');
  assert.equal(urls[1], '/v1/admin/audit?since=7d&limit=50&cursor=c1');
});

test('a row opens a side sheet with the event and its full details', async () => {
  const { app, document } = setup({
    first: {
      items: [event(1, { details: { name: 'agent', nested: { a: 1 } } })],
      next_cursor: null,
    },
  });
  await app.start();
  rows(document)[0].querySelector('[data-action=open-details]').click();
  const sheet = document.querySelector('dialog.ds-sheet[open]');
  assert.deepEqual(
    [...sheet.querySelectorAll('dt')].map((dt) => dt.textContent),
    [
      'id',
      'created_at',
      'actor',
      'action',
      'workspace_id',
      'target_id',
      'details',
    ],
  );
  assert.match(sheet.querySelector('pre').textContent, /"nested": \{\s+"a": 1/);
});

test('hostile actor, target and details render as text (Review Focus 2)', async () => {
  const hostile = '<img src=x onerror=alert(1)>';
  const { app, document } = setup({
    first: {
      items: [
        event(1, {
          actor: hostile,
          target_id: '<script>x</script>',
          details: { name: hostile },
        }),
      ],
      next_cursor: null,
    },
  });
  await app.start();
  const main = document.querySelector('main');
  assert.equal(main.querySelectorAll('img, script').length, 0);
  assert.ok(main.textContent.includes(hostile));
  rows(document)[0].querySelector('[data-action=open-details]').click();
  assert.equal(
    document.querySelectorAll('dialog img, dialog script').length,
    0,
  );
});

test('empty, failing and unauthorized states', async () => {
  const empty = setup({ first: { items: [], next_cursor: null } });
  await empty.app.start();
  assert.match(
    empty.document.querySelector('main').textContent,
    /No audit events match/,
  );
  const failing = setup(
    {},
    { extra: { 'GET audit': () => json({ error: 'internal_error' }, 500) } },
  );
  await failing.app.start();
  assert.equal(
    failing.document.querySelector('main code').textContent,
    'internal_error',
  );
  const unauthorized = setup(
    {},
    { extra: { 'GET audit': () => json({ error: 'unauthorized' }, 401) } },
  );
  await unauthorized.app.start();
  await waitFor(
    () => unauthorized.document.querySelector('input#admin-key'),
    'sign-in',
  );
});

test('the first column is an icon button that opens the details; the time is plain text', async () => {
  const { app, document } = setup({
    first: { items: [event(1)], next_cursor: null },
  });
  await app.start();
  const [first, second] = rows(document)[0].children;
  assert.ok(
    first.classList.contains('cell-icon'),
    'the icon column takes only the room it needs',
  );
  const button = first.querySelector('button[data-action=open-details]');
  assert.ok(button.querySelector('svg'));
  assert.equal(button.getAttribute('aria-label'), 'Open details');
  assert.equal(second.querySelector('button'), null);
  assert.equal(document.querySelector('thead th').textContent, 'Open details');
  assert.ok(document.querySelector('thead th .ds-sr-only'));
  button.click();
  assert.ok(document.querySelector('dialog.ds-sheet[open]'));
});
