import { admits } from './plugins.js';

// Core sets no connection or people limit of its own; a plugin may (plugins.js `admit`).
// shortcut: check-then-act without a transaction; N sign-ins finishing within the same milliseconds can exceed a plugin's limit by N-1;
// upgrade to a conditional activate if operators report overshoot.
export async function atConnectionLimit(store, workspaceId) {
  if (!(await store.getWorkspace(workspaceId))) return false;
  return !(await admits('connection', { workspaceId }, store));
}

// Whether a plugin refuses to bring `email` into the workspace (an invite or an add).
export async function atMemberLimit(store, workspace, email) {
  return !(await admits('member', { workspaceId: workspace.id, email }, store));
}
