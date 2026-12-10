import { h } from '../dom.js';
import { formatDuration, shortId } from '../format.js';
import { badge, providerName, time } from './common.js';
import { renderHistory } from './history.js';
import { renderActivityYear } from './activity-overview.js';

const FIELDS = [
  'id',
  'started_at',
  'principal',
  'channel',
  'workspace_id',
  'api_key_id',
  'tool_id',
  'outcome',
  'error_code',
  'http_status',
  'provider_attempts',
  'duration_ms',
  'client',
];
const show = (value) =>
  value === null || value === undefined || value === '' ? '—' : String(value);

// Only the fields the platform records are ever shown: nothing else on the object is rendered.
const fields = (item) =>
  FIELDS.map((name) => [name, h('code', {}, show(item[name]))]);

// One workspace's recent tool calls, on its Activity tab: the member route, or the admin route filtered to the workspace.
export async function renderActivity(ctx, route, workspace) {
  const { t } = ctx.i18n;
  const id = encodeURIComponent(workspace.id);
  const usage = (query) =>
    ctx.api.get(ctx.mode === 'member' ? `workspaces/${id}/usage` : 'usage', {
      query:
        ctx.mode === 'member' ? query : { ...query, workspace: workspace.id },
      signal: ctx.signal,
    });
  const year = await renderActivityYear(ctx, usage);
  return renderHistory(ctx, route, {
    path: ctx.mode === 'member' ? `workspaces/${id}/executions` : 'executions',
    scope: ctx.mode === 'member' ? {} : { workspace: workspace.id },
    byId: true,
    caption: t('activity.caption'),
    headers: [
      t('executions.col.time'),
      t('activity.col.integration'),
      t('executions.col.tool'),
      t('executions.col.status'),
    ],
    emptyKey: 'activity.empty',
    sheetTitle: 'executions.sheet.title',
    fields,
    row: (context, item) => [
      time(context, item.started_at),
      providerName(context, String(item.tool_id).split('.')[0]),
      h('code', {}, item.tool_id),
      item.outcome === 'success'
        ? badge(t('activity.ok'), 'ok')
        : badge(show(item.error_code), 'danger'),
    ],
  }).then((element) => {
    element.dataset.panel = 'activity';
    element.prepend(year);
    return element;
  });
}

export async function renderExecutions(ctx, route) {
  const { t } = ctx.i18n;
  // The year follows the page's workspace filter, like the table.
  const year = await renderActivityYear(ctx, (query) =>
    ctx.api.get('usage', {
      query: { ...query, workspace: route.query.workspace || undefined },
      signal: ctx.signal,
    }),
  );
  const element = await renderHistory(ctx, route, {
    path: 'executions',
    byId: true,
    caption: t('executions.caption'),
    headers: [
      t('executions.col.time'),
      t('executions.col.tool'),
      t('executions.col.outcome'),
      t('executions.col.status'),
      t('executions.col.duration'),
      t('executions.col.client'),
      t('executions.col.key'),
    ],
    emptyKey: 'executions.empty',
    sheetTitle: 'executions.sheet.title',
    fields,
    row: (context, item) => [
      time(context, item.started_at),
      h('code', {}, item.tool_id),
      item.outcome === 'success'
        ? badge(t('history.outcome.success'), 'ok')
        : badge(t('history.outcome.error'), 'danger'),
      h('span', { class: 'mono' }, String(item.http_status)),
      formatDuration(item.duration_ms),
      // Client is the caller's User-Agent: untrusted text, rendered as text only.
      h('span', { class: 'mono' }, show(item.client)),
      item.api_key_id ? h('code', {}, shortId(item.api_key_id)) : '—',
    ],
    inPage: {
      match: (item, { tool, outcome }) =>
        (!tool ||
          String(item.tool_id).toLowerCase().includes(tool.toLowerCase())) &&
        (!outcome || item.outcome === outcome),
    },
  });
  element.prepend(year);
  return element;
}
