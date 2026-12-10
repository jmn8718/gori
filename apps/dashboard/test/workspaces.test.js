import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';

const signedIn = { 'gori-admin-key': ADMIN_KEY };
const ws = (n, extra = {}) => ({
  id: `id-${n}`,
  name: `Workspace ${n}`,
  created_at: '2026-11-20T10:00:00.000Z',
  ...extra,
});
const none = () => ({ items: [], next_cursor: null });

test('the list opens each workspace from an icon in the first column, with plain names, created time and monospaced ids', async () => {
  const { app, document } = boot({
    routes: {
      'GET workspaces': () => ({ items: [ws(1), ws(2)], next_cursor: null }),
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  const rows = [...document.querySelectorAll('tbody tr')];
  assert.equal(rows.length, 2);
  const [first, name] = rows[0].children;
  const open = first.querySelector('a[data-action=open-workspace]');
  assert.equal(open.getAttribute('href'), '#/workspaces/id-1');
  assert.ok(open.querySelector('svg'));
  assert.ok(
    first.classList.contains('cell-icon'),
    'the icon column takes only the room it needs',
  );
  assert.equal(open.getAttribute('aria-label'), 'Open Workspace 1');
  assert.equal(name.tagName, 'TH');
  assert.equal(name.textContent, 'Workspace 1');
  assert.equal(name.querySelector('a'), null);
  assert.ok(document.querySelector('thead th .ds-sr-only'));
  assert.equal(rows[0].querySelector('code').textContent, 'id-1');
  assert.ok(
    rows[0].querySelector('[title]'),
    'the absolute date is in a title',
  );
  assert.match(document.querySelector('h1').textContent, /Workspaces/);
});

test('load more follows the cursor and never duplicates a row', async () => {
  const queries = [];
  const pages = {
    undefined: { items: [ws(1), ws(2)], next_cursor: 'c1' },
    c1: { items: [ws(2), ws(3)], next_cursor: null },
  };
  const { app, document } = boot({
    routes: {
      'GET workspaces': (url) => {
        queries.push(String(url));
        return pages[
          new URL(url, 'http://x').searchParams.get('cursor') ?? 'undefined'
        ];
      },
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  assert.equal(queries[0], '/v1/admin/workspaces?limit=50');
  document.querySelector('[data-action=load-more]').click();
  await waitFor(
    () => document.querySelectorAll('tbody tr').length === 3,
    'three rows',
  );
  assert.equal(queries[1], '/v1/admin/workspaces?limit=50&cursor=c1');
  assert.deepEqual(
    [...document.querySelectorAll('tbody tr code')].map(
      (code) => code.textContent,
    ),
    ['id-1', 'id-2', 'id-3'],
  );
  assert.equal(
    document.querySelector('[data-action=load-more]'),
    null,
    'no button once the last page is loaded',
  );
});

test('creating a workspace posts the trimmed name and shows the new row first', async () => {
  const posted = [];
  const { app, document, window } = boot({
    routes: {
      'GET workspaces': () => ({ items: [ws(1)], next_cursor: null }),
      'POST workspaces': (url, options) => {
        posted.push(JSON.parse(options.body));
        return json(
          {
            id: 'id-new',
            name: 'Acme',
            created_at: '2026-11-26T10:00:00.000Z',
          },
          201,
        );
      },
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  document.querySelector('[data-action=create-workspace]').click();
  const dialog = document.querySelector('dialog[open]');
  assert.ok(dialog);
  fill(window, dialog.querySelector('input[name=name]'), '  Acme  ');
  submit(window, dialog.querySelector('form'));
  await waitFor(() => !document.querySelector('dialog[open]'), 'dialog closed');
  assert.deepEqual(posted, [{ name: 'Acme' }]);
  assert.equal(document.querySelector('tbody tr th').textContent, 'Acme');
  assert.equal(document.querySelectorAll('tbody tr').length, 2);
});

test('a rejected name keeps the dialog open and shows the error code', async () => {
  const { app, document, window } = boot({
    routes: {
      'GET workspaces': none,
      'POST workspaces': () =>
        json(
          {
            error: 'invalid_input',
            message: 'Name must contain 1–100 characters',
          },
          400,
        ),
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  document.querySelector('[data-action=create-workspace]').click();
  const dialog = document.querySelector('dialog[open]');
  fill(window, dialog.querySelector('input[name=name]'), 'x');
  submit(window, dialog.querySelector('form'));
  await waitFor(
    () =>
      dialog
        .querySelector('[role=alert]')
        ?.textContent.includes('invalid_input'),
    'error shown',
  );
  assert.ok(document.querySelector('dialog[open]'));
});

test('hostile names are plain text and create no elements (Review Focus 2)', async () => {
  const hostile = [
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)</script>',
    '"><svg onload=alert(1)>',
  ];
  const { app, document } = boot({
    routes: {
      'GET workspaces': () => ({
        items: hostile.map((name, i) => ws(i, { name, id: `<b>${i}</b>` })),
        next_cursor: null,
      }),
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  const main = document.querySelector('main');
  assert.equal(main.querySelectorAll('img, script, svg[onload], b').length, 0);
  for (const name of hostile) assert.ok(main.textContent.includes(name), name);
  assert.ok(
    ![...main.querySelectorAll('*')].some((el) =>
      [...el.attributes].some((attr) => attr.name.startsWith('on')),
    ),
  );
});

test('an empty list offers to create the first workspace', async () => {
  const { app, document } = boot({
    routes: { 'GET workspaces': none },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  assert.ok(
    document.querySelector(
      '.ds-empty [data-action=create-workspace], .ds-empty button',
    ),
  );
  assert.equal(document.querySelectorAll('tbody tr').length, 0);
});

test('a failing list shows the error code with Retry', async () => {
  let fail = true;
  const { app, document } = boot({
    routes: {
      'GET workspaces': () =>
        fail
          ? json({ error: 'internal_error' }, 500)
          : { items: [ws(1)], next_cursor: null },
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  assert.equal(
    document.querySelector('main code').textContent,
    'internal_error',
  );
  fail = false;
  document.querySelector('[data-action=retry]').click();
  await waitFor(
    () => document.querySelectorAll('tbody tr').length === 1,
    'row after retry',
  );
});

test('a failing Load more on the workspace list shows the error code with Retry', async () => {
  let fail = true;
  const { app, document } = boot({
    routes: {
      'GET workspaces': (url) => {
        const cursor = new URL(url, 'http://x').searchParams.get('cursor');
        if (!cursor) return { items: [ws(1)], next_cursor: 'c1' };
        return fail
          ? json({ error: 'internal_error' }, 500)
          : { items: [ws(2)], next_cursor: null };
      },
    },
    session: signedIn,
    hash: '#/workspaces',
  });
  await app.start();
  document.querySelector('[data-action=load-more]').click();
  await waitFor(
    () =>
      document.querySelector('.toolbar-end code')?.textContent ===
      'internal_error',
    'error shown',
  );
  fail = false;
  document.querySelector('.toolbar-end [data-action=retry]').click();
  await waitFor(
    () => document.querySelectorAll('tbody tr').length === 2,
    'rows after Retry',
  );
});
