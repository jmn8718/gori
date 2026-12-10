import { h } from '../dom.js';
import { errorParts } from './common.js';

export function skeletonRows(count = 4) {
  return h(
    'div',
    { class: 'state-skeleton', 'aria-busy': 'true' },
    Array.from({ length: count }, () =>
      h('span', {
        class: 'ds-skeleton ds-skeleton--text',
        'aria-hidden': 'true',
      }),
    ),
  );
}

export function emptyState(ctx, { message, actionLabel, onAction }) {
  return h(
    'div',
    { class: 'ds-empty' },
    h('p', { class: 'ds-empty__title' }, message),
    actionLabel && onAction
      ? h(
          'button',
          {
            class: 'ds-btn ds-btn--primary ds-btn--md ds-empty__action',
            type: 'button',
            onClick: onAction,
          },
          actionLabel,
        )
      : null,
  );
}

// Shows the stable error code (never a raw server body), a translated message, and Retry.
export function errorState(ctx, error, onRetry) {
  const { t } = ctx.i18n;
  const { code, message } = errorParts(ctx, error);
  return h(
    'div',
    { class: 'ds-alert ds-alert--danger', role: 'alert' },
    h(
      'div',
      {},
      h('p', { class: 'ds-alert__title' }, t('error.title')),
      h('p', { class: 'ds-alert__body' }, h('code', {}, code), ' ', message),
    ),
    onRetry
      ? h(
          'div',
          { class: 'ds-alert__action' },
          h(
            'button',
            {
              class: 'ds-btn ds-btn--secondary ds-btn--md',
              type: 'button',
              'data-action': 'retry',
              onClick: onRetry,
            },
            t('common.retry'),
          ),
        )
      : null,
  );
}
