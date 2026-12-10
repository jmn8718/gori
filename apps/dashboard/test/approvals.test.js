import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, json, waitFor } from './helpers.js';

// Member approvals (#77): the Approvals section of a workspace on the member dashboard.
const user = { id: 'u1', email: 'ana@example.com' };
const workspace = {
  id: 'w1',
  name: 'Space w1',
  quota: null,
  rate_limits: {},
  integrations: [],
};
const later = new Date(Date.now() + 10 * 60 * 1000).toISOString();
const entry = (over = {}) => ({
  approval_id: 'apr_1',
  status: 'pending',
  tool_id: 'solapi.send_sms',
  tool_title: 'Send SMS',
  approver: 'members',
  connection_id: 'pc_1',
  connection_label: 'Main',
  created_at: new Date().toISOString(),
  expires_at: later,
  decided_by: null,
  ...over,
});

function setup({
  hash = '#/workspaces/w1?tab=approvals',
  approvals = [entry()],
  detail = {
    ...entry(),
    input: { to: '01012345678', text: 'Your code is 1234' },
  },
  approve,
  deny,
} = {}) {
  const state = { posts: [], queries: [] };
  const routes = {
    'GET me': () => ({ user, workspaces: [{ id: 'w1', name: 'Space w1' }] }),
    'GET workspaces/w1': () => workspace,
    'GET workspaces/w1/approvals': (url) => {
      state.queries.push(new URL(url, 'http://x').searchParams.get('status'));
      return { approvals, next_cursor: null };
    },
    'GET workspaces/w1/approvals/apr_1': () => detail,
    'POST workspaces/w1/approvals/apr_1/approve': () => {
      state.posts.push('approve');
      return approve
        ? approve()
        : { ...entry(), status: 'approved', execution_id: 'e1' };
    },
    'POST workspaces/w1/approvals/apr_1/deny': () => {
      state.posts.push('deny');
      return deny ? deny() : { ...entry(), status: 'denied' };
    },
  };
  return { state, ...boot({ mode: 'member', routes, hash }) };
}
const click = (window, node) =>
  node.dispatchEvent(
    new window.MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    }),
  );

test('the sidebar lists Approvals between Activity and Connect agents', async () => {
  const { app, document } = setup();
  await app.start();
  await waitFor(
    () => document.querySelector('.ds-nav__link[data-tab=approvals]'),
    'approvals link',
  );
  assert.deepEqual(
    [...document.querySelectorAll('.ds-nav .ds-nav__link')].map(
      (link) => link.dataset.tab,
    ),
    [
      'overview',
      'integrations',
      'keys',
      'webhook',
      'triggers',
      'members',
      'activity',
      'approvals',
      'agents',
    ],
  );
});

test('lists pending approvals with the tool, the account and the time left', async () => {
  const { app, document, state } = setup();
  await app.start();
  const row = await waitFor(
    () => document.querySelector('[data-approval=apr_1]'),
    'approval row',
  );
  assert.match(row.textContent, /Send SMS/);
  assert.match(row.textContent, /Main/);
  assert.match(row.textContent, /Pending/);
  assert.deepEqual(state.queries, ['pending']);
});

test('an empty list says nothing is waiting, and Show settled asks for every approval', async () => {
  const { app, document, window, state } = setup({ approvals: [] });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-empty=approvals]'),
    'empty state',
  );
  const toggle = document.querySelector('input[name=show-settled]');
  toggle.checked = true;
  toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => state.queries.length === 2, 'second load');
  assert.deepEqual(state.queries, ['pending', 'all']);
});

