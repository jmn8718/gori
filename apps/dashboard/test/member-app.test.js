import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, fill, json, submit, waitFor } from './helpers.js';

const user = { id: 'u1', email: 'ana@example.com' };
const quota = {
  limit: 1000,
  source: 'workspace',
  period: '2026-12',
  used: 10,
  remaining: 990,
  resets_at: '2027-01-01T00:00:00.000Z',
};
const memberWorkspace = (id) => ({
  id,
  name: `Space ${id}`,
  quota,
  rate_limits: { kakao_search: { limit: 60, used: 0, source: 'env' } },
  integrations: [],
});

// A member API: signed in or not, with the given workspaces. Every call is recorded by boot().
function setup({
  signedIn = false,
  workspaces = [
    { id: 'w1', name: 'Space w1' },
    { id: 'w2', name: 'Space w2' },
  ],
  hash = '',
  path,
  invite = 'ok',
  extra = {},
} = {}) {
  const state = { signedIn, posts: [] };
  const body = (options) => JSON.parse(options.body ?? '{}');
  const routes = {
    'GET me': () =>
      state.signedIn
        ? { user, workspaces }
        : json({ error: 'unauthorized' }, 401),
    'POST sign-in': (url, options) => {
      state.posts.push(['sign-in', body(options)]);
      return json({ sent: true }, 202);
    },
    'POST sign-in/verify': (url, options) => {
      state.posts.push(['verify', body(options)]);
      if (body(options).code !== '12345678')
        return json({ error: 'invalid_code' }, 400);
      state.signedIn = true;
      return { user, workspaces };
    },
    'POST sign-out': () => {
      state.signedIn = false;
      state.posts.push(['sign-out']);
      return new Response(null, { status: 204 });
    },
    'GET invites/tok1': () =>
      !state.signedIn
        ? json({ error: 'unauthorized' }, 401)
        : invite === 'ok'
          ? {
              workspace: { id: 'w9', name: 'Invited Space' },
              email: user.email,
            }
          : json(
              { error: invite },
              invite === 'invite_email_mismatch' ? 403 : 404,
            ),
    'POST invites/tok1/accept': () => {
      state.posts.push(['accept']);
      return { workspace: { id: 'w9', name: 'Invited Space' } };
    },
    'GET workspaces/w1': () => memberWorkspace('w1'),
    'GET workspaces/w9': () => memberWorkspace('w9'),
    ...extra,
  };
  return { state, ...boot({ mode: 'member', routes, hash, path }) };
}

async function signIn({ window, document }, code = '12345678') {
  const email = await waitFor(
    () => document.querySelector('input[type=email]'),
    'email field',
  );
  fill(window, email, user.email);
  submit(window, email.form);
  const codeInput = await waitFor(
    () => document.querySelector('input[name=code]'),
    'code field',
  );
  fill(window, codeInput, code);
  submit(window, codeInput.form);
}

const noAdminCalls = (calls) => {
  assert.equal(
    calls.filter(({ url }) => String(url).includes('/v1/admin/')).length,
    0,
    'no /v1/admin/ call',
  );
  assert.equal(
    calls.filter(({ options }) => options.headers?.Authorization).length,
    0,
    'no Authorization header',
  );
};

test('signed out, the member app asks for an email, then a code; a wrong code is refused and the right one lists workspaces', async () => {
  const page = setup();
  const { app, document, state, calls } = page;
  await app.start();
  assert.ok(document.querySelector('input[type=email]'));
  assert.equal(document.querySelector('#admin-key'), null);

  await signIn(page, '00000000');
  await waitFor(
    () => /not correct/i.test(document.body.textContent),
    'invalid code message',
  );
  assert.doesNotMatch(
    document.querySelector('[role=alert]').textContent,
    /invalid_code/,
  );
  assert.deepEqual(state.posts[0], [
    'sign-in',
    { email: user.email, lang: 'en' },
  ]);
  assert.equal(state.signedIn, false);

  const codeInput = document.querySelector('input[name=code]');
  fill(page.window, codeInput, '12345678');
  submit(page.window, codeInput.form);
  await waitFor(
    () => document.querySelector('.ds-app__main [data-workspace=w2]'),
    'workspace list',
  );
  assert.match(document.body.textContent, /Space w1/);
  assert.equal(state.posts.at(-1)[1].code, '12345678');
  noAdminCalls(calls);
});

