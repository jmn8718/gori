// Shared jsdom helpers for the view tests: a page built from the real index.html, a fake admin API, and a booted app.
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createApp } from '../public/js/app.js';
import builtIn from '../../../packages/integrations/src/index.js';
import {
  integrationInfo,
  useIntegrations,
} from '../../../packages/core/src/catalog.js';

// The dashboards read integration names, kinds and key fields from config.json, as the server builds it from the built-in list.
useIntegrations(builtIn);
export const catalog = () => structuredClone(integrationInfo);
// config.json as the server answers it: the catalog, plus whatever the test's route adds or replaces (`name`, `modules`, another catalog).
const config = async (route) =>
  json({ ...catalog(), ...(route ? await route() : {}) });

export const ADMIN_KEY = 'test-admin-key-0123456789abcdef0123456789';
const indexHtml = readFileSync(
  new URL('../public/index.html', import.meta.url),
  'utf8',
);
const memberHtml = readFileSync(
  new URL('../public/member/index.html', import.meta.url),
  'utf8',
);

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

// routes: { 'GET workspaces': (url, options) => Response | data }. `me` is built in: 200 for the right key, 401 otherwise.
// In member mode paths are under /v1/dashboard/, the session is the (simulated) cookie, `GET me` answers 401 and `POST sign-out` 204 (as the real server) unless a
// route is given; a request with an Authorization header or to /v1/admin/ is refused, and the test can assert on `calls`.
export function fakeFetch(
  routes = {},
  { key = ADMIN_KEY, mode = 'admin' } = {},
) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (mode === 'member') return memberFetch(routes, url, options);
    const path = String(url).replace('/v1/admin/', '').split('?')[0];
    // The dashboard's public settings need no key; without a route they are the built-in catalog, with no name.
    if (path === 'config.json') return config(routes['GET config.json']);
    if (options.headers?.Authorization !== `Bearer ${key}`)
      return json({ error: 'unauthorized' }, 401);
    if (path === 'me' && !routes['GET me'])
      return json({ kind: 'admin', actor: 'admin-key', role: 'owner' });
    const handler = routes[`${options.method ?? 'GET'} ${path}`];
    if (!handler) return json({ error: 'not_found' }, 404);
    const result = await handler(url, options);
    return result instanceof Response ? result : json(result);
  };
  return { fetch, calls };
}

async function memberFetch(routes, url, options) {
  if (
    !String(url).startsWith('/v1/dashboard/') &&
    url !== '/dashboard/config.json'
  )
    return json({ error: 'not_found' }, 404);
  if (options.headers?.Authorization)
    return json({ error: 'unexpected_authorization' }, 400);
  // The server's CSRF rule: every write is JSON (Origin is the browser's job).
  if (
    (options.method ?? 'GET') !== 'GET' &&
    options.headers?.['Content-Type'] !== 'application/json'
  )
    return json({ error: 'unsupported_media_type' }, 415);
  const path =
    url === '/dashboard/config.json'
      ? 'config.json'
      : String(url).replace('/v1/dashboard/', '').split('?')[0];
  if (path === 'config.json') return config(routes['GET config.json']);
  const handler = routes[`${options.method ?? 'GET'} ${path}`];
  // Like the real server, sign-out answers 204 with no body.
  if (!handler && path === 'sign-out' && options.method === 'POST')
    return new Response(null, { status: 204 });
  if (!handler)
    return path === 'me'
      ? json({ error: 'unauthorized' }, 401)
      : json({ error: 'not_found' }, 404);
  const result = await handler(url, options);
  return result instanceof Response ? result : json(result);
}

export function boot({
  mode,
  routes,
  fetch,
  views,
  hash = '',
  path,
  language = 'en-US',
  session = {},
  local = {},
  redirect,
  load,
} = {}) {
  const member = mode === 'member';
  const dom = new JSDOM(member ? memberHtml : indexHtml, {
    url: `http://localhost${path ?? `/${member ? 'dashboard' : 'admin'}/`}${hash}`,
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.document = window.document;
  // jsdom has no <dialog> methods; real browsers do. This mirrors the parts the dashboard uses.
  const dialogProto = window.HTMLDialogElement.prototype;
  if (!dialogProto.showModal) {
    dialogProto.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    dialogProto.close = function close() {
      if (this.hasAttribute('open')) {
        this.removeAttribute('open');
        this.dispatchEvent(new window.Event('close'));
      }
    };
  }
  for (const [key, value] of Object.entries(session))
    window.sessionStorage.setItem(key, value);
  for (const [key, value] of Object.entries(local))
    window.localStorage.setItem(key, value);
  const faked = fetch ? { fetch, calls: [] } : fakeFetch(routes, { mode });
  const app = createApp({
    ...(mode ? { mode } : {}),
    document: window.document,
    window,
    fetch: faked.fetch,
    storage: { session: window.sessionStorage, local: window.localStorage },
    ...(redirect ? { redirect } : {}),
    ...(load ? { load } : {}),
    languages: [language],
    views,
  });
  return {
    dom,
    window,
    document: window.document,
    app,
    calls: faked.calls,
    text: () => window.document.body.textContent,
  };
}

// Spies on console so tests can assert nothing sensitive is logged.
export function spyConsole() {
  const lines = [];
  const original = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    original[level] = console[level];
    console[level] = (...args) => {
      lines.push(args.map(String).join(' '));
    };
  }
  return { lines, restore: () => Object.assign(console, original) };
}

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// Polls until `condition()` is truthy (the fake API answers in microtasks, so this is quick).
export async function waitFor(condition, label = 'condition') {
  for (let i = 0; i < 100; i += 1) {
    const value = condition();
    if (value) return value;
    await tick();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function fill(window, input, value) {
  input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

export function submit(window, form) {
  form.dispatchEvent(
    new window.Event('submit', { cancelable: true, bubbles: true }),
  );
}
