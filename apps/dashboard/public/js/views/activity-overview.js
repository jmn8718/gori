import { h } from '../dom.js';
import { heatmapWeeks, mostUsedProvider } from '../overview-model.js';
import { badge, isAbortOrAuth, providerIcon, providerName } from './common.js';
import { errorState } from './states.js';

// The latest calls grouped by day, each opening that call. The operator's home and every workspace's Overview tab show it,
// each from its own routes: { executions(query) -> { items }, openExecution(id) }. A failure shows its error with Retry.
// Returns the section, in an array, for the caller to place.
export async function renderActivityOverview(
  ctx,
  { executions, openExecution },
) {
  const { t } = ctx.i18n;
  const results = await Promise.allSettled([executions({ limit: 20 })]);
  for (const result of results)
    if (result.status === 'rejected' && isAbortOrAuth(result.reason))
      throw result.reason;
  const [recent] = results;
  const failed = (result) =>
    result.status === 'rejected'
      ? errorState(ctx, result.reason, () => ctx.rerender())
      : null;

  // "Today", "Yesterday" or the date, in the viewer's time zone.
  const dayOf = (iso) => new Date(iso).toLocaleDateString('en-CA');
  const labelOf = (iso) => {
    const day = dayOf(iso);
    if (day === dayOf(Date.now())) return t('activity.day.today');
    if (day === dayOf(Date.now() - 86400000))
      return t('activity.day.yesterday');
    return new Intl.DateTimeFormat(ctx.i18n.lang, {
      dateStyle: 'medium',
    }).format(new Date(iso));
  };
  const clock = new Intl.DateTimeFormat(ctx.i18n.lang, {
    hour: '2-digit',
    minute: '2-digit',
  });
  const latest = () => {
    const items = recent.value.items ?? [];
    if (!items.length) return h('p', {}, t('activity.recent.empty'));
    const groups = new Map();
    for (const item of items) {
      const label = labelOf(item.started_at);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(item);
    }
    return [...groups].map(([label, rows]) => [
      h('h3', {}, label),
      h(
        'ul',
        { class: 'ds-list activity-list' },
        rows.map((item) => {
          const provider = String(item.tool_id).split('.')[0];
          return h(
            'li',
            { class: 'ds-list__item' },
            h(
              'button',
              {
                class: 'activity-row',
                type: 'button',
                'data-execution': item.id,
                'aria-label': t('activity.recent.open', { tool: item.tool_id }),
                onClick: () => openExecution(item.id),
              },
              h(
                'time',
                { datetime: item.started_at, class: 'activity-row__time' },
                clock.format(new Date(item.started_at)),
              ),
              h(
                'span',
                { class: 'activity-row__provider' },
                providerIcon(ctx, provider, { size: 'sm' }),
                ' ',
                providerName(ctx, provider),
              ),
              h('code', { class: 'activity-row__tool' }, item.tool_id),
              item.outcome === 'success'
                ? badge(`✓ ${t('activity.ok')}`, 'ok')
                : badge(item.error_code ?? 'error', 'danger'),
            ),
          );
        }),
      ),
    ]);
  };

  return [
    h(
      'section',
      {
        'data-section': 'recent-activity',
        'aria-labelledby': 'recent-activity-title',
      },
      h('h2', { id: 'recent-activity-title' }, t('activity.recent.title')),
      failed(recent) ?? latest(),
    ),
  ];
}

// A year of activity: the heatmap, total calls and most used integration, on the Activity and Executions pages.
// usage(query) -> usage rows, from the caller's own route. Each part fails on its own with Retry.
export async function renderActivityYear(ctx, usage) {
  const { t, formatNumber } = ctx.i18n;
  const results = await Promise.allSettled([
    usage({ by: 'day', since: '365d' }),
    usage({ by: 'tool', since: '365d' }),
  ]);
  for (const result of results)
    if (result.status === 'rejected' && isAbortOrAuth(result.reason))
      throw result.reason;
  const [days, byTool] = results;
  const year = () => {
    const weeks = heatmapWeeks(days.value);
    const total = days.value.reduce((sum, row) => sum + row.count, 0);
    const top =
      byTool.status === 'fulfilled' ? mostUsedProvider(byTool.value) : null;
    const stat = (name, label, value) =>
      h(
        'div',
        { class: 'ds-stat', 'data-stat': name },
        h('div', { class: 'ds-stat__label' }, label),
        h('p', { class: 'ds-stat__value' }, value),
      );
    return [
      h(
        'div',
        {
          class: 'heatmap',
          role: 'img',
          'aria-label': t('activity.heat.label', {
            count: formatNumber(total),
          }),
        },
        // Newest first in the DOM so they are the weeks kept on a narrow screen; row-reverse draws them oldest-to-newest (app.css).
        weeks
          .slice()
          .reverse()
          .map((week) =>
            h(
              'div',
              { class: 'heatmap__week' },
              week.map((cell) =>
                h('span', {
                  class: `heat heat--${cell.level}`,
                  title: t('activity.heat.cell', {
                    count: formatNumber(cell.count),
                    date: cell.date,
                  }),
                }),
              ),
            ),
          ),
      ),
      h(
        'div',
        { class: 'ds-stats' },
        stat(
          'calls',
          t('activity.stat.calls'),
          h('span', { class: 'ds-stat__num' }, formatNumber(total)),
        ),
        stat(
          'most-used',
          t('activity.stat.most_used'),
          top
            ? h(
                'span',
                { class: 'most-used' },
                providerIcon(ctx, top),
                ' ',
                providerName(ctx, top),
              )
            : '—',
        ),
      ),
    ];
  };
  // No heading: the page header already says Activity.
  return h(
    'section',
    {
      class: 'activity-year',
      'data-section': 'activity-overview',
      'aria-label': t('activity.overview.title'),
    },
    days.status === 'rejected'
      ? errorState(ctx, days.reason, () => ctx.rerender())
      : year(),
  );
}
