import { h, icon } from '../dom.js';
import { renderAccountMenu, currentWorkspaceId } from './account-menu.js';
import { buildHash, TABS } from '../router.js';

const NAV = [
  {
    route: 'overview',
    hash: '#/',
    icon: 'layout-dashboard',
    key: 'nav.overview',
  },
  {
    route: 'workspaces',
    hash: '#/workspaces',
    icon: 'plug',
    key: 'nav.workspaces',
  },
  {
    route: 'integrations',
    hash: '#/integrations',
    icon: 'link',
    key: 'nav.integrations',
  },
  {
    route: 'executions',
    hash: '#/executions',
    icon: 'activity',
    key: 'nav.executions',
  },
  {
    route: 'audit',
    hash: '#/audit',
    icon: 'rotate-ccw-clock',
    key: 'nav.audit',
  },
];
// Members get the sections of the workspace in view instead of tabs; the account menu switches workspace.
const TAB_ICONS = {
  overview: 'layout-dashboard',
  integrations: 'plug',
  keys: 'key-round',
  webhook: 'send',
  triggers: 'bell',
  members: 'user',
  activity: 'activity',
  approvals: 'shield-check',
  agents: 'terminal',
};

function memberNav(ctx, route) {
  const id = currentWorkspaceId(ctx, route);
  if (!id || route.extension || ['notfound', 'invite'].includes(route.name))
    return { nav: [], section: null };
  // Settings and Account keep the workspace's sections, with none of them current.
  const section = ['settings', 'account'].includes(route.name)
    ? null
    : route.name === 'workspace'
      ? route.query.tab
      : route.name === 'workspace-integration'
        ? 'integrations'
        : 'overview';
  return {
    nav: TABS.map((tab) => ({
      route: tab,
      tab,
      hash: buildHash('workspace', { id }, { tab }),
      icon: TAB_ICONS[tab],
      key: `tab.${tab}`,
    })),
    section,
  };
}
// The workspace detail views belong to the Workspaces entry.
const SECTION = {
  workspace: 'workspaces',
  'workspace-integration': 'workspaces',
  integration: 'integrations',
};

export function renderShell(ctx, route, content, { title } = {}) {
  const { t } = ctx.i18n;
  const member = ctx.mode === 'member';
  const core = member
    ? memberNav(ctx, route)
    : { nav: NAV, section: SECTION[route.name] ?? route.name };
  // Plugins' entries (app.js extensions) follow core's and carry their own label text.
  const nav = [
    ...core.nav,
    ...(ctx.extensions?.nav ?? []).map((item) => ({
      route: item.route,
      hash: `#/${item.route}`,
      icon: item.icon,
      label: item.label?.[ctx.i18n.lang] ?? item.label?.en,
    })),
  ];
  const section = route.extension ? route.name : core.section;
  const current = nav.find((item) => item.route === section);
  // Member workspace pages set their own title (the workspace name) once loaded.
  const titleKey =
    route.name === 'settings'
      ? 'nav.settings'
      : member
        ? ({ account: 'nav.account', notfound: 'page.notfound' }[route.name] ??
          'nav.workspaces')
        : (current?.key ?? 'page.notfound');

  const heading = h(
    'h1',
    { class: 'ds-app__title', id: 'page-title', tabindex: '-1' },
    title ?? (route.extension ? current?.label : null) ?? t(titleKey),
  );
  // The page head shows only on small screens (toggle + title); app.js swaps only the body once the view loads.
  const body = h('div', { class: 'page-body' }, content);
  const main = h(
    'main',
    { class: 'ds-app__main', id: 'main', tabindex: '-1' },
    h(
      'div',
      { class: 'page-head' },
      h(
        'button',
        {
          class:
            'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--md ds-app__toggle',
          type: 'button',
          'aria-controls': 'sidebar',
          'aria-expanded': 'false',
          'aria-label': t('menu.open'),
        },
        icon('menu'),
      ),
      heading,
    ),
    body,
  );

  const element = h(
    'div',
    { class: 'ds-app' },
    h(
      'aside',
      { class: 'ds-app__sidebar', id: 'sidebar', 'aria-label': t('nav.label') },
      h(
        'div',
        { class: 'ds-brand' },
        h(
          'span',
          { class: 'ds-brand__mark', 'aria-hidden': 'true' },
          h('img', { src: 'favicon.svg', alt: '', width: 28, height: 28 }),
        ),
        h(
          'span',
          { class: 'ds-brand__name' },
          ctx.platformName ?? t('app.name'),
        ),
      ),
      h(
        'nav',
        { 'aria-label': t('nav.label') },
        h(
          'ul',
          { class: 'ds-nav' },
          nav.map((item) =>
            h(
              'li',
              {},
              h(
                'a',
                {
                  class: 'ds-nav__link',
                  href: item.hash,
                  'data-tab': item.tab,
                  'aria-current': item.route === section ? 'page' : null,
                },
                icon(item.icon),
                item.label ?? t(item.key),
              ),
            ),
          ),
        ),
      ),
      // Settings sits at the foot of the sidebar, above the account menu.
      h(
        'div',
        { class: 'sidebar-foot' },
        h(
          'a',
          {
            class: 'ds-nav__link',
            href: buildHash('settings'),
            'data-nav': 'settings',
            'aria-current': route.name === 'settings' ? 'page' : null,
          },
          icon('settings'),
          t('nav.settings'),
        ),
        // Members sign out from the account menu.
        member
          ? ctx.me
            ? renderAccountMenu(ctx, route)
            : null
          : h(
              'button',
              {
                class: 'ds-nav__link sidebar-signout',
                type: 'button',
                'data-action': 'signout',
                onClick: () => ctx.signOut(),
              },
              icon('log-out'),
              t('signout'),
            ),
      ),
    ),

    h('div', { class: 'ds-app__scrim', 'aria-hidden': 'true' }),
    main,
  );
  return { element, main: body, heading };
}
