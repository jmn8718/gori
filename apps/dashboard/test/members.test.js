import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, fill, json, submit, waitFor } from './helpers.js';

const URL1 = 'https://gori.example/dashboard/#/invite/tok-one';
const URL2 = 'https://gori.example/dashboard/#/invite/tok-two';
const quota = {
  limit: null,
  source: null,
  period: '2026-12',
  used: 0,
  remaining: null,
  resets_at: '2027-01-01T00:00:00.000Z',
};

// `canInvite: false` is how a plugin closes email invites on the member's workspace (its row in `me`).
function setup(mode, { members, invites, inviteError, canInvite } = {}) {
  const admin = mode === 'admin';
  const code = (value) =>
    admin
      ? { code: { code: value, expires_at: '2026-12-04T10:15:00.000Z' } }
      : {};
  const state = {
    posts: [],
    deletes: [],
    members: members ?? [
      {
        user_id: 'u1',
        email: 'ana@example.com',
        added_by: 'admin',
        created_at: '2026-12-01T00:00:00.000Z',
        ...code('482913'),
      },
      {
        user_id: 'u2',
        email: 'bo@example.com',
        added_by: 'u1',
        created_at: '2026-12-02T00:00:00.000Z',
        ...(admin ? { code: null } : {}),
      },
    ],
    invites: invites ?? [
      {
        id: 'i1',
        email: 'cy@example.com',
        url: URL1,
        expires_at: '2026-12-10T00:00:00.000Z',
        ...code('730016'),
      },
    ],
  };
  const workspace = admin
    ? {
        id: 'w1',
        name: 'Acme',
        created_at: '2026-12-01T00:00:00.000Z',
        quota,
        integrations: [],
      }
    : { id: 'w1', name: 'Acme', quota, integrations: [] };
  const routes = {
    'GET workspaces/w1': () => workspace,
    'GET workspaces/w1/members': () => ({
      members: state.members,
      invites: state.invites,
    }),
    'POST workspaces/w1/invites': (url, options) => {
      const body = JSON.parse(options.body);
      state.posts.push(['invite', body]);
      if (inviteError) return json({ error: inviteError, message: 'x' }, 409);
      const invite = {
        id: 'i2',
        email: body.email,
        name: body.name ?? null,
        url: URL2,
        expires_at: '2026-12-11T00:00:00.000Z',
      };
      state.invites = [
        ...state.invites,
        admin ? { ...invite, code: null } : invite,
      ];
      return invite;
    },
    'POST workspaces/w1/members': (url, options) => {
      const body = JSON.parse(options.body);
      state.posts.push(['member', body]);
      state.members = [
        ...state.members,
        {
          user_id: 'u3',
          email: body.email,
          name: body.name ?? null,
          added_by: 'admin',
          created_at: '2026-12-04T00:00:00.000Z',
          code: null,
        },
      ];
      return json({ user_id: 'u3', email: body.email }, 201);
    },
    'DELETE workspaces/w1/members/u2': () => {
      state.deletes.push('u2');
      state.members = state.members.filter((m) => m.user_id !== 'u2');
      return { user_id: 'u2' };
    },
    'DELETE workspaces/w1/invites/i1': () => {
      state.deletes.push('i1');
      state.invites = [];
      return { id: 'i1' };
    },
  };
  if (!admin)
    routes['GET me'] = () => ({
      user: { id: 'u1', email: 'ana@example.com' },
      workspaces: [
        {
          id: 'w1',
          name: 'Acme',
          ...(canInvite === undefined ? {} : { can_invite: canInvite }),
        },
      ],
    });
  const booted = boot({
    mode: admin ? undefined : 'member',
    routes,
    hash: '#/workspaces/w1?tab=members',
    session: admin ? { 'gori-admin-key': ADMIN_KEY } : {},
  });
  const copied = [];
  Object.defineProperty(booted.window.navigator, 'clipboard', {
    value: {
      writeText: async (text) => {
        copied.push(text);
      },
    },
    configurable: true,
  });
  return { state, copied, ...booted };
}