test('a member with one workspace goes straight to it', async () => {
  const { app, document, window, calls } = setup({
    signedIn: true,
    workspaces: [{ id: 'w1', name: 'Space w1' }],
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-tab=members]'),
    'workspace tabs',
  );
  assert.equal(window.location.hash, '#/workspaces/w1');
  // The bar names the section; the workspace is named in the account menu.
  assert.equal(document.querySelector('h1').textContent, 'Overview');
  assert.equal(
    document.querySelector('.account-menu__workspace').textContent,
    'Space w1',
  );
  noAdminCalls(calls);
});

test('the member shell has no Workspaces link, Settings above the account menu, and sign-out in the account menu', async () => {
  const { app, document } = setup({
    signedIn: true,
    extra: {
      'GET config.json': () => ({ name: 'Acme Gori' }),
      'GET me': () => ({
        user,
        workspaces: [
          { id: 'w1', name: 'Space w1' },
          { id: 'w2', name: 'Space w2' },
        ],
      }),
    },
  });
  await app.start();
  // With several workspaces and none open, the sidebar has no sections: the account menu picks one.
  assert.deepEqual([...document.querySelectorAll('.ds-nav .ds-nav__link')], []);
  assert.doesNotMatch(
    document.querySelector('.ds-app__sidebar').textContent,
    /Workspaces/,
  );
  assert.equal(
    document.querySelector('.ds-brand__name').textContent,
    'Acme Gori',
  );
  assert.equal(document.querySelector('.ds-app__bar'), null, 'no top bar');
  assert.equal(
    document.querySelectorAll('[data-action=signout]').length,
    1,
    'sign-out only in the account menu',
  );
  const foot = document.querySelector('.ds-app__sidebar .sidebar-foot');
  assert.deepEqual(
    [...foot.children].map(
      (child) => child.getAttribute('data-nav') ?? child.className,
    ),
    ['settings', 'account-menu'],
    'Settings sits just above the account menu',
  );
  assert.ok(
    document.querySelector(
      '.ds-app__sidebar [data-menu=account] [data-action=signout]',
    ),
  );
});

test('Settings keeps the sections of the workspace last opened in the sidebar, none of them current', async () => {
  const { app, document, window } = setup({
    signedIn: true,
    hash: '#/workspaces/w2?tab=keys',
  });
  await app.start();
  await waitFor(
    () => document.querySelector('.ds-nav [data-tab=keys][aria-current=page]'),
    'workspace sections',
  );
  window.location.hash = '#/settings';
  await waitFor(
    () => document.querySelector('[data-nav=settings][aria-current=page]'),
    'settings page',
  );
  const links = [...document.querySelectorAll('.ds-nav .ds-nav__link')];
  assert.ok(links.length > 0, 'the sections stay');
  assert.ok(
    links.every((link) =>
      link.getAttribute('href').startsWith('#/workspaces/w2'),
    ),
    'of the workspace last opened',
  );
  assert.equal(document.querySelector('.ds-nav [aria-current=page]'), null);
});

test('a workspace lists its sections in the sidebar instead of tabs', async () => {
  const { app, document } = setup({
    signedIn: true,
    hash: '#/workspaces/w1?tab=keys',
  });
  await app.start();
  await waitFor(
    () => document.querySelector('.ds-nav__link[aria-current=page]'),
    'sidebar sections',
  );
  assert.deepEqual(
    [...document.querySelectorAll('.ds-nav .ds-nav__link')].map((link) =>
      link.getAttribute('href'),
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
    ].map((tab) => `#/workspaces/w1?tab=${tab}`),
  );
  assert.equal(
    document.querySelector('.ds-nav__link[aria-current=page]').dataset.tab,
    'keys',
  );
  assert.equal(document.querySelector('.workspace-tabs'), null);
  assert.doesNotMatch(
    document.querySelector('.ds-app__sidebar nav').textContent,
    /Workspaces/,
  );
});

const openMenu = async (window, document) => {
  const button = await waitFor(
    () => document.querySelector('[data-action=account-menu]'),
    'account menu button',
  );
  button.click();
  return {
    button,
    panel: document.getElementById(button.getAttribute('aria-controls')),
  };
};
const signOutFromMenu = async (window, document) => {
  await openMenu(window, document);
  document.querySelector('[data-menu=account] [data-action=signout]').click();
};