test('opening one shows each input field, and approving asks for confirmation before posting once', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  click(
    window,
    await waitFor(
      () => document.querySelector('[data-action=review-approval]'),
      'review button',
    ),
  );
  const dialog = await waitFor(
    () =>
      document.querySelector('dialog[open] [data-field=to]')?.closest('dialog'),
    'detail dialog',
  );
  assert.match(dialog.textContent, /01012345678/);
  assert.match(dialog.textContent, /Your code is 1234/);
  click(window, dialog.querySelector('[data-action=approve]'));
  assert.deepEqual(
    state.posts,
    [],
    'nothing is posted before the confirmation',
  );
  click(
    window,
    await waitFor(
      () => dialog.querySelector('[data-action=confirm-approve]'),
      'confirm button',
    ),
  );
  await waitFor(() => state.posts.length === 1, 'approve post');
  await waitFor(
    () => document.querySelector('[data-notice=approval]:not([hidden])'),
    'outcome notice',
  );
  assert.match(
    document.querySelector('[data-notice=approval]:not([hidden])').textContent,
    /Approved/,
  );
  assert.deepEqual(state.posts, ['approve']);
});

test('a link with ?approval= opens that approval', async () => {
  const { app, document } = setup({
    hash: '#/workspaces/w1?tab=approvals&approval=apr_1',
  });
  await app.start();
  await waitFor(
    () => document.querySelector('dialog[open] [data-field=to]'),
    'detail dialog',
  );
});

test('approving one another member already settled shows that, not an error', async () => {
  const { app, document, window } = setup({
    approve: () =>
      json(
        {
          error: 'approval_settled',
          message: 'This approval is already settled',
        },
        409,
      ),
  });
  await app.start();
  click(
    window,
    await waitFor(
      () => document.querySelector('[data-action=review-approval]'),
      'review button',
    ),
  );
  const dialog = await waitFor(
    () =>
      document
        .querySelector('dialog[open] [data-action=approve]')
        ?.closest('dialog'),
    'detail dialog',
  );
  click(window, dialog.querySelector('[data-action=approve]'));
  click(
    window,
    await waitFor(
      () => dialog.querySelector('[data-action=confirm-approve]'),
      'confirm button',
    ),
  );
  const notice = await waitFor(
    () => document.querySelector('[data-notice=approval]:not([hidden])'),
    'settled notice',
  );
  assert.match(notice.textContent, /already/i);
});

test('deny posts once and shows the outcome', async () => {
  const { app, document, window, state } = setup();
  await app.start();
  click(
    window,
    await waitFor(
      () => document.querySelector('[data-action=review-approval]'),
      'review button',
    ),
  );
  click(
    window,
    await waitFor(
      () => document.querySelector('dialog[open] [data-action=deny]'),
      'deny button',
    ),
  );
  await waitFor(
    () => document.querySelector('[data-notice=approval]:not([hidden])'),
    'outcome notice',
  );
  assert.deepEqual(state.posts, ['deny']);
  assert.match(
    document.querySelector('[data-notice=approval]:not([hidden])').textContent,
    /Denied/,
  );
});

test('Korean strings exist for the approvals section', async () => {
  const { app, document } = setup();
  Object.defineProperty(document.defaultView.navigator, 'languages', {
    value: ['ko-KR'],
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-approval=apr_1]'),
    'approval row',
  );
  const [en, ko] = await Promise.all([
    import('../public/js/locales/en.js'),
    import('../public/js/locales/ko.js'),
  ]);
  for (const key of Object.keys(en.default).filter(
    (name) => name.startsWith('approvals.') || name === 'tab.approvals',
  ))
    assert.ok(ko.default[key], key);
});

test('an approved write the provider refused is not shown as success', async () => {
  const { app, document, window } = setup({
    approve: () => ({
      ...entry(),
      status: 'approved',
      execution_id: 'e1',
      error: 'provider_error',
    }),
  });
  await app.start();
  click(
    window,
    await waitFor(
      () => document.querySelector('[data-action=review-approval]'),
      'review button',
    ),
  );
  const dialog = await waitFor(
    () =>
      document
        .querySelector('dialog[open] [data-action=approve]')
        ?.closest('dialog'),
    'detail dialog',
  );
  click(window, dialog.querySelector('[data-action=approve]'));
  click(
    window,
    await waitFor(
      () => dialog.querySelector('[data-action=confirm-approve]'),
      'confirm button',
    ),
  );
  const notice = await waitFor(
    () => document.querySelector('[data-notice=approval]:not([hidden])'),
    'notice',
  );
  assert.match(notice.textContent, /provider_error/);
  assert.doesNotMatch(notice.textContent, /Gori ran the write/);
});
