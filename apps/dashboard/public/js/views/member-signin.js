import { h, clear } from '../dom.js';
import { errorParts } from './common.js';

// Member sign-in: an email, then the code sent to it. The server answers the same whether or not the email is known.
// On success the page renders its current address again, so an invite link opened signed out comes back to the invite.
export function renderMemberSignin(ctx, { messageKey } = {}) {
  const { t } = ctx.i18n;
  const api = ctx.makeApi(null, () => {});
  const heading = h(
    'h1',
    { id: 'page-title', tabindex: '-1' },
    t('signin.title'),
  );
  const body = h('div', {});
  let email = '';

  const field = (id, label, input, hint) =>
    h(
      'div',
      { class: 'ds-field' },
      h('label', { class: 'ds-field__label', for: id }, label),
      input,
      hint ? h('p', { class: 'ds-field__hint' }, hint) : null,
    );

  function emailStep(message) {
    const input = h('input', {
      class: 'ds-control',
      id: 'member-email',
      name: 'email',
      type: 'email',
      autocomplete: 'email',
      required: true,
      value: email,
    });
    const error = h(
      'p',
      { class: 'signin__error', role: 'alert' },
      message ?? '',
    );
    const submit = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md signin__submit',
        type: 'submit',
      },
      t('member.signin.send'),
    );
    body.replaceChildren(
      h('p', {}, t('member.signin.lead')),
      h(
        'form',
        {
          novalidate: true,
          onSubmit: async (event) => {
            event.preventDefault();
            const value = input.value.trim();
            if (!value) return;
            submit.disabled = true;
            error.replaceChildren();
            try {
              await api.post('sign-in', { email: value, lang: ctx.i18n.lang });
            } catch (failure) {
              error.textContent = errorParts(ctx, failure).message; // people signing in get the sentence, not the error code
              submit.disabled = false;
              return;
            }
            email = value;
            codeStep();
          },
        },
        field(input.id, t('member.signin.email'), input),
        error,
        h('div', {}, submit),
      ),
    );
  }

  function codeStep() {
    const input = h('input', {
      class: 'ds-control',
      id: 'member-code',
      name: 'code',
      inputmode: 'numeric',
      autocomplete: 'one-time-code',
      spellcheck: 'false',
      required: true,
    });
    const error = h('p', { class: 'signin__error', role: 'alert' });
    const submit = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md signin__submit',
        type: 'submit',
      },
      t('signin.submit'),
    );
    const back = h(
      'button',
      {
        class: 'ds-btn ds-btn--ghost ds-btn--md signin__submit',
        type: 'button',
        'data-action': 'change-email',
        onClick: () => emailStep(),
      },
      t('member.signin.change_email'),
    );
    body.replaceChildren(
      h('p', {}, t('member.signin.code_lead', { email })),
      h(
        'form',
        {
          novalidate: true,
          onSubmit: async (event) => {
            event.preventDefault();
            const code = input.value.trim();
            input.value = '';
            if (!code) return;
            submit.disabled = true;
            error.replaceChildren();
            let me;
            try {
              me = await api.post('sign-in/verify', { email, code });
            } catch (failure) {
              error.textContent = errorParts(ctx, failure).message; // people signing in get the sentence, not the error code
              submit.disabled = false;
              return;
            }
            ctx.me = me;
            await ctx.rerender();
          },
        },
        field(input.id, t('member.signin.code'), input),
        error,
        h('div', { class: 'signin__actions' }, submit, back),
      ),
    );
    input.focus();
  }

  emailStep(messageKey ? t(messageKey) : '');
  const card = h('section', { class: 'signin__card ds-card' }, heading, body);
  const element = h('main', { class: 'signin', id: 'main' }, card);
  clear(ctx.document.getElementById('app'));
  return { element, heading };
}
