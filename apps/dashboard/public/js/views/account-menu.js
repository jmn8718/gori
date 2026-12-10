import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { popover } from './menu.js';

// The member's account menu at the foot of the sidebar: who is signed in, the workspace in view, and a menu to switch
// workspace, open the Account page or sign out. Rebuilt with the shell on every navigation.
export const initial = (text) => ([...text][0] ?? '').toUpperCase();

// The workspace in view. With one workspace the home page shows it in place, so it is the current one there too.
// The last workspace opened in this session (keyed by the signed-in `me`, so signing out forgets it): pages outside a
// workspace, such as Settings, keep its sections in the sidebar.
const lastOpened = new WeakMap();

export function currentWorkspaceId(ctx, route) {
  if (route.name === 'workspace' || route.name === 'workspace-integration') {
    if (ctx.me) lastOpened.set(ctx.me, route.params.id);
    return route.params.id;
  }
  const last = ctx.me && lastOpened.get(ctx.me);
  if (last && ctx.me.workspaces.some((workspace) => workspace.id === last))
    return last;
  return ctx.me?.workspaces.length === 1 ? ctx.me.workspaces[0].id : null;
}

export function renderAccountMenu(ctx, route) {
  const { t } = ctx.i18n;
  const { user, workspaces } = ctx.me;
  const shown = user.name || user.email;
  const currentId = currentWorkspaceId(ctx, route);
  const current = workspaces.find((workspace) => workspace.id === currentId);

  const button = h(
    'button',
    {
      class: 'account-menu__button',
      type: 'button',
      'data-action': 'account-menu',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-controls': 'account-menu',
    },
    h(
      'span',
      { class: 'account-menu__avatar', 'aria-hidden': 'true' },
      initial(shown),
    ),
    h(
      'span',
      { class: 'account-menu__text' },
      h('span', { class: 'account-menu__name' }, shown),
      current
        ? h('span', { class: 'account-menu__workspace' }, current.name)
        : null,
    ),
    icon('chevrons-up-down'),
  );

  const rows = workspaces.map((workspace) =>
    h(
      'li',
      { role: 'none' },
      h(
        'a',
        {
          class: 'account-menu__item',
          role: 'menuitem',
          href: buildHash('workspace', { id: workspace.id }),
          'data-workspace': workspace.id,
          'aria-current': workspace.id === currentId ? 'true' : null,
        },
        h('span', { class: 'account-menu__label' }, workspace.name),
        workspace.id === currentId ? icon('check') : null,
      ),
    ),
  );
  const empty = h(
    'p',
    { class: 'account-menu__empty', 'data-empty': '', hidden: true },
    t('account.menu.none'),
  );
  const search =
    workspaces.length >= 6
      ? h('input', {
          class: 'ds-control',
          type: 'search',
          'aria-label': t('account.menu.search'),
          placeholder: t('account.menu.search'),
          onInput: (event) => {
            const query = event.currentTarget.value.trim().toLowerCase();
            rows.forEach((row, index) => {
              row.hidden = !workspaces[index].name
                .toLowerCase()
                .includes(query);
            });
            empty.hidden = rows.some((row) => !row.hidden);
          },
        })
      : null;

  const panel = h(
    'div',
    {
      class: 'account-menu__panel',
      id: 'account-menu',
      'data-menu': 'account',
      hidden: true,
    },
    search,
    h(
      'ul',
      {
        class: 'account-menu__list',
        role: 'menu',
        'aria-label': t('account.menu'),
      },
      rows,
      h('li', { role: 'separator', class: 'account-menu__sep' }),
      h(
        'li',
        { role: 'none' },
        h(
          'a',
          {
            class: 'account-menu__item',
            role: 'menuitem',
            href: '#/account',
            'data-action': 'account',
            'aria-current': route.name === 'account' ? 'page' : null,
          },
          icon('user'),
          t('nav.account'),
        ),
      ),
      h(
        'li',
        { role: 'none' },
        h(
          'button',
          {
            class: 'account-menu__item',
            type: 'button',
            role: 'menuitem',
            'data-action': 'signout',
            onClick: () => {
              close();
              ctx.signOut();
            },
          },
          icon('log-out'),
          t('signout'),
        ),
      ),
    ),
    empty,
  );

  const root = h('div', { class: 'account-menu' }, panel, button);
  const { close } = popover(ctx, { root, button, panel, first: () => search });
  return root;
}