test('the account menu button shows the initial and the name, else the email, and the current workspace', async () => {
  const named = setup({
    signedIn: true,
    hash: '#/workspaces/w1',
    extra: {
      'GET me': () => ({
        user: { ...user, name: 'bo Park' },
        workspaces: [
          { id: 'w1', name: 'Space w1' },
          { id: 'w2', name: 'Space w2' },
        ],
      }),
    },
  });
  await named.app.start();
  const button = await waitFor(
    () => named.document.querySelector('[data-action=account-menu]'),
    'menu button',
  );
  assert.equal(button.querySelector('.account-menu__avatar').textContent, 'B');
  assert.equal(
    button.querySelector('.account-menu__name').textContent,
    'bo Park',
  );
  assert.equal(
    button.querySelector('.account-menu__workspace').textContent,
    'Space w1',
  );
  assert.equal(button.getAttribute('aria-haspopup'), 'menu');
  assert.equal(button.getAttribute('aria-expanded'), 'false');

  const plain = setup({ signedIn: true });
  await plain.app.start();
  const fallback = await waitFor(
    () => plain.document.querySelector('[data-action=account-menu]'),
    'menu button',
  );
  assert.equal(
    fallback.querySelector('.account-menu__avatar').textContent,
    'A',
  );
  assert.equal(
    fallback.querySelector('.account-menu__name').textContent,
    'ana@example.com',
  );
  // On the workspace list no workspace is current.
  assert.equal(fallback.querySelector('.account-menu__workspace'), null);
});

test('the account menu checks the current workspace, switches workspace, and opens the Account page', async () => {
  const { app, document, window } = setup({
    signedIn: true,
    hash: '#/workspaces/w1',
    extra: { 'GET workspaces/w2': () => memberWorkspace('w2') },
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-tab=members]'),
    'workspace',
  );
  const { button, panel } = await openMenu(window, document);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.hidden, false);
  assert.equal(
    panel.querySelector('input[type=search]'),
    null,
    'no search for few workspaces',
  );
  const rows = [...panel.querySelectorAll('[data-workspace]')];
  assert.deepEqual(
    rows.map((row) => [
      row.dataset.workspace,
      row.getAttribute('aria-current'),
      Boolean(row.querySelector('.ds-icon')),
    ]),
    [
      ['w1', 'true', true],
      ['w2', null, false],
    ],
  );
  assert.equal(
    panel.querySelector('[data-action=account]').getAttribute('href'),
    '#/account',
  );
  panel.querySelector('[data-workspace=w2]').click();
  await waitFor(() => window.location.hash === '#/workspaces/w2', 'navigated');
  await waitFor(
    () =>
      document.querySelector('.account-menu__workspace')?.textContent ===
      'Space w2',
    'workspace w2',
  );
  assert.equal(
    document.querySelector('.account-menu__workspace').textContent,
    'Space w2',
  );
});

test('the account menu closes on Escape and on an outside click, and Escape returns focus to the button', async () => {
  const { app, document, window } = setup({ signedIn: true });
  await app.start();
  const { button, panel } = await openMenu(window, document);
  assert.equal(document.activeElement, panel.querySelector('[role=menuitem]'));
  document.activeElement.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
  );
  assert.equal(
    document.activeElement,
    panel.querySelectorAll('[role=menuitem]')[1],
  );
  document.activeElement.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  assert.equal(panel.hidden, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, button);

  button.click();
  assert.equal(panel.hidden, false);
  document.querySelector('h1').click();
  assert.equal(panel.hidden, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
});

test('with six or more workspaces the account menu has a search box that filters the list', async () => {
  const workspaces = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'].map(
    (name, index) => ({ id: `w${index + 1}`, name }),
  );
  const { app, document, window } = setup({ signedIn: true, workspaces });
  await app.start();
  const { panel } = await openMenu(window, document);
  const search = panel.querySelector('input[type=search]');
  assert.equal(document.activeElement, search);
  const visible = () =>
    [...panel.querySelectorAll('[data-workspace]')]
      .filter((row) => !row.closest('li').hidden)
      .map((row) => row.textContent);
  assert.equal(visible().length, 6);
  fill(window, search, 'ta');
  assert.deepEqual(visible(), ['Beta', 'Delta', 'Zeta']);
  fill(window, search, 'nothing');
  assert.deepEqual(visible(), []);
  assert.equal(panel.querySelector('[data-empty]').hidden, false);
});

test('signing out from the account menu posts sign-out and shows sign-in', async () => {
  const page = setup({ signedIn: true });
  const { app, document, state } = page;
  await app.start();
  await signOutFromMenu(page.window, document);
  await waitFor(() => document.querySelector('input[type=email]'), 'sign-in');
  assert.deepEqual(state.posts.at(-1), ['sign-out']);
});

