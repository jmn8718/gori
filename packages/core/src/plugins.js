// The plugin interface: how a layer built on Gori (the hosted edition) attaches to core without changing it. It is versioned with
// @gorihq/core: changing a hook's shape is a breaking change of core. Core's own entry points pass no plugins, and with none every
// hook below answers exactly what core does on its own. Web APIs only.
//
// createHandler(env, { plugins }) installs the list (usePlugins); runBackgroundTasks({ plugins }) and the storage factories
// (storeOptions(plugins)) take it directly. A plugin is one object; every key but `name` is optional. Hooks get the request's
// `store` (on the Worker it is built per request), so a plugin keeps no store of its own; it takes its configuration when it is built.
//   name           unique, /^[a-z][a-z0-9_-]*$/
//   limits({ workspaceId, store, env, limits }) -> { quota?, rate? }
//                  The monthly allowance and per-minute limits of a workspace key's tool calls. `limits` is what core (and earlier
//                  plugins) would use. `quota` ({ limit, reserve(period, limit) -> { allowed, used }, release(period) }, or null for
//                  none) replaces core's counter, so a plugin can reserve against a shared one; `rate` ({ [provider]: calls per minute,
//                  0 off }) replaces core's limits. A key left out keeps core's.
//   integrations({ workspaceId, store }) -> integration ids
//                  Integrations the workspace may use besides the config's public ones (catalog.js publicIntegrations). It only adds,
//                  so it opens a private one and cannot close a public one, and it is never asked for the operator key.
//                  Asked only when the startup config sets dynamicIntegrations: true (catalog.js); otherwise never called, so a
//                  deployment whose plugins open nothing pays no lookup per request.
//   openWorkspace({ principal, workspaceId, store }) -> boolean
//                  true lets a signed-in member open a workspace core would not (core: its members only).
//   permits({ principal, action, workspaceId, store }) -> boolean
//                  false refuses a signed-in member an action on a workspace they may open (403 forbidden), asked after authorize().
//   admit({ kind, workspaceId?, email?, store }) -> boolean
//                  false refuses something new: kind 'workspace' (created by the operator: 409 workspace_limit_reached),
//                  'connection' (an OAuth sign-in at its start and at the callback, a saved key: connection_limit_reached) or
//                  'member' (an invite or an add: member_limit_reached). Core has no such limits; this is where a plugin sets them.
//   addingMember({ workspaceId, email, name, actor, store })
//                  Runs before core puts someone on a workspace (the operator's add, an accepted invite). If it throws, nobody is
//                  added, so a plugin that also enrolls the person elsewhere (the cloud's organization) never leaves them half added.
//   me({ user, store }) -> object
//                  Fields added to a signed-in member's GET /v1/dashboard/me and sign-in answers; its `workspaces` ({ id, name, ... })
//                  join core's list (core: the workspaces the user is on), so a workspace the plugin opens shows there.
//                  A workspace entry with `can_invite: false` hides email invites on it in the member dashboard (`permits` must
//                  still refuse them).
//   signIn({ email, store }) -> boolean
//                  true lets an email that is on no workspace and has no open invite still get a sign-in code.
//   routes: { admin?: [route], dashboard?: [route] }
//                  Extra routes under /v1/admin and /v1/dashboard, in the route-table form of admin/http.js ([method, pattern,
//                  options?, handler]). Core's routes match first. A handler authorizes with authorize() from admin/authorize.js and
//                  refuses with an AdminError, whose optional `status` sets the HTTP status of a code core does not know.
//   actions: { admin?: [name], member?: [name] }
//                  Action names authorize() accepts besides ADMIN_ACTIONS and MEMBER_ACTIONS (they double as audit action names).
//   dashboard: { admin?: [url], member?: [url] }
//                  Same-origin ES module paths ('/admin/…', '/dashboard/…') the admin and member dashboards import at start, listed
//                  in their config.json. The deployment serves the files. A module's default export is { nav: [{ route, icon,
//                  label: { en, ko } }], views: { [route]: async (ctx, route) => Node } } for the screens at #/<route>[/…]
//                  (apps/dashboard/public/js/app.js); views build DOM with dom.js h() so text stays text, under the same CSP.
//                  It may also carry `messages: { en: {...}, ko: {...} }`, merged into the dashboard's catalogs; core's own keys
//                  always win and unknown languages are ignored.
//   background({ store, env, fetch, now, log }) -> result
//                  Runs after core's background tasks, reported as `plugin.<name>`; a throw is logged and skipped like any task.
//   store: { extend, migrations }
//                  @gorihq/storage's createStore `extend` and extra migration folders; storeOptions(plugins) merges every plugin's.
import { isIntegration } from './integrations.js';
import { dynamicIntegrations, publicIntegrations } from './catalog.js';

