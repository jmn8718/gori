import { h } from '../dom.js';
import { showFormError } from './common.js';
import { currentWorkspaceId } from './account-menu.js';

// Preferences kept in this browser: language and theme. Both apply at once; there is nothing to save.
export async function renderSettings(ctx, route) {
  const { t } = ctx.i18n;
  const field = (control, label) =>
    h(
      'div',
      { class: 'ds-field' },
      h('label', { class: 'ds-field__label', for: control.id }, label),
      control,
    );
  const option = (value, label, current, attributes = {}) =>
    h(
      'option',
      {
        value,
        ...attributes,
        ...(current === value ? { selected: true } : {}),
      },
      label,
    );
  // Each language is named in itself, so a reader can find theirs whatever the page is in.
  const language = h(
    'select',
    {
      class: 'ds-control ds-control--select',
      id: 'settings-language',
      'data-action': 'language',
      onChange: (event) => ctx.setLanguage(event.currentTarget.value),
    },
    [
      ['en', 'English'],
      ['ko', '한국어'],
    ].map(([code, label]) =>
      option(code, label, ctx.i18n.lang, { lang: code }),
    ),
  );
  const theme = h(
    'select',
    {
      class: 'ds-control ds-control--select',
      id: 'settings-theme',
      'data-action': 'theme',
      onChange: (event) => ctx.theme.set(event.currentTarget.value),
    },
    ['light', 'dark'].map((value) =>
      option(value, t(`settings.theme.${value}`), ctx.theme.current()),
    ),
  );
  return h(
    'section',
    { class: 'settings', 'data-section': 'settings' },
    field(language, t('lang.label')),
    field(theme, t('settings.theme')),
    await approvalDefault(ctx, route, field, option),
  );
}

// The workspace's approval default for write tools (the '*' policy): a member's setting for the workspace in view, saved on change.
// Without a workspace (the operator, or a member with none open) or without policies, the control is not shown.
async function approvalDefault(ctx, route, field, option) {
  const id = currentWorkspaceId(ctx, route);
  if (!id) return null;
  const { t } = ctx.i18n;
  const path = `workspaces/${encodeURIComponent(id)}`;
  const policies = await ctx.api
    .get(`${path}/tool-policies`, { signal: ctx.signal })
    .catch(() => null);
  if (!policies) return null;
  const error = h('p', { class: 'form-error', role: 'alert' });
  const select = h(
    'select',
    {
      class: 'ds-control ds-control--select',
      id: 'settings-approval-default',
      'data-action': 'approval-default',
      onChange: async (event) => {
        const input = event.currentTarget;
        error.replaceChildren();
        input.disabled = true;
        try {
          await ctx.api.put(`${path}/approval-default`, {
            approval: input.value === 'default' ? null : input.value,
          });
        } catch (failure) {
          input.value = input.dataset.saved;
          if (failure?.code !== 'unauthorized')
            showFormError(ctx, error, failure);
        }
        input.dataset.saved = input.value;
        input.disabled = false;
      },
    },
    [
      ['default', 'settings.approval.default'],
      ['required', 'settings.approval.required'],
      ['none', 'settings.approval.none'],
    ].map(([value, key]) =>
      option(value, t(key), policies.workspace_default ?? 'default'),
    ),
  );
  select.dataset.saved = select.value;
  return h(
    'div',
    {},
    field(select, t('settings.approval')),
    h('p', { class: 'ds-list__meta' }, t('settings.approval.help')),
    error,
  );
}
