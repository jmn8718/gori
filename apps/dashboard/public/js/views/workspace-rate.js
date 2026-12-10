import { h } from '../dom.js';
import { providerName, table } from './common.js';

// Each provider's per-minute call limit for this workspace, where it comes from, and this minute's use. Read-only: limits
// come from GORI_RATE_LIMITS, else 60. A plugin may name other sources (`rate.source.<source>` in its messages). Renders nothing when the server sends no rate_limits (older servers).
export function renderRateLimits(ctx, workspace) {
  const { t, formatNumber } = ctx.i18n;
  const limits = workspace.rate_limits;
  if (!limits) return h('div');
  const { element, tbody } = table(ctx, {
    caption: t('rate.title'),
    headers: [t('rate.col.provider'), t('rate.col.use'), t('rate.col.source')],
  });
  tbody.replaceChildren(
    ...Object.entries(limits).map(([provider, { limit, used, source }]) =>
      h(
        'tr',
        {},
        h('th', { scope: 'row' }, providerName(ctx, provider)),
        h(
          'td',
          {},
          limit > 0
            ? t('rate.used_of', {
                used: formatNumber(used),
                limit: formatNumber(limit),
              })
            : t('rate.off'),
        ),
        h(
          'td',
          {},
          source
            ? t(
                ctx.mode === 'member' && source === 'env'
                  ? 'member.rate.source.env'
                  : `rate.source.${source}`,
              )
            : t('common.none'),
        ),
      ),
    ),
  );
  return h(
    'section',
    { 'data-section': 'rate', 'aria-labelledby': 'rate-title', class: 'rate' },
    h('h2', { id: 'rate-title' }, t('rate.title')),
    h('p', {}, t(ctx.mode === 'member' ? 'member.rate.hint' : 'rate.hint')),
    element,
  );
}