const NAME = /^[a-z][a-z0-9_-]*$/;
// shortcut: one plugin list per process, like the catalog (catalog.js), read through plugins() rather than threaded through every
// call; two handlers with different plugins cannot share a process. Thread the list through instead when that is needed.
let installed = Object.freeze([]);
export const plugins = () => installed;

export function usePlugins(list = []) {
  if (list === installed) return;
  const names = new Set();
  for (const plugin of list) {
    if (!NAME.test(plugin?.name ?? '') || names.has(plugin.name))
      throw new TypeError(`Invalid or duplicate plugin name: ${plugin?.name}`);
    names.add(plugin.name);
  }
  installed = list;
}

// Core's run-path limits (`defaults`, { quota, rate }) with each plugin's keys over them, in order.
export async function limitsFor(workspaceId, store, env, defaults) {
  let limits = defaults;
  for (const plugin of installed)
    if (plugin.limits)
      limits = {
        ...limits,
        ...(await plugin.limits({ workspaceId, store, env, limits })),
      };
  return limits;
}

// The config's public integrations plus, when the config sets dynamicIntegrations, what plugins open to the workspace.
// The operator (workspaceId null) gets only the public ones.
export async function allowedIntegrations(store, workspaceId) {
  if (
    !dynamicIntegrations ||
    workspaceId == null ||
    !installed.some((plugin) => plugin.integrations)
  )
    return [...publicIntegrations];
  const open = new Set(publicIntegrations);
  for (const plugin of installed) {
    for (const id of (await plugin.integrations?.({ workspaceId, store })) ??
      [])
      if (isIntegration(id)) open.add(id);
  }
  return [...open].sort();
}

export async function opensWorkspace(principal, workspaceId, store) {
  for (const plugin of installed)
    if (await plugin.openWorkspace?.({ principal, workspaceId, store }))
      return true;
  return false;
}

// Whether every plugin permits a member's action (see `permits` above).
export async function permits(principal, action, workspaceId, store) {
  for (const plugin of installed)
    if (
      plugin.permits &&
      !(await plugin.permits({ principal, action, workspaceId, store }))
    )
      return false;
  return true;
}

export async function addingMember(details, store) {
  for (const plugin of installed)
    await plugin.addingMember?.({ ...details, store });
}

// A member's account: core's workspaces plus each plugin's `me` fields; a plugin's workspace entry joins the list, or adds its
// fields to core's entry for the same id. Sorted by name, then id, as core lists them.
export async function memberAccount(user, store) {
  const workspaces = new Map(
    (await store.listUserWorkspaces(user.id)).map((workspace) => [
      workspace.id,
      workspace,
    ]),
  );
  const account = {};
  for (const plugin of installed) {
    if (!plugin.me) continue;
    const { workspaces: more = [], ...fields } =
      (await plugin.me({ user, store })) ?? {};
    Object.assign(account, fields);
    for (const workspace of more)
      workspaces.set(workspace.id, {
        ...workspaces.get(workspace.id),
        ...workspace,
      });
  }
  const order = (a, b) =>
    a.name < b.name
      ? -1
      : a.name > b.name
        ? 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0;
  return { workspaces: [...workspaces.values()].sort(order), ...account };
}

export async function letsSignIn(email, store) {
  for (const plugin of installed)
    if (await plugin.signIn?.({ email, store })) return true;
  return false;
}

// Whether every plugin admits it (see `admit` above).
export async function admits(kind, details, store) {
  for (const plugin of installed)
    if (plugin.admit && !(await plugin.admit({ kind, ...details, store })))
      return false;
  return true;
}

// The plugins' entries under `key` and `part`, e.g. part('routes', 'admin'), in plugin order.
export const part = (key, kind) =>
  installed.flatMap((plugin) => plugin[key]?.[kind] ?? []);

// One `extend` and one migration list for @gorihq/storage from every plugin's `store`; two plugins adding one method name throw.
export function storeOptions(list = []) {
  const extensions = list.map((plugin) => plugin.store?.extend).filter(Boolean);
  const extend = extensions.length
    ? (adapter, options) => {
        const methods = {};
        for (const extension of extensions) {
          for (const [name, method] of Object.entries(
            extension(adapter, options),
          )) {
            if (name in methods)
              throw new TypeError(`Two plugins add store method ${name}`);
            methods[name] = method;
          }
        }
        return methods;
      }
    : undefined;
  return {
    extend,
    migrations: list.flatMap((plugin) => plugin.store?.migrations ?? []),
  };
}
