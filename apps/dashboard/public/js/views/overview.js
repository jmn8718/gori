import { h } from '../dom.js';
import { buildHash } from '../router.js';
import { formatDuration, percent } from '../format.js';
import { summarizeOverview } from '../overview-model.js';
import { emptyState, errorState } from './states.js';
import { table } from './common.js';
import { renderActivityOverview } from './activity-overview.js';

const settledValue = (result) =>
  result.status === 'fulfilled' ? result.value : undefined;

export async function renderOverview(ctx) {
  const { t, formatNumber } = ctx.i18n;
  const get = (path, query) => ctx.api.get(path, { query, signal: ctx.signal });
  const results = await Promise.allSettled([
    get('usage', { by: 'day', since: '7d' }),
    get('usage', { by: 'tool', since: '7d' }),
    get('workspaces', { limit: 200 }),
  ]);
  // A cancelled or unauthorized request ends the whole view; any other failure only affects its own section.
  for (const result of results) {
    if (
      result.status === 'rejected' &&
      (result.reason?.name === 'AbortError' ||
        result.reason?.code === 'unauthorized')
    )
      throw result.reason;
  }
  const [dayResult, toolResult, workspacesResult] = results;
  const summary = summarizeOverview({
    byDay: settledValue(dayResult),
    byTool: settledValue(toolResult),
    workspaces: settledValue(workspacesResult),
  });
  // The latest calls, above the last seven days' figures.
  const activity = await renderActivityOverview(ctx, {
    executions: (query) => get('executions', query),
    openExecution: (id) => ctx.navigate(buildHash('executions', {}, { id })),
  });
  const retry = () => ctx.rerender();
  const failed = (result) =>
    result.status === 'rejected' ? errorState(ctx, result.reason, retry) : null;
  const section = (name, ...children) =>
    h(
      'section',
      { 'data-section': name, class: 'overview-section' },
      ...children,
    );

  const tile = (label, value, hint) =>
    h(
      'div',
      { class: 'ds-stat' },
      h('div', { class: 'ds-stat__label' }, label),
      h(
        'p',
        { class: 'ds-stat__value' },
        h('span', { class: 'ds-stat__num' }, value),
      ),
      hint ? h('div', { class: 'ds-stat__hint' }, hint) : null,
    );
  const { tiles } = summary;
  const tilesSection = section(
    'tiles',
    failed(dayResult) ??
      failed(workspacesResult) ??
      h(
        'div',
        { class: 'ds-stats' },
        tile(t('overview.tile.executions'), formatNumber(tiles.executions)),
        tile(
          t('overview.tile.errors'),
          formatNumber(tiles.errors),
          tiles.errorRate === null
            ? null
            : t('overview.errors.rate', {
                rate: percent(tiles.errors, tiles.executions),
              }),
        ),
        tile(t('overview.tile.latency'), formatDuration(tiles.avgLatencyMs)),
        tile(
          t('overview.tile.workspaces'),
          `${formatNumber(tiles.workspaces.count)}${tiles.workspaces.more ? '+' : ''}`,
        ),
      ),
  );

  const usageTable = (caption, firstHeader, rows) => {
    const { element, tbody } = table(ctx, {
      caption,
      headers: [
        firstHeader,
        { text: t('overview.col.count'), num: true },
        { text: t('overview.col.errors'), num: true },
        { text: t('overview.col.latency'), num: true },
      ],
    });
    tbody.replaceChildren(
      ...rows.map((row) =>
        h(
          'tr',
          {},
          h('th', { scope: 'row' }, h('code', {}, row.key)),
          h('td', { class: 'ds-num' }, formatNumber(row.count)),
          h('td', { class: 'ds-num' }, formatNumber(row.error)),
          h('td', { class: 'ds-num' }, formatDuration(row.avg_duration_ms)),
        ),
      ),
    );
    return element;
  };

  const root = h('div', {}, activity, tilesSection);
  const noExecutions =
    dayResult.status === 'fulfilled' && tiles.executions === 0;
  if (noExecutions) {
    root.append(
      section('empty', emptyState(ctx, { message: t('overview.empty') })),
    );
    return root;
  }
  root.append(
    section(
      'days',
      h('h2', {}, t('overview.days.title')),
      failed(dayResult) ??
        usageTable(
          t('overview.days.title'),
          t('overview.col.day'),
          summary.byDay,
        ),
    ),
    section(
      'tools',
      h('h2', {}, t('overview.tools.title')),
      failed(toolResult) ??
        usageTable(
          t('overview.tools.title'),
          t('overview.col.tool'),
          summary.byTool,
        ),
    ),
  );
  return root;
}
