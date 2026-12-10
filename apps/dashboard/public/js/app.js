// Boots the dashboard: session, API client, i18n, theme and a tiny router. One render at a time: a newer navigation
// aborts the previous one's requests, and a result that arrives after navigating away is discarded.
// `mode: 'member'` is the member app at /dashboard/: its session is an HttpOnly cookie checked with GET me, its API is
// /v1/dashboard/, and it never sends the admin key.
import { createApi } from './api.js';
import { buildHash, extensionRoute, parseHash } from './router.js';
import { createSession } from './session.js';
import { createI18n } from './i18n.js';
import { createTheme } from './theme.js';
import { clear, h } from './dom.js';
import en from './locales/en.js';
import ko from './locales/ko.js';
import defaultViews, { memberViews } from './views/index.js';
import { renderShell } from './views/shell.js';
import { renderSignin } from './views/signin.js';
import { renderMemberSignin } from './views/member-signin.js';
import { closeAllDialogs } from './views/dialog.js';
import { errorState, skeletonRows } from './views/states.js';

const DASHBOARD_BASE = '/dashboard';

// `load` imports a plugin's dashboard module (see start); injectable for tests.
export function createApp({
  mode = 'admin',
  document,
  window,
  fetch,
  storage,
  languages = [],
  views,
  redirect = (url) => window.location.assign(url),
  load = (url) => import(url),
}) {
  const member = mode === 'member';
  views ??= member ? memberViews : defaultViews;
  const session = createSession(storage.session);
  // Copies, so a plugin module's strings (its `messages`) join this app's catalogs only.
  const catalogs = { en: { ...en }, ko: { ...ko } };
  const i18n = createI18n({ catalogs, storage: storage.local, languages });
  const theme = createTheme({ document, window, storage: storage.local });
  theme.apply();
  document.documentElement.setAttribute('lang', i18n.lang);

  let navigation = 0;
  let controller = null;
  let rendered = null;
  let heading = null;

  const mount = (element) => {
    const root = document.getElementById('app');
    clear(root);
    root.append(element);
  };
  // A member request never carries the admin key, even one left in this tab's sessionStorage by /admin/.
  const makeApi = (getKey, onUnauthorized) =>
    createApi({
      fetch: (...args) => fetch(...args),
      base: member ? '/v1/dashboard/' : '/v1/admin/',
      getKey: member ? () => null : getKey,
      onUnauthorized,
    });
  const stop = ({ force = false } = {}) => {
    navigation += 1;
    controller?.abort();
    controller = null;
    closeAllDialogs(document, { force });
  };

  // Members sign in at the site root (/) and use the dashboard at /dashboard/. Both pages run this app, so moving
  // between them only rewrites the address; the hash (an invite, say) goes along.
  const moveTo = (path) => {
    if (window.location.pathname !== path)
      window.history.replaceState(null, '', `${path}${window.location.hash}`);
  };

  function showSignin(messageKey) {
    stop({ force: true });
    if (member) moveTo('/');
    const view = (member ? renderMemberSignin : renderSignin)(ctx, {
      messageKey,
    });
    mount(view.element);
    view.heading.focus();
  }

  function showSignOutError() {
    const main = document.querySelector('#main .page-body');
    if (!main) return;
    main.querySelector('[data-error=signout]')?.remove();
    main.prepend(
      h(
        'div',
        {
          class: 'ds-alert ds-alert--danger',
          role: 'alert',
          'data-error': 'signout',
        },
        h('p', { class: 'ds-alert__body' }, i18n.t('signout.failed')),
      ),
    );
  }

  const ctx = {
    mode,
    document,
    i18n,
    session,
    theme,
    makeApi,
    // Browser-only preferences, such as a closed hint card.
    prefs: storage.local,
    // The signed-in member ({ user, workspaces }) in member mode; null until GET me or sign-in answers.
    me: null,
    copyText: async (text) => {
      try {
        await window.navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    // Member mode never touches the admin key store: an operator may hold a key in this same tab.
    api: makeApi(session.getKey, () => {
      if (member) ctx.me = null;
      else session.clear();
      showSignin('error.unauthorized');
    }),
    signal: undefined,
    platformName: undefined,
    // What config.json says of each installed integration and OAuth provider (names, kinds, key fields): views read it, never hardcode a provider.
    catalog: { integrations: {}, oauth_providers: {} },
    // Screens and nav entries from plugins' modules (config.json `modules`): { nav: [{ route, icon, label: { en, ko } }], views: { route: view } }.
    extensions: { nav: [], views: {} },
    // Sends the whole browser to another site (an OAuth consent screen). Injectable so tests do not navigate.
    redirect,
    navigate: (hash) => {
      window.location.hash = hash;
      return render();
    },
    rerender: () => render(),
    // Updates the address bar for in-page state (filters) without rendering again or adding a history entry.
    setHash: (hash) => {
      rendered = hash;
      window.history.replaceState(null, '', hash);
    },
    setTitle: (text) => {
      if (heading) heading.textContent = text;
    },
    setLanguage(code) {
      i18n.setLang(code);
      document.documentElement.setAttribute('lang', i18n.lang);
      return render();
    },
    async signOut() {
      if (member) {
        // The server clears the cookie. If it could not, the session still works, so the page stays signed in and says so;
        // a 401 means the session is already gone.
        try {
          await ctx.api.post('sign-out', {});
        } catch (error) {
          if (error?.status !== 401) {
            showSignOutError();
            return;
          }
        }
        ctx.me = null;
        // Back to the sign-in page at /, with no page carried over for whoever signs in next.
        window.history.replaceState(null, '', '/');
      } else {
        session.clear();
        // The next person to sign in starts on the home page, not on the page the last one left open.
        ctx.setHash('#/');
      }
      showSignin();
    },
  };

  function bareCard() {
    const heading = h('h1', { id: 'page-title', tabindex: '-1' });
    const main = h('div', {}, skeletonRows(2));
    const element = h(
      'main',
      { class: 'signin', id: 'main' },
      h('section', { class: 'signin__card ds-card' }, heading, main),
    );
    return { element, main, heading };
  }

  async function render() {
    stop();
    const id = navigation;
    controller = new AbortController();
    const local = { ...ctx, signal: controller.signal };
    rendered = window.location.hash;
    if (member && !ctx.me) {
      try {
        ctx.me = await makeApi(null, () => {}).get('me', {
          signal: controller.signal,
        });
        local.me = ctx.me;
      } catch (error) {
        if (id !== navigation || error?.name === 'AbortError') return;
        if (error?.code === 'unauthorized') showSignin();
        else mount(errorState(local, error, () => render()));
        return;
      }
      if (id !== navigation) return;
    }
    if (member) moveTo(`${DASHBOARD_BASE}/`);
    if (!member && !session.getKey()) {
      showSignin();
      return;
    }
    const parsed = parseHash(window.location.hash);
    // A plugin's screen never shadows a core route.
    const route =
      parsed.name === 'notfound'
        ? (extensionRoute(window.location.hash, ctx.extensions.views) ?? parsed)
        : parsed;
    // An invite stands alone, like sign-in: a card with no sidebar or bar.
    const shell =
      member && route.name === 'invite'
        ? bareCard(route)
        : renderShell(local, route, skeletonRows(4));
    heading = shell.heading;
    mount(shell.element);
    let content;
    try {
      content = await (
        route.extension
          ? ctx.extensions.views[route.name]
          : (views[route.name] ?? views.notfound)
      )(local, route);
    } catch (error) {
      if (
        id !== navigation ||
        error?.name === 'AbortError' ||
        error?.code === 'unauthorized'
      )
        return;
      content = errorState(local, error, () => render());
    }
    if (id !== navigation) return;
    clear(shell.main);
    shell.main.append(content);
    shell.heading.focus();
  }

  return {
    ctx,
    async start() {
      // The deployment's name (GORI_PLATFORM_NAME), public and read once; the built-in name stays if it cannot be read.
      try {
        const response = await fetch(
          member ? `${DASHBOARD_BASE}/config.json` : 'config.json',
          { headers: {} },
        );
        const { name, modules, integrations, oauth_providers } = response.ok
          ? await response.json()
          : {};
        if (typeof name === 'string' && name) {
          ctx.platformName = name;
          document.title = name;
        }
        const isMap = (value) =>
          value !== null && typeof value === 'object' && !Array.isArray(value);
        if (isMap(integrations) && isMap(oauth_providers))
          ctx.catalog = { integrations, oauth_providers };
        // Same-origin paths only (the CSP allows no other script); a module that fails to load is left out.
        for (const url of Array.isArray(modules) ? modules : []) {
          if (
            typeof url !== 'string' ||
            !url.startsWith('/') ||
            url.startsWith('//')
          )
            continue;
          try {
            const {
              nav = [],
              views: screens = {},
              messages = {},
            } = (await load(url)).default ?? {};
            ctx.extensions.nav.push(...nav);
            Object.assign(ctx.extensions.views, screens);
            // A module's strings never replace core's.
            for (const [code, entries] of Object.entries(messages))
              if (catalogs[code])
                catalogs[code] = Object.assign({ ...entries }, catalogs[code]);
          } catch {
            /* left out */
          }
        }
      } catch {
        /* keep the default */
      }
      window.addEventListener('hashchange', () => {
        if (window.location.hash !== rendered) render();
      });
      document.querySelector('.ds-skip')?.addEventListener('click', (event) => {
        event.preventDefault();
        document.getElementById('main')?.focus();
      });
      await render();
    },
    navigate: ctx.navigate,
    buildHash,
  };
}
