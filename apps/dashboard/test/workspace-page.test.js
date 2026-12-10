import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, waitFor } from './helpers.js';

// The operator's workspace page: tabs, header and Overview.
const signedIn = { 'gori-admin-key': ADMIN_KEY };
const quota = {
  limit: null,
  source: null,
  period: '2026-12',
  used: 0,
  remaining: null,
  resets_at: '2027-01-01T00:00:00.000Z',
};

function setup(workspace = {}) {
  const state = {
    workspace: {
      id: 'w1',
      name: 'Acme',
      created_at: 'now',
      quota,
      ...workspace,
    },
  };
  const routes = {
    'GET workspaces/w1': () => {
      state.workspaceGets = (state.workspaceGets ?? 0) + 1;
      return state.workspace;
    },
    'GET workspaces/w1/keys': () => [],
    'GET workspaces': () => ({ items: [], next_cursor: null }),
  };
  return {
    state,
    ...boot({ routes, session: signedIn, hash: '#/workspaces/w1' }),
  };
}
const block = (document) => document.querySelector('[data-section=quota]');

test('the workspace page opens on Overview, and every section lives in exactly one tab', async () => {
  const { app, document } = setup({
    integrations: [
      {
        id: 'dart',
        kind: 'platform_key',
        allowed: true,
        key_source: null,
        uses: 'platform',
      },
    ],
  });
  await app.start();
  await waitFor(() => block(document), 'quota');
  const sections = () =>
    [...document.querySelectorAll('main [data-section]')]
      .map((section) => section.dataset.section)
      .sort();
  assert.deepEqual(sections(), ['quota', 'recent-activity']); // no rate limits in this fixture, so no rate section
  assert.equal(
    document.querySelector('[data-tab][aria-current=page]').dataset.tab,
    'overview',
  );
  await app.navigate('#/workspaces/w1?tab=integrations');
  await waitFor(
    () => document.querySelector('[data-section=integrations]'),
    'integrations',
  );
  assert.deepEqual(sections(), ['integrations']);
  assert.equal(
    document.querySelector('[data-tab][aria-current=page]').dataset.tab,
    'integrations',
  );
});

test('the workspace id is in the header next to the name, not on Overview, and there is no All workspaces line', async () => {
  const { app, document } = setup();
  await app.start();
  await waitFor(() => block(document), 'quota');
  const main = document.querySelector('main');
  assert.ok(!/All workspaces/.test(main.textContent));
  assert.equal(main.querySelector('[data-field=workspace-id]'), null);
  assert.equal(
    document.querySelector('h1').textContent,
    `${document.querySelector('h1').textContent.split(' - ')[0]} - w1`,
  );
  await app.navigate('#/workspaces/w1?tab=keys');
  assert.match(
    document.querySelector('h1').textContent,
    / - w1$/,
    'the header keeps the id on every tab',
  );
});

test('switching tabs replaces only the tab content: no new page render and no refetch of the workspace', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  await waitFor(() => block(document), 'quota');
  const sidebar = document.querySelector('.ds-app__sidebar');
  const tabs = document.querySelector('.workspace-tabs');
  const gets = state.workspaceGets;
  document.querySelector('[data-tab=keys]').click();
  await waitFor(
    () => document.querySelector('[data-action=create-key]'),
    'keys panel',
  );
  assert.equal(block(document), null);
  assert.equal(state.workspaceGets, gets);
  assert.equal(document.querySelector('.ds-app__sidebar'), sidebar);
  assert.equal(document.querySelector('.workspace-tabs'), tabs);
  assert.equal(window.location.hash, '#/workspaces/w1?tab=keys');
  assert.equal(
    document.querySelector('[data-tab][aria-current=page]').dataset.tab,
    'keys',
  );
});
