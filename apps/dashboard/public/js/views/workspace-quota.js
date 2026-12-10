import { h } from '../dom.js';
import { openDialog } from './dialog.js';
import { showFormError } from './common.js';

// This month's call allowance for one workspace: usage, what is left, when it resets, and a dialog to change the workspace's own limit.
// All values are set as text; nothing from the API is parsed as HTML.
export function renderQuota(ctx, workspace) {
  const { t, formatNumber, formatDate } = ctx.i18n;
  const base = `workspaces/${encodeURIComponent(workspace.id)}`;
  let quota = workspace.quota;
  if (!quota) return h('div');
  const root = h('section', {
    'data-section': 'quota',
    'aria-labelledby': 'quota-title',
    class: 'quota',
  });
  const notice = h('p', { class: 'form-error', role: 'alert' });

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

  const member = ctx.mode === 'member';
  // Where the limit comes from: this workspace's own limit, else the server default. Members are not told server settings.
  const sourceText = () =>
    t(
      member && quota.source === 'env'
        ? 'member.quota.source.env'
        : `quota.source.${quota.source}`,
    );

  function paint() {
    const limited = quota.limit !== null;
    root.replaceChildren(
      h('h2', { id: 'quota-title' }, t('quota.title')),
      h(
        'div',
        { class: 'ds-stats' },
        tile(
          t('quota.used'),
          limited
            ? t('quota.used_of', {
                used: formatNumber(quota.used),
                limit: formatNumber(quota.limit),
              })
            : formatNumber(quota.used),
          quota.period,
        ),
        tile(
          t('quota.remaining'),
          limited ? formatNumber(quota.remaining) : t('common.none'),
          limited
            ? t('quota.resets', { date: formatDate(quota.resets_at) })
            : null,
        ),
      ),
      h('p', {}, limited ? sourceText() : t('quota.none')),
      // replaceChildren, unlike h(), would print null as text, so members get an empty string here.
      member
        ? ''
        : h(
            'p',
            {},
            h(
              'button',
              {
                class: 'ds-btn ds-btn--secondary ds-btn--md',
                type: 'button',
                'data-action': 'set-quota',
                onClick: openEditor,
              },
              t('quota.set'),
            ),
          ),
      notice,
    );
  }

  async function save(value, error, controls, opened) {
    controls.forEach((control) => {
      control.disabled = true;
    });
    try {
      await ctx.api.put(`${base}/quota`, { monthly_call_limit: value });
    } catch (failure) {
      if (failure?.code === 'unauthorized') return;
      showFormError(ctx, error, failure);
      controls.forEach((control) => {
        control.disabled = false;
      });
      return;
    }
    opened.close();
    try {
      quota = (await ctx.api.get(base)).quota;
      notice.replaceChildren();
      paint();
    } catch (failure) {
      if (failure?.name === 'AbortError' || failure?.code === 'unauthorized')
        return;
      showFormError(ctx, notice, failure);
    }
  }

  function openEditor() {
    const input = h('input', {
      class: 'ds-control',
      id: 'quota-limit',
      name: 'limit',
      inputmode: 'numeric',
      autocomplete: 'off',
      value: quota.source === 'workspace' ? String(quota.limit) : '',
    });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const useDefault = h(
      'button',
      {
        class: 'ds-btn ds-btn--ghost ds-btn--md',
        type: 'button',
        'data-action': 'use-default',
        onClick: () => save(null, error, [useDefault, saveButton], opened),
      },
      t('quota.use_default'),
    );
    const saveButton = h(
      'button',
      { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
      t('common.save'),
    );
    const form = h(
      'form',
      {
        novalidate: true,
        onSubmit: (event) => {
          event.preventDefault();
          const text = input.value.trim();
          if (!/^\d+$/.test(text) || Number(text) > 2147483647) {
            error.textContent = t('quota.invalid');
            return;
          }
          save(Number(text), error, [useDefault, saveButton], opened);
        },
      },
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: 'quota-limit' },
          t('quota.limit.label'),
        ),
        input,
        h('p', { class: 'ds-field__hint' }, t('quota.limit.hint')),
      ),
      error,
      h(
        'div',
        { class: 'ds-modal__foot' },
        h(
          'button',
          {
            class: 'ds-btn ds-btn--ghost ds-btn--md',
            type: 'button',
            onClick: () => opened.close(),
          },
          t('common.cancel'),
        ),
        useDefault,
        saveButton,
      ),
    );
    const opened = openDialog(ctx, { title: t('quota.set'), body: form });
  }

  paint();
  return root;
}