test('a sign-out that fails keeps the member signed in and says so; a 401 means already signed out', async () => {
  for (const failure of [
    () => {
      throw new TypeError('fetch failed');
    },
    () => json({ error: 'internal_error' }, 500),
  ]) {
    const { app, document, window } = setup({
      signedIn: true,
      extra: { 'POST sign-out': failure },
    });
    await app.start();
    await waitFor(
      () => document.querySelector('.ds-app__main [data-workspace=w1]'),
      'workspace list',
    );
    await signOutFromMenu(window, document);
    const alert = await waitFor(
      () => document.querySelector('[data-error=signout]'),
      'sign-out error',
    );
    assert.match(alert.textContent, /Could not sign out/);
    assert.equal(document.querySelector('input[type=email]'), null);
    assert.ok(document.querySelector('.ds-app__main [data-workspace=w1]'));
  }
  const gone = setup({
    signedIn: true,
    extra: { 'POST sign-out': () => json({ error: 'unauthorized' }, 401) },
  });
  await gone.app.start();
  await waitFor(
    () => gone.document.querySelector('[data-action=account-menu]'),
    'shell',
  );
  await signOutFromMenu(gone.window, gone.document);
  await waitFor(
    () => gone.document.querySelector('input[type=email]'),
    'sign-in',
  );
  assert.equal(gone.document.querySelector('[data-error=signout]'), null);
});

test('the fake member API answers sign-out with 204, which signs out', async () => {
  const { app, document, window, calls } = boot({
    mode: 'member',
    routes: {
      'GET me': () => ({
        user,
        workspaces: [
          { id: 'w1', name: 'Space w1' },
          { id: 'w2', name: 'Space w2' },
        ],
      }),
    },
  });
  await app.start();
  await signOutFromMenu(window, document);
  await waitFor(() => document.querySelector('input[type=email]'), 'sign-in');
  assert.equal(document.querySelector('[data-error=signout]'), null);
  assert.ok(
    calls.some(
      ({ url, options }) =>
        url === '/v1/dashboard/sign-out' && options.method === 'POST',
    ),
  );
});

test('signed out, the dashboard moves to the sign-in page at /, keeping the page, and signing in returns to /dashboard/', async () => {
  const page = setup({ hash: '#/workspaces/w1?tab=keys' });
  const { app, document, window } = page;
  await app.start();
  await waitFor(() => document.querySelector('input[type=email]'), 'sign-in');
  assert.equal(window.location.pathname, '/');
  assert.equal(window.location.hash, '#/workspaces/w1?tab=keys');
  assert.equal(document.querySelector('.ds-app__sidebar'), null);
  await signIn(page);
  await waitFor(
    () => document.querySelector('.ds-nav__link[aria-current=page]'),
    'dashboard',
  );
  assert.equal(window.location.pathname, '/dashboard/');
  assert.equal(window.location.hash, '#/workspaces/w1?tab=keys');
});

test('a member section is the page title and is not repeated as a heading in the content', async () => {
  const { app, document } = setup({
    signedIn: true,
    hash: '#/workspaces/w1?tab=members',
    extra: {
      'GET workspaces/w1/members': () => ({ members: [], invites: [] }),
    },
  });
  await app.start();
  const section = await waitFor(
    () => document.querySelector('[data-section=members]'),
    'members',
  );
  assert.equal(document.querySelector('h1').textContent, 'Members');
  assert.equal(section.getAttribute('aria-label'), 'Members');
  assert.ok(
    ![...section.querySelectorAll('h2')].some(
      (heading) => heading.textContent === 'Members',
    ),
  );
});

test('the member Overview shows no workspace id and never prints null', async () => {
  for (const limit of [null, 100]) {
    const { app, document } = setup({
      signedIn: true,
      hash: '#/workspaces/w1',
      extra: {
        'GET workspaces/w1': () => ({
          ...memberWorkspace('w1'),
          quota: {
            used: 0,
            limit,
            remaining: limit,
            period: '2026-12',
            resets_at: '2027-01-01T00:00:00Z',
            source: limit ? 'workspace' : null,
          },
        }),
      },
    });
    await app.start();
    const main = await waitFor(
      () =>
        document
          .querySelector('.ds-app__main [data-section=quota]')
          ?.closest('.ds-app__main'),
      'overview',
    );
    assert.equal(main.querySelector('[data-field=workspace-id]'), null);
    assert.doesNotMatch(main.textContent, /null/); // text nodes run together, so no word boundaries
  }
});

