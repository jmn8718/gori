// The view table: route name -> async (ctx, route) => Node. Later tasks replace the placeholders.
import { h } from '../dom.js';
import { renderOverview } from './overview.js';
import { renderExecutions } from './executions.js';
import { renderAudit } from './audit.js';
import { renderWorkspaces } from './workspaces.js';
import { renderWorkspace } from './workspace.js';
import { renderWorkspaceIntegration } from './workspace-integration.js';
import { renderIntegrations } from './integrations.js';
import { renderIntegration } from './integration.js';
import { renderMemberHome } from './member-home.js';
import { renderInvite } from './invite.js';
import { renderAccount } from './account.js';
import { renderSettings } from './settings.js';

export default {
  overview: renderOverview,
  workspaces: renderWorkspaces,
  workspace: renderWorkspace,
  'workspace-integration': renderWorkspaceIntegration,
  integrations: renderIntegrations,
  integration: renderIntegration,
  executions: renderExecutions,
  audit: renderAudit,
  settings: renderSettings,
  notfound: async (ctx) => h('p', {}, ctx.i18n.t('notfound.lead')),
};

// The member app's views: its workspaces, one workspace, an invite and the member's account. Everything else is not found.
export const memberViews = {
  overview: renderMemberHome,
  workspaces: renderMemberHome,
  workspace: renderWorkspace,
  'workspace-integration': renderWorkspaceIntegration,
  invite: renderInvite,
  account: renderAccount,
  settings: renderSettings,
  notfound: async (ctx) => h('p', {}, ctx.i18n.t('notfound.lead')),
};
