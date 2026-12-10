import { h, icon } from '../dom.js';
import { showFormError } from './common.js';

let counter = 0;

// A native <dialog> (focus trap, Esc, focus return come from the browser). `dismissible: false` blocks Esc and
// backdrop clicks: used where closing early would lose something, like a one-time token.
export function openDialog(
  ctx,
  { title, body, actions = [], size = 'md', dismissible = true },
) {
  const titleId = `dialog-title-${(counter += 1)}`;
  // A form dialog brings its buttons as a `.ds-modal__foot` at the end of its form. Lift it into the panel's footer so
  // the buttons sit in the real footer; submit buttons stay tied to the form through the `form` attribute.
  const bodyNode = h('div', { class: 'ds-modal__body' }, body);
  let foot = actions.length
    ? h('div', { class: 'ds-modal__foot' }, actions)
    : null;
  const formFoot = foot
    ? null
    : bodyNode.querySelector('form > .ds-modal__foot');
  if (formFoot) {
    const form = formFoot.parentElement;
    form.id ||= `dialog-form-${counter}`;
    formFoot
      .querySelectorAll('button[type=submit]')
      .forEach((button) => button.setAttribute('form', form.id));
    foot = formFoot;
  }
  // Non-dismissible dialogs are persistent: navigating keeps them (a one-time token must not be lost to a Back press);
  // only an explicit release, or signing out, removes them.
  const dialog = h(
    'dialog',
    {
      class: `ds-modal ds-modal--${size}`,
      'aria-labelledby': titleId,
      closedby: dismissible ? null : 'none',
      'data-persistent': dismissible ? null : true,
    },
    h(
      'div',
      { class: 'ds-modal__panel' },
      h('h2', { class: 'ds-modal__title', id: titleId }, title),
      bodyNode,
      foot,
    ),
  ); // no buttons, no footer
  if (!dismissible) {
    dialog.addEventListener('cancel', (event) => event.preventDefault());
    // A click on the backdrop is a click on the dialog itself; keep it from reaching the design system's closer.
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) event.stopPropagation();
    });
  }
  dialog.addEventListener('close', () => {
    // Chromium lets a second Esc close a dialog even when `cancel` was prevented. Put it back unless we released it.
    if (
      !dismissible &&
      dialog.dataset.released !== 'true' &&
      dialog.isConnected
    ) {
      dialog.showModal();
      return;
    }
    dialog.remove();
  });
  ctx.document.body.append(dialog);
  dialog.showModal();
  return {
    dialog,
    foot,
    close: () => {
      dialog.dataset.released = 'true';
      dialog.close();
    },
  };
}

// A side sheet: a dialog docked to the right edge (design-system `ds-sheet`). Esc and backdrop clicks close it.
export function openSheet(ctx, { title, body }) {
  const titleId = `dialog-title-${(counter += 1)}`;
  const dialog = h(
    'dialog',
    { class: 'ds-modal ds-sheet', 'aria-labelledby': titleId },
    h(
      'div',
      { class: 'ds-modal__panel' },
      h(
        'div',
        { class: 'ds-sheet__head' },
        h('h2', { class: 'ds-modal__title', id: titleId }, title),
        h(
          'button',
          {
            class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--md',
            type: 'button',
            'data-action': 'close-sheet',
            'aria-label': ctx.i18n.t('common.close'),
            onClick: () => dialog.close(),
          },
          icon('x'),
        ),
      ),
      h('div', { class: 'ds-modal__body' }, body),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove());
  ctx.document.body.append(dialog);
  dialog.showModal();
  return { dialog, close: () => dialog.close() };
}

// Closes open dialogs on navigation. Persistent ones stay unless `force` (signing out or an expired session).
export const closeAllDialogs = (document, { force = false } = {}) => {
  for (const dialog of document.querySelectorAll('dialog')) {
    if ('persistent' in dialog.dataset && !force) continue;
    dialog.dataset.released = 'true';
    try {
      dialog.close?.();
    } catch {
      /* already closed */
    }
    dialog.remove();
  }
};

// A yes/no dialog. `onConfirm` may be async; if it throws, the error code shows in the dialog and it stays open.
export function openConfirm(
  ctx,
  { title, body, confirmLabel, danger = false, onConfirm },
) {
  const { t } = ctx.i18n;
  const error = h('p', { class: 'form-error', role: 'alert' });
  const confirm = h(
    'button',
    {
      class: `ds-btn ${danger ? 'ds-btn--danger-outline' : 'ds-btn--primary'} ds-btn--md`,
      type: 'button',
      'data-action': 'confirm',
      onClick: async () => {
        confirm.disabled = true;
        try {
          await onConfirm();
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          confirm.disabled = false;
          showFormError(ctx, error, failure);
          return;
        }
        opened.close();
      },
    },
    confirmLabel ?? t('common.confirm'),
  );
  const opened = openDialog(ctx, {
    title,
    body: [h('p', {}, body), error],
    actions: [
      h(
        'button',
        {
          class: 'ds-btn ds-btn--ghost ds-btn--md',
          type: 'button',
          onClick: () => opened.close(),
        },
        t('common.cancel'),
      ),
      confirm,
    ],
  });
  return opened;
}