test('opening / with a session goes straight to /dashboard/', async () => {
  const { app, document, window } = setup({ signedIn: true, path: '/' });
  await app.start();
  await waitFor(() => document.querySelector('.ds-app__sidebar'), 'dashboard');
  assert.equal(window.location.pathname, '/dashboard/');
  assert.equal(document.querySelector('input[type=email]'), null);
});

test('opening / without a session shows the sign-in form there', async () => {
  const { app, document, window } = setup({ path: '/' });
  await app.start();
  await waitFor(() => document.querySelector('input[type=email]'), 'sign-in');
  assert.equal(window.location.pathname, '/');
});

test('an invite link opened signed out signs in, returns to the invite, and accepting opens the workspace', async () => {
  const page = setup({ hash: '#/invite/tok1' });
  const { app, document, window, state, calls } = page;
  await app.start();
  await signIn(page);
  const accept = await waitFor(
    () => document.querySelector('[data-action=accept-invite]'),
    'invite page',
  );
  // The invite stands alone like sign-in: no sidebar, bar or account menu.
  assert.ok(accept.closest('.signin__card'));
  assert.equal(
    document.querySelector(
      '.ds-app__sidebar, .ds-app__bar, [data-action=account-menu]',
    ),
    null,
  );
  assert.equal(document.querySelector('h1').textContent, 'Invitation');
  assert.match(document.body.textContent, /Invited Space/);
  assert.match(document.body.textContent, /ana@example\.com/);
  accept.click();
  await waitFor(
    () => window.location.hash === '#/workspaces/w9',
    'workspace opened',
  );
  await waitFor(
    () =>
      document.querySelector('.account-menu__workspace')?.textContent ===
        'Invited Space' &&
      document.querySelector('h1').textContent === 'Overview',
    'workspace opened',
  );
  assert.ok(
    document.querySelector('.ds-app__sidebar'),
    'the dashboard opens on the workspace',
  );
  assert.deepEqual(state.posts.at(-1), ['accept']);
  noAdminCalls(calls);
});

test('an invite for another email says so and offers sign-out', async () => {
  const { app, document, state } = setup({
    signedIn: true,
    hash: '#/invite/tok1',
    invite: 'invite_email_mismatch',
  });
  await app.start();
  const signOut = await waitFor(
    () => document.querySelector('.signin__card [data-action=invite-signout]'),
    'sign out button',
  );
  assert.match(document.body.textContent, /different email address/);
  assert.doesNotMatch(document.body.textContent, /invite_email_mismatch/);
  assert.equal(document.querySelector('[data-action=accept-invite]'), null);
  signOut.click();
  await waitFor(() => document.querySelector('input[type=email]'), 'sign-in');
  assert.deepEqual(state.posts.at(-1), ['sign-out']);
  // Every sign-out goes to the sign-in page at /, with no page carried over.
  assert.equal(document.defaultView.location.pathname, '/');
  assert.equal(document.defaultView.location.hash, '');
});

test('an expired invite says so, without the error code', async () => {
  const { app, document } = setup({
    signedIn: true,
    hash: '#/invite/tok1',
    invite: 'invite_not_found',
  });
  await app.start();
  await waitFor(
    () => /has expired/.test(document.body.textContent),
    'not found',
  );
  assert.doesNotMatch(document.body.textContent, /invite_not_found/);
  assert.equal(document.querySelector('[data-action=accept-invite]'), null);
});

