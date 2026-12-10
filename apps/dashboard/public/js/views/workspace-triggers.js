import { h } from '../dom.js';
import { badge, isAbortOrAuth, showFormError, time } from './common.js';

// A workspace's trigger instances (#13), every end user's: what each watches, its state, and a button to turn it off or on.
// Apps create instances through the API (/v1/triggers); this tab only lists them and switches them. Every value is set as text.
export async function renderTriggers(ctx, workspace) {
  const { t } = ctx.i18n;
  const base = `workspaces/${encodeURIComponent(workspace.id)}/triggers`;
  const root = h('section', {
    'data-section': 'triggers',
    'aria-labelledby': 'triggers-title',
    class: 'triggers',
  });
  let instances = (await ctx.api.get(base, { signal: ctx.signal })).instances;

  // `dart.new_disclosures` watches companies; anything else shows no detail beyond its id.
  const watched = (instance) =>
    Array.isArray(instance.config?.corp_codes)
      ? t('triggers.companies', {
          codes: instance.config.corp_codes.join(', '),
        })
      : '';

  function item(instance) {
    const enabled = instance.status === 'enabled';
    const error = h('p', { class: 'form-error', role: 'alert' });
    const toggle = h(
      'button',
      {
        class: 'ds-btn ds-btn--secondary ds-btn--sm',
        type: 'button',
        'data-action': enabled ? 'disable' : 'enable',
        onClick: async () => {
          toggle.disabled = true;
          try {
            const updated = await ctx.api.patch(
              `${base}/${encodeURIComponent(instance.id)}`,
              { enabled: !enabled },
            );
            instances = instances.map((row) =>
              row.id === updated.id ? updated : row,
            );
            paint();
          } catch (failure) {
            if (isAbortOrAuth(failure)) return;
            showFormError(ctx, error, failure);
            toggle.disabled = false;
          }
        },
      },
      t(enabled ? 'triggers.disable' : 'triggers.enable'),
    );
    const meta = [
      instance.user_id
        ? t('triggers.user', { user: instance.user_id })
        : t('triggers.workspace_user'),
      watched(instance),
      t('triggers.every', { minutes: instance.interval_minutes }),
    ].filter(Boolean);
    return h(
      'li',
      { class: 'ds-list__item', 'data-trigger': instance.id },
      h(
        'div',
        { class: 'ds-list__main' },
        h(
          'span',
          { class: 'ds-list__title' },
          h('code', {}, instance.trigger_id),
        ),
        h('span', { class: 'ds-list__meta' }, meta.join(' · ')),
        h(
          'span',
          { class: 'ds-list__meta' },
          instance.last_polled_at
            ? [t('triggers.polled'), ' ', time(ctx, instance.last_polled_at)]
            : t('triggers.not_polled'),
          instance.last_error_code
            ? [' · ', h('code', {}, instance.last_error_code)]
            : '',
          !enabled && instance.status_reason
            ? [' · ', h('code', {}, instance.status_reason)]
            : '',
        ),
        error,
      ),
      badge(
        t(enabled ? 'triggers.status.enabled' : 'triggers.status.disabled'),
        enabled ? 'ok' : 'warn',
      ),
      toggle,
    );
  }

  function paint() {
    root.replaceChildren(
      h('h2', { id: 'triggers-title' }, t('triggers.title')),
      h('p', {}, t('triggers.lead')),
      instances.length
        ? h(
            'ul',
            { class: 'ds-list', 'aria-label': t('triggers.title') },
            instances.map(item),
          )
        : h('p', { 'data-empty': true }, t('triggers.empty')),
    );
  }

  paint();
  return root;
}
