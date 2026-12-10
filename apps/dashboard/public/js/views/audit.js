import { h } from '../dom.js';
import { time } from './common.js';
import { renderHistory } from './history.js';

const show = (value) =>
  value === null || value === undefined || value === '' ? '—' : String(value);

export function renderAudit(ctx, route) {
  const { t } = ctx.i18n;
  return renderHistory(ctx, route, {
    path: 'audit',
    caption: t('audit.caption'),
    headers: [
      t('audit.col.time'),
      t('audit.col.actor'),
      t('audit.col.action'),
      t('audit.col.target'),
      t('audit.col.details'),
    ],
    emptyKey: 'audit.empty',
    sheetTitle: 'audit.sheet.title',
    fields: (item) =>
      ['id', 'created_at', 'actor', 'action', 'workspace_id', 'target_id']
        .map((name) => [name, h('code', {}, show(item[name]))])
        .concat([
          [
            'details',
            item.details
              ? h(
                  'pre',
                  { class: 'details-json' },
                  JSON.stringify(item.details, null, 2),
                )
              : '—',
          ],
        ]),
    row: (context, item) => [
      time(context, item.created_at),
      h('code', {}, item.actor),
      h('code', {}, item.action),
      item.target_id ? h('code', {}, item.target_id) : '—',
      h(
        'span',
        { class: 'details-cell' },
        item.details ? JSON.stringify(item.details) : '—',
      ),
    ],
  });
}