test('the member overview shows quota and rate limits with no edit actions', async () => {
  const { app, document, calls } = setup({
    signedIn: true,
    hash: '#/workspaces/w1',
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-section=quota]'),
    'overview',
  );
  assert.equal(document.querySelector('[data-section=subscription]'), null);
  assert.ok(document.querySelector('[data-section=rate]'));
  assert.equal(document.querySelector('[data-action=set-quota]'), null);
  assert.deepEqual(
    [...document.querySelectorAll('[data-tab]')].map((tab) => tab.dataset.tab),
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
  noAdminCalls(calls);
});

test('a session that expires on a member page returns to sign-in with a message', async () => {
  const { app, document, state } = setup({
    signedIn: true,
    hash: '#/workspaces/w1',
    extra: { 'GET workspaces/w1': () => json({ error: 'unauthorized' }, 401) },
  });
  await app.start();
  await waitFor(() => document.querySelector('input[type=email]'), 'sign-in');
  assert.match(document.body.textContent, /expired/);
  assert.equal(state.signedIn, true);
});

test('member sign-out and a member 401 leave the admin key of this tab in place', async () => {
  const key = { 'gori-admin-key': 'kept-admin-key' };
  const signedOut = setup({ signedIn: true });
  signedOut.window.sessionStorage.setItem(
    'gori-admin-key',
    key['gori-admin-key'],
  );
  await signedOut.app.start();
  await signOutFromMenu(signedOut.window, signedOut.document);
  await waitFor(
    () => signedOut.document.querySelector('input[type=email]'),
    'sign-in',
  );
  assert.equal(
    signedOut.window.sessionStorage.getItem('gori-admin-key'),
    'kept-admin-key',
  );

  const expired = setup({
    signedIn: true,
    hash: '#/workspaces/w1',
    extra: { 'GET workspaces/w1': () => json({ error: 'unauthorized' }, 401) },
  });
  expired.window.sessionStorage.setItem('gori-admin-key', 'kept-admin-key');
  await expired.app.start();
  await waitFor(
    () => expired.document.querySelector('input[type=email]'),
    'sign-in',
  );
  assert.equal(
    expired.window.sessionStorage.getItem('gori-admin-key'),
    'kept-admin-key',
  );
  noAdminCalls(expired.calls);
});

test('a member can connect a provider the workspace has its own OAuth app for', async () => {
  const workspace = {
    ...memberWorkspace('w1'),
    integrations: [
      {
        id: 'google',
        kind: 'oauth',
        allowed: true,
        key_source: null,
        uses: 'own',
        platform_available: false,
      },
    ],
  };
  const ownApp = {
    id: 'google',
    title: 'Google',
    configured: true,
    client_id: 'own',
    scopes: [],
    allowed_scopes: ['openid'],
    redirect_uri: 'https://x/cb',
    connections: 0,
  };
  const { app, document, calls } = setup({
    signedIn: true,
    hash: '#/workspaces/w1/integrations/google',
    extra: {
      'GET workspaces/w1': () => workspace,
      'GET workspaces/w1/connections': () => [],
      'GET workspaces/w1/oauth-apps': () => [ownApp],
      'GET tools': () => [],
      'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
      'GET workspaces/w2/tool-policies': () => ({ policies: [] }),
    },
  });
  await app.start();
  await waitFor(
    () =>
      document.querySelector(
        '[data-section=workspace-key] [data-action=connect-own]',
      ),
    'connect with the own app',
  );
  assert.equal(
    document.querySelector('[data-section=header] [data-action=connect]'),
    null,
    'no Gori app to connect with',
  );
  noAdminCalls(calls);
});

test('the home page and the invite mismatch name the member by name, else by email', async () => {
  const named = { ...user, name: 'Ana Kim' };
  const home = setup({
    signedIn: true,
    extra: {
      'GET me': () => ({
        user: named,
        workspaces: [
          { id: 'w1', name: 'Space w1' },
          { id: 'w2', name: 'Space w2' },
        ],
      }),
    },
  });
  await home.app.start();
  await waitFor(
    () => home.document.querySelector('.ds-app__main [data-workspace=w1]'),
    'workspace list',
  );
  assert.match(
    home.document.querySelector('.ds-app__main').textContent,
    /Signed in as Ana Kim\./,
  );
  const plain = setup({ signedIn: true });
  await plain.app.start();
  await waitFor(
    () => plain.document.querySelector('.ds-app__main [data-workspace=w1]'),
    'workspace list',
  );
  assert.match(
    plain.document.querySelector('.ds-app__main').textContent,
    /Signed in as ana@example\.com\./,
  );

  const mismatch = setup({
    signedIn: true,
    hash: '#/invite/tok1',
    invite: 'invite_email_mismatch',
    extra: { 'GET me': () => ({ user: named, workspaces: [] }) },
  });
  await mismatch.app.start();
  await waitFor(
    () => mismatch.document.querySelector('[data-action=invite-signout]'),
    'mismatch',
  );
  assert.match(
    mismatch.document.querySelector('.signin__card').textContent,
    /signed in as Ana Kim\./,
  );
});

test('the Account page shows the email read-only and saves, then clears, the name', async () => {
  const patches = [];
  let current = { ...user, name: null };
  const page = setup({
    signedIn: true,
    hash: '#/account',
    extra: {
      'GET me': () => ({
        user: current,
        workspaces: [{ id: 'w1', name: 'Space w1' }],
      }),
      'PATCH me': (url, options) => {
        const { name } = JSON.parse(options.body);
        patches.push(name);
        if (name === 'bad') return json({ error: 'invalid_input' }, 400);
        current = { ...current, name: name.trim() || null };
        return current;
      },
    },
  });
  const { app, document, window, calls } = page;
  await app.start();
  const form = await waitFor(
    () => document.querySelector('form[data-form=account]'),
    'account form',
  );
  assert.equal(document.querySelector('h1').textContent, 'Account');
  assert.equal(
    document.querySelector('.ds-nav__link[aria-current=page]'),
    null,
  );
  assert.equal(
    document
      .querySelector('[data-menu=account] [data-action=account]')
      .getAttribute('aria-current'),
    'page',
  );
  const email = form.querySelector('input[type=email]');
  assert.deepEqual([email.value, email.readOnly], ['ana@example.com', true]);
  const name = form.querySelector('input[name=name]');
  assert.equal(name.value, '');

  fill(window, name, 'bad');
  submit(window, form);
  await waitFor(
    () => /invalid_input/.test(form.querySelector('.form-error').textContent),
    'error shown',
  );

  fill(window, name, 'Ana Kim');
  submit(window, form);
  await waitFor(() => /Saved/.test(form.textContent), 'saved');
  assert.equal(app.ctx.me.user.name, 'Ana Kim');
  assert.equal(
    document.querySelector('.account-menu__name').textContent,
    'Ana Kim',
  );
  assert.equal(
    document.querySelector('.account-menu__avatar').textContent,
    'A',
  );
  assert.equal(form.querySelector('.form-error').textContent, '');

  fill(window, name, '');
  submit(window, form);
  await waitFor(() => patches.length === 3, 'cleared');
  assert.deepEqual(patches, ['bad', 'Ana Kim', '']);
  await waitFor(() => app.ctx.me.user.name === null, 'name cleared');
  noAdminCalls(calls);
});

test('the Connect agents tab shows the MCP URL and snippets built from the origin, with a placeholder key and working copy buttons', async () => {
  const page = setup({ signedIn: true, hash: '#/workspaces/w1?tab=agents' });
  const { app, document, window, calls } = page;
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    value: {
      writeText: async (text) => {
        copied.push(text);
      },
    },
    configurable: true,
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-panel=agents]'),
    'agents panel',
  );
  const origin = window.location.origin;
  assert.equal(
    document.querySelector('[data-tab=agents]').getAttribute('aria-current'),
    'page',
  );
  assert.equal(
    document.querySelector('[data-field=mcp-url]').textContent,
    `${origin}/mcp`,
  );
  const snippets = Object.fromEntries(
    [...document.querySelectorAll('[data-snippet]')].map((el) => [
      el.dataset.snippet,
      el,
    ]),
  );
  assert.deepEqual(Object.keys(snippets), [
    'claude-code',
    'mcp-servers',
    'http',
  ]);
  const text = (name) => snippets[name].querySelector('pre code').textContent;
  assert.equal(
    text('claude-code'),
    `claude mcp add --transport http gori ${origin}/mcp \\\n  --header "Authorization: Bearer <YOUR_KEY>"`,
  );
  assert.deepEqual(JSON.parse(text('mcp-servers')), {
    mcpServers: {
      gori: {
        url: `${origin}/mcp`,
        headers: { Authorization: 'Bearer <YOUR_KEY>' },
      },
    },
  });
  assert.equal(
    text('http'),
    `curl ${origin}/v1/tools \\\n  -H "Authorization: Bearer <YOUR_KEY>"`,
  );
  for (const name of Object.keys(snippets))
    assert.match(text(name), /<YOUR_KEY>/);
  assert.equal(
    snippets['claude-code'].querySelector('pre code').children.length,
    0,
    'text node only',
  );
  assert.equal(
    document.querySelector(
      '[data-panel=agents] a[href="#/workspaces/w1?tab=keys"]',
    )?.textContent,
    'Create a key on the API keys tab',
  );

  // Examples are design-system code blocks; copy buttons are icon-only with the copy icon.
  for (const snippet of Object.values(snippets))
    assert.ok(
      snippet.classList.contains('ds-code') &&
        snippet.querySelector('.ds-code__bar [data-copy]'),
    );
  for (const button of document.querySelectorAll('[data-copy]')) {
    assert.equal(button.textContent.trim(), '');
    assert.equal(button.getAttribute('aria-label'), 'Copy');
    assert.ok(
      button.querySelector('use').getAttribute('href').endsWith('#copy'),
    );
  }
  document.querySelector('[data-copy=mcp-url]').click();
  snippets.http.querySelector('[data-copy]').click();
  await waitFor(() => copied.length === 2, 'copies');
  await waitFor(
    () =>
      document
        .querySelector('[data-copy=mcp-url]')
        .getAttribute('aria-label') === 'Copied',
    'copy feedback',
  );
  assert.deepEqual(copied, [`${origin}/mcp`, text('http')]);
  assert.equal(
    calls.filter(({ url }) => String(url).includes('/keys')).length,
    0,
    'no key is fetched',
  );
  noAdminCalls(calls);
});