const section = (document) => document.querySelector('[data-section=members]');

for (const mode of ['member', 'admin']) {
  test(`${mode}: the Members tab lists members and pending invites, each invite with a copy-link button`, async () => {
    const { app, document, copied } = setup(mode);
    await app.start();
    await waitFor(() => section(document), 'members tab');
    assert.ok(section(document).querySelector('[data-member=u1]'));
    assert.match(section(document).textContent, /bo@example\.com/);
    const copy = section(document).querySelector(
      '[data-invite=i1] [data-action=copy-link]',
    );
    assert.equal(copy.dataset.url, URL1);
    copy.click();
    await waitFor(() => copied.length === 1, 'copied');
    assert.deepEqual(copied, [URL1]);
    await waitFor(
      () => copy.getAttribute('aria-label') === 'Copied',
      'copy feedback',
    );
    assert.equal(
      document.querySelector('[data-tab=members]').getAttribute('aria-current'),
      'page',
    );
  });

  test(`${mode}: inviting posts the email with the page language and shows the new link`, async () => {
    const { app, document, window, state, copied } = setup(mode);
    await app.start();
    await waitFor(() => section(document), 'members tab');
    section(document).querySelector('[data-action=invite]').click();
    const form = await waitFor(
      () => document.querySelector('dialog[open] form'),
      'invite dialog',
    );
    // One footer, in the panel, holding the form's buttons; the submit button still belongs to the form.
    const dialog = document.querySelector('dialog[open]');
    assert.equal(dialog.querySelectorAll('.ds-modal__foot').length, 1);
    assert.equal(
      dialog.querySelector('.ds-modal__foot').parentElement.className,
      'ds-modal__panel',
    );
    assert.equal(
      dialog.querySelector('.ds-modal__foot [type=submit]').form,
      form,
    );
    fill(window, form.querySelector('input[type=email]'), 'dee@example.com');
    submit(window, form);
    const link = await waitFor(
      () => document.querySelector('dialog[open] [data-invite-url]'),
      'new link',
    );
    assert.equal(link.textContent, URL2);
    // The link and its copy button share one row; the footer keeps only Close.
    assert.equal(link.nextElementSibling.dataset.action, 'copy-link');
    assert.ok(
      link.nextElementSibling
        .querySelector('use')
        .getAttribute('href')
        .endsWith('#copy'),
    );
    assert.deepEqual(
      [...dialog.querySelectorAll('.ds-modal__foot button')].map(
        (button) => button.textContent,
      ),
      ['Close'],
    );
    assert.deepEqual(state.posts, [
      ['invite', { email: 'dee@example.com', lang: 'en' }],
    ]);
    document.querySelector('dialog[open] [data-action=copy-link]').click();
    await waitFor(() => copied.includes(URL2), 'copied new link');
    await waitFor(
      () => section(document).querySelector('[data-invite=i2]'),
      'list refreshed',
    );
  });

  test(`${mode}: removing a member and revoking an invite ask for confirmation first`, async () => {
    const { app, document, state } = setup(mode);
    await app.start();
    await waitFor(() => section(document), 'members tab');
    section(document)
      .querySelector('[data-member=u2] [data-action=remove-member]')
      .click();
    const confirm = await waitFor(
      () => document.querySelector('dialog[open] [data-action=confirm]'),
      'confirm',
    );
    assert.match(
      document.querySelector('dialog[open]').textContent,
      /bo@example\.com/,
    );
    assert.deepEqual(state.deletes, []);
    confirm.click();
    await waitFor(() => state.deletes.length === 1, 'deleted');
    await waitFor(
      () => !section(document).querySelector('[data-member=u2]'),
      'row gone',
    );
    section(document)
      .querySelector('[data-invite=i1] [data-action=revoke-invite]')
      .click();
    (
      await waitFor(
        () => document.querySelector('dialog[open] [data-action=confirm]'),
        'confirm revoke',
      )
    ).click();
    await waitFor(() => state.deletes.length === 2, 'revoked');
    assert.deepEqual(state.deletes, ['u2', 'i1']);
  });
}

