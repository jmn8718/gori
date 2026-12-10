import { h } from '../dom.js';
import { buildHash } from '../router.js';
import { renderKeys } from './workspace-keys.js';
import { renderWebhook } from './workspace-webhook.js';
import { renderTriggers } from './workspace-triggers.js';
import { renderQuota } from './workspace-quota.js';
import { renderRateLimits } from './workspace-rate.js';
import { renderWorkspaceIntegrations } from './workspace-integrations.js';
import { renderAgents } from './workspace-agents.js';
import { renderApprovals } from './workspace-approvals.js';
import { renderMembers } from './members.js';
import { renderActivity } from './executions.js';
import { renderActivityOverview } from './activity-overview.js';
import { isAbortOrAuth } from './common.js';
import { errorState, skeletonRows } from './states.js';

// Where a workspace's activity comes from: a member reads its own workspace's routes, the operator the admin routes for it.
// A row opens the call on the workspace's Activity tab.
function activitySource(ctx, workspace) {
  const id = encodeURIComponent(workspace.id);
  const get = (path, query) => ctx.api.get(path, { query, signal: ctx.signal });
  const member = ctx.mode === 'member';
  return {
    executions: (query) =>
      member
        ? get(`workspaces/${id}/executions`, query)
        : get('executions', { ...query, workspace: workspace.id }),
    openExecution: (execution) =>
      ctx.navigate(
        buildHash(
          'workspace',
          { id: workspace.id },
          { tab: 'activity', id: execution },
        ),
      ),
  };
}

export async function renderWorkspace(ctx, route) {
  const { t } = ctx.i18n;
  const id = route.params.id;
  const workspace = await ctx.api.get(`workspaces/${encodeURIComponent(id)}`, {
    signal: ctx.signal,
  });
  // Members see the section they are on in the bar (the workspace is in the account menu); the operator sees the workspace.
  // The operator needs the id (API calls, support), so it sits next to the name; members see neither here.
  if (ctx.mode !== 'member')
    ctx.setTitle(`${workspace.name} - ${workspace.id}`);
  // Every section lives in one tab; activity and limits open first.
  const panels = {
    overview: async () =>
      h(
        'div',
        { class: 'overview-panel' },
        await renderActivityOverview(ctx, activitySource(ctx, workspace)),
        renderQuota(ctx, workspace),
        renderRateLimits(ctx, workspace),
      ),
    integrations: () => renderWorkspaceIntegrations(ctx, workspace, route),
    keys: () => renderKeys(ctx, workspace),
    webhook: () => renderWebhook(ctx, workspace),
    triggers: () => renderTriggers(ctx, workspace),
    members: () => renderMembers(ctx, workspace),
    activity: () => renderActivity(ctx, route, workspace),
    // Member mode only: admin tabs stay as they are.
    // Approvals (#77) are for signed-in members only: the operator's admin key never sees them.
    ...(ctx.mode === 'member'
      ? {
          approvals: () => renderApprovals(ctx, workspace, route),
          agents: () => renderAgents(ctx, workspace),
        }
      : {}),
  };
  const panel = h('div', {});
  const links = {};
  let showing = 0;
  // A tab click swaps only this panel: the page, the workspace and the other tabs stay as they are.
  async function show(name) {
    const id = ++showing;
    Object.entries(links).forEach(([key, link]) =>
      link.setAttribute('aria-current', key === name ? 'page' : 'false'),
    );
    panel.replaceChildren(skeletonRows(4));
    let content;
    try {
      content = await panels[name]();
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      content = errorState(ctx, failure, () => show(name));
    }
    if (id === showing) panel.replaceChildren(content);
  }
  const nav = h(
    'nav',
    {
      class: 'ds-tabs__list workspace-tabs',
      'aria-label': t('workspace.tabs'),
    },
    Object.keys(panels).map((name) => {
      const href = buildHash('workspace', { id }, { tab: name });
      links[name] = h(
        'a',
        {
          class: 'ds-tabs__tab',
          href,
          'data-tab': name,
          onClick: (event) => {
            // Let modified clicks open a new tab as usual.
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            ctx.setHash(href);
            show(name);
          },
        },
        t(`tab.${name}`),
      );
      return links[name];
    }),
  );
  // Members pick a section from the sidebar, so their page is the section alone.
  if (ctx.mode === 'member') {
    ctx.setTitle(t(`tab.${route.query.tab}`));
    return panels[route.query.tab]();
  }
  await show(panels[route.query.tab] ? route.query.tab : 'overview'); // agents is not a tab in admin mode
  return h('div', {}, nav, panel);
}