test('the account menu shows the current workspace on the integration page', async () => {
  const { app, document } = setup({
    signedIn: true,
    hash: '#/workspaces/w2/integrations/kakao_search',
    extra: {
      'GET workspaces/w2': () => ({
        ...memberWorkspace('w2'),
        integrations: [
          {
            id: 'kakao_search',
            kind: 'platform_key',
            allowed: true,
            key_source: null,
            uses: 'platform',
          },
        ],
      }),
      'GET tools': () => [],
      'GET workspaces/w1/tool-policies': () => ({ policies: [] }),
      'GET workspaces/w2/tool-policies': () => ({ policies: [] }),
      'GET providers': () => [],
      'GET workspaces/w2/credentials': () => [],
    },
  });
  await app.start();
  await waitFor(
    () => document.querySelector('[data-page=workspace-integration]'),
    'integration page',
  );
  assert.equal(
    document.querySelector('.account-menu__workspace').textContent,
    'Space w2',
  );
});

test("a member's workspace overview reads its own calls, never the operator routes, and a row opens the call on Activity", async () => {
  const { app, document, window, calls } = setup({
    signedIn: true,
    hash: '#/workspaces/w1',
    extra: {
      'GET workspaces/w1/usage': (url) =>
        String(url).includes('by=tool')
          ? [{ key: 'kakao_search.search_places', count: 2 }]
          : [{ key: '2026-12-01', count: 2 }],
      'GET workspaces/w1/executions': () => ({
        items: [
          {
            id: 'ex-7',
            outcome: 'error',
            error_code: 'provider_error',
            tool_id: 'kakao_search.search_places',
            started_at: '2026-12-01T10:00:00.000Z',
          },
        ],
        next_cursor: null,
      }),
    },
  });
  await app.start();
  const row = await waitFor(
    () =>
      document.querySelector(
        '[data-section=recent-activity] [data-execution=ex-7]',
      ),
    'recent row',
  );
  const paths = calls.map((call) => String(call.url ?? call));
  assert.ok(
    paths.some((path) => path.includes('/workspaces/w1/executions?limit=20')),
    paths.join('\n'),
  );
  assert.ok(
    !paths.some((path) => /\/v1\/dashboard\/usage|\/v1\/admin\//.test(path)),
    'no operator route',
  );
  row.click();
  assert.equal(window.location.hash, '#/workspaces/w1?tab=activity&id=ex-7');
});

test('Settings lets a member set the workspace approval default, posting null, required or none', async () => {
  const puts = [];
  const { app, document, window } = setup({
    signedIn: true,
    hash: '#/settings',
    workspaces: [{ id: 'w1', name: 'Space w1' }],
    extra: {
      'GET workspaces/w1/tool-policies': () => ({
        policies: [],
        workspace_default: 'required',
        instance_default: null,
      }),
      'PUT workspaces/w1/approval-default': (url, options) => {
        puts.push(JSON.parse(options.body));
        return { approval: 'none' };
      },
    },
  });
  await app.start();
  const select = await waitFor(
    () => document.querySelector('select[data-action=approval-default]'),
    'approval default',
  );
  assert.deepEqual(
    [...select.options].map((option) => [option.value, option.textContent]),
    [
      ['default', 'Default'],
      ['required', 'Always ask the account owner'],
      ['none', 'Never ask'],
    ],
  );
  assert.equal(select.value, 'required');
  for (const value of ['none', 'default', 'required']) {
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => puts.length, 'request');
    await waitFor(() => !select.disabled, 'saved');
  }
  assert.deepEqual(puts, [
    { approval: 'none' },
    { approval: null },
    { approval: 'required' },
  ]);
});
