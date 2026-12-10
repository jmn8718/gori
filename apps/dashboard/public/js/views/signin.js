import { h, clear } from '../dom.js';
import { errorParts } from './common.js';

// The admin key is validated with GET /me using the typed value, kept in sessionStorage on success, and the field is
// cleared after every attempt. It is never put in the URL.
export function renderSignin(ctx, { messageKey } = {}) {
  const { t } = ctx.i18n;
  const input = h('input', {
    class: 'ds-control',
    id: 'admin-key',
    type: 'password',
    autocomplete: 'off',
    spellcheck: 'false',
    required: true,
  });
  const error = h(
    'p',
    { class: 'signin__error', role: 'alert' },
    messageKey ? t(messageKey) : '',
  );
  const submit = h(
    'button',
    {
      class: 'ds-btn ds-btn--primary ds-btn--md signin__submit',
      type: 'submit',
    },
    t('signin.submit'),
  );

  const form = h(
    'form',
    {
      novalidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        const key = input.value;
        input.value = '';
        if (!key) return;
        submit.disabled = true;
        error.textContent = '';
        const api = ctx.makeApi(
          () => key,
          () => {},
        );
        try {
          await api.get('me');
          ctx.session.setKey(key);
          await ctx.navigate('#/');
        } catch (failure) {
          error.textContent =
            failure?.code === 'unauthorized'
              ? t('signin.invalid')
              : errorParts(ctx, failure).message;
          submit.disabled = false;
        }
      },
    },
    h(
      'div',
      { class: 'ds-field' },
      h(
        'label',
        { class: 'ds-field__label', for: 'admin-key' },
        t('signin.key'),
      ),
      input,
    ),
    error,
    submit,
  );

  const heading = h(
    'h1',
    { id: 'page-title', tabindex: '-1' },
    t('signin.title'),
  );
  const card = h('section', { class: 'signin__card ds-card' }, heading, form);
  const element = h('main', { class: 'signin', id: 'main' }, card);
  clear(ctx.document.getElementById('app'));
  return { element, heading };
}