test('member: no sign-in codes and no Add member action', async () => {
  const { app, document } = setup('member');
  await app.start();
  await waitFor(() => section(document), 'members tab');
  assert.equal(section(document).querySelector('[data-code]'), null);
  assert.equal(
    section(document).querySelector('[data-action=add-member]'),
    null,
  );
});

test('member: the last member cannot remove themselves', async () => {
  const { app, document } = setup('member', {
    members: [
      {
        user_id: 'u1',
        email: 'ana@example.com',
        added_by: 'admin',
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  await app.start();
  await waitFor(() => section(document), 'members tab');
  assert.equal(
    section(document).querySelector(
      '[data-member=u1] [data-action=remove-member]',
    ).disabled,
    true,
  );
});

test('without a public URL the invite dialog says so, and an invite with no link has no copy button', async () => {
  const { app, document, window } = setup('admin', {
    inviteError: 'public_url_not_configured',
    invites: [
      {
        id: 'i1',
        email: 'cy@example.com',
        url: null,
        expires_at: '2026-12-10T00:00:00.000Z',
        code: null,
      },
    ],
  });
  await app.start();
  await waitFor(() => section(document), 'members tab');
  assert.equal(
    section(document).querySelector('[data-invite=i1] [data-action=copy-link]'),
    null,
  );
  section(document).querySelector('[data-action=invite]').click();
  const form = await waitFor(
    () => document.querySelector('dialog[open] form'),
    'invite dialog',
  );
  fill(window, form.querySelector('input[type=email]'), 'dee@example.com');
  submit(window, form);
  await waitFor(
    () =>
      /GORI_PUBLIC_URL/.test(
        form.querySelector('.form-error')?.textContent ?? '',
      ),
    'error message',
  );
  assert.match(
    form.querySelector('.form-error').textContent,
    /public_url_not_configured/,
  );
});

test('admin: each member and invite shows its current sign-in code, and Add member adds at once', async () => {
  const { app, document, window, state } = setup('admin');
  await app.start();
  await waitFor(() => section(document), 'members tab');
  assert.equal(
    section(document).querySelector('[data-member=u1] [data-code]').textContent,
    '482913',
  );
  assert.equal(
    section(document).querySelector('[data-invite=i1] [data-code]').textContent,
    '730016',
  );
  assert.equal(
    section(document).querySelector('[data-member=u2] [data-code]'),
    null,
  );
  section(document).querySelector('[data-action=add-member]').click();
  const form = await waitFor(
    () => document.querySelector('dialog[open] form'),
    'add dialog',
  );
  fill(window, form.querySelector('input[type=email]'), 'eve@example.com');
  submit(window, form);
  await waitFor(
    () => section(document).querySelector('[data-member=u3]'),
    'added',
  );
  assert.deepEqual(state.posts, [['member', { email: 'eve@example.com' }]]);
  assert.equal(document.querySelector('dialog[open]'), null);
});

for (const mode of ['member', 'admin']) {
  test(`${mode}: a name is shown in place of the email, and the email when there is no name`, async () => {
    const { app, document } = setup(mode, {
      members: [
        {
          user_id: 'u1',
          email: 'ana@example.com',
          name: 'Ana Kim',
          added_by: 'admin',
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          user_id: 'u2',
          email: 'bo@example.com',
          name: null,
          added_by: 'u1',
          created_at: '2026-12-02T00:00:00.000Z',
        },
      ],
      invites: [
        {
          id: 'i1',
          email: 'cy@example.com',
          name: 'Cy Lee',
          url: URL1,
          expires_at: '2026-12-10T00:00:00.000Z',
        },
      ],
    });
    await app.start();
    await waitFor(() => section(document), 'members tab');
    const who = (selector) => section(document).querySelector(`${selector} th`);
    assert.equal(who('[data-member=u1]').textContent, 'Ana Kim');
    assert.equal(who('[data-member=u2]').textContent, 'bo@example.com');
    assert.equal(who('[data-invite=i1]').textContent, 'Cy Lee');
    // The operator can still see which address a name belongs to; a row with no name needs no tooltip.
    assert.equal(
      who('[data-member=u1]').getAttribute('title'),
      mode === 'admin' ? 'ana@example.com' : null,
    );
    assert.equal(
      who('[data-invite=i1]').getAttribute('title'),
      mode === 'admin' ? 'cy@example.com' : null,
    );
    assert.equal(who('[data-member=u2]').getAttribute('title'), null);
  });

  test(`${mode}: the invite form takes an optional name`, async () => {
    const { app, document, window, state } = setup(mode);
    await app.start();
    await waitFor(() => section(document), 'members tab');
    section(document).querySelector('[data-action=invite]').click();
    const form = await waitFor(
      () => document.querySelector('dialog[open] form'),
      'invite dialog',
    );
    fill(window, form.querySelector('input[type=email]'), 'dee@example.com');
    fill(window, form.querySelector('input[name=name]'), ' Dee Park ');
    submit(window, form);
    await waitFor(
      () => document.querySelector('dialog[open] [data-invite-url]'),
      'new link',
    );
    assert.deepEqual(state.posts, [
      ['invite', { email: 'dee@example.com', name: 'Dee Park', lang: 'en' }],
    ]);
    await waitFor(
      () =>
        section(document).querySelector('[data-invite=i2] th')?.textContent ===
        'Dee Park',
      'named invite row',
    );
  });
}

test('admin: Add member takes an optional name', async () => {
  const { app, document, window, state } = setup('admin');
  await app.start();
  await waitFor(() => section(document), 'members tab');
  section(document).querySelector('[data-action=add-member]').click();
  const form = await waitFor(
    () => document.querySelector('dialog[open] form'),
    'add dialog',
  );
  fill(window, form.querySelector('input[type=email]'), 'eve@example.com');
  fill(window, form.querySelector('input[name=name]'), 'Eve');
  submit(window, form);
  await waitFor(
    () => section(document).querySelector('[data-member=u3]'),
    'added',
  );
  assert.deepEqual(state.posts, [
    ['member', { email: 'eve@example.com', name: 'Eve' }],
  ]);
  assert.equal(
    section(document)
      .querySelector('[data-member=u3] th')
      .getAttribute('title'),
    'eve@example.com',
  );
});
test('admin mode has no Connect agents tab, and an agents link falls back to the overview', async () => {
  const { app, document } = boot({
    routes: {
      'GET workspaces/w1': () => ({
        id: 'w1',
        name: 'Acme',
        quota: {
          limit: 1,
          source: 'workspace',
          period: '2026-12',
          used: 0,
          remaining: 1,
          resets_at: '2027-01-01T00:00:00.000Z',
        },
        rate_limits: {},
        integrations: [],
      }),
    },
    hash: '#/workspaces/w1?tab=agents',
    session: { 'gori-admin-key': ADMIN_KEY },
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-tab=members]'),
    'workspace',
  );
  assert.equal(document.querySelector('[data-tab=agents]'), null);
  assert.equal(
    document.querySelector('[data-tab=overview]').getAttribute('aria-current'),
    'page',
  );
});

test('a standalone workspace keeps the email invite and has no colleague picker', async () => {
  const { app, document } = setup('member');
  await app.start();
  await waitFor(() => section(document), 'members tab');
  assert.ok(section(document).querySelector('[data-action=invite]'));
  assert.equal(
    section(document).querySelector('[data-action=add-colleague]'),
    null,
  );
});

test('a member on a workspace whose row in me says can_invite: false gets no invite or revoke-invite button; the link stays', async () => {
  const { app, document } = setup('member', { canInvite: false });
  await app.start();
  await waitFor(() => section(document), 'members tab');
  assert.equal(section(document).querySelector('[data-action=invite]'), null);
  assert.equal(
    section(document).querySelector('[data-action=revoke-invite]'),
    null,
  );
  assert.ok(
    section(document).querySelector('[data-invite=i1] [data-action=copy-link]'),
  );
});
