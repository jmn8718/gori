import { AdminError } from './errors.js';
import { part } from '../plugins.js';

// One action per service method, `<resource>.<verb>`. Writes reuse the audit action names, so roles can later be sets of these strings.
export const ADMIN_ACTIONS = Object.freeze([
  'me.read',
  'provider.read',
  'workspace.read',
  'workspace.create',
  'workspace.rename',
  'quota.set',
  'api_key.read',
  'api_key.create',
  'api_key.revoke',
  'credential.read',
  'credential.set',
  'credential.delete',
  'credential.rotate',
  'usage.read',
  'execution.read',
  'audit.read',
  'oauth_provider.read',
  'oauth_provider.set',
  'oauth_provider.delete',
  'connection.read',
  'connection.start',
  'connection.rename',
  'connection.scopes.set',
  'connection.delete',
  'integration.read',
  'integration.key.set',
  'integration.key.delete',
  'workspace.integration.set',
  'workspace.approval_policy.read',
  'workspace.approval_policy.set',
  'connection.approval_signin.set',
  'workspace.approval.read',
  'workspace.approval.decide',
  'workspace.oauth_app.read',
  'workspace.oauth_app.set',
  'workspace.oauth_app.delete',
  'member.read',
  'member.invite',
  'member.remove',
  'member.add',
  'member.code.read',
  'workspace.mcp_server.read',
  'workspace.mcp_server.set',
  'workspace.mcp_server.delete',
  'webhook.read',
  'webhook.set',
  'webhook.delete',
  'webhook.rotate',
  'webhook.test',
  'trigger.read',
  'trigger.set',
]);

// What a workspace member may do. Every one is about the member's own workspace except the two catalog reads.
export const MEMBER_ACTIONS = Object.freeze([
  'workspace.read',
  'api_key.read',
  'api_key.create',
  'api_key.revoke',
  'credential.read',
  'credential.set',
  'credential.delete',
  'workspace.oauth_app.read',
  'workspace.oauth_app.set',
  'workspace.oauth_app.delete',
  'workspace.integration.set',
  'workspace.approval_policy.read',
  'workspace.approval_policy.set',
  'connection.approval_signin.set',
  'workspace.approval.read',
  'workspace.approval.decide',
  'connection.read',
  'connection.start',
  'connection.rename',
  'connection.scopes.set',
  'connection.delete',
  'member.read',
  'member.invite',
  'member.remove',
  'execution.read',
  'provider.read',
  'oauth_provider.read',
  'workspace.mcp_server.read',
  'workspace.mcp_server.set',
  'workspace.mcp_server.delete',
  'webhook.read',
  'webhook.set',
  'webhook.delete',
  'webhook.rotate',
  'webhook.test',
  'trigger.read',
  'trigger.set',
]);
const CATALOG_ACTIONS = ['provider.read', 'oauth_provider.read'];

// The only authorization decision in the admin service. Every admin principal is an owner. A member may do member actions;
// a workspace action needs `workspaceId`, which the service passes only after it has confirmed the membership (a plugin's action
// may pass `resourceId` instead, once the plugin has confirmed the member may act on it).
// Plugins add their own action names (plugins.js `actions`).
export function authorize(principal, action, { workspaceId, resourceId } = {}) {
  if (
    !ADMIN_ACTIONS.includes(action) &&
    !part('actions', 'admin').includes(action) &&
    !part('actions', 'member').includes(action)
  )
    throw new TypeError(`Unknown admin action: ${action}`);
  if (principal?.kind === 'admin' && principal.role === 'owner') return;
  const memberAction =
    MEMBER_ACTIONS.includes(action) ||
    part('actions', 'member').includes(action);
  if (
    principal?.kind === 'member' &&
    memberAction &&
    (workspaceId || resourceId || CATALOG_ACTIONS.includes(action))
  )
    return;
  throw new AdminError('forbidden', 'Not allowed to perform this action');
}
