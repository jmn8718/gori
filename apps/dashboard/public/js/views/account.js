import { h } from '../dom.js';
import { showFormError } from './common.js';
import { initial } from './account-menu.js';

// The member's own account: the sign-in email (read-only, since sign-in and invites match on it) and an optional display
// name shown to other members instead of the email. An empty name clears it.
export async function renderAccount(ctx) {
  const { t } = ctx.i18n;
  const me = await ctx.api.get('me', { signal: ctx.signal });
  const field = (input, label, hint) =>
    h(
      'div',
      { class: 'ds-field' },
      h('label', { class: 'ds-field__label', for: input.id }, label),
      input,
      h('p', { class: 'ds-field__hint' }, hint),
    );
  const email = h('input', {
    class: 'ds-control',
    id: 'account-email',
    type: 'email',
    value: me.user.email,
    readonly: true,
  });
  const name = h('input', {
    class: 'ds-control',
    id: 'account-name',
    name: 'name',
    autocomplete: 'name',
    maxlength: 100,
    value: me.user.name ?? '',
  });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const status = h('p', { role: 'status' });
  const save = h(
    'button',
    { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
    t('common.save'),
  );
  const form = h(
    'form',
    {
      'data-form': 'account',
      novalidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        save.disabled = true;
        error.replaceChildren();
        status.replaceChildren();
        let user;
        try {
          user = await ctx.api.patch('me', { name: name.value });
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          showFormError(ctx, error, failure);
          save.disabled = false;
          return;
        }
        // ctx.me is shared with the app, so later pages (home, invite) show the new name without another GET me.
        if (ctx.me) ctx.me.user = user;
        // The account menu was drawn with the old name.
        const shown = user.name || user.email;
        ctx.document
          .querySelector('.account-menu__name')
          ?.replaceChildren(shown);
        ctx.document
          .querySelector('.account-menu__avatar')
          ?.replaceChildren(initial(shown));
        name.value = user.name ?? '';
        status.textContent = t('account.saved');
        save.disabled = false;
      },
    },
    field(email, t('account.email'), t('account.email.hint')),
    field(name, t('account.name'), t('account.name.hint')),
    error,
    status,
    h('div', {}, save),
  );
  return h(
    'section',
    { 'data-section': 'account' },
    h('p', {}, t('account.lead')),
    form,
  );
}
