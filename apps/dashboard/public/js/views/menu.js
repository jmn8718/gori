import { h, icon } from '../dom.js';

let counter = 0;

// A popover menu's behaviour: the button toggles the panel and keeps aria-expanded in step; Escape and an outside click close it
// (Escape returns focus to the button); the arrow keys move between the visible menu items; choosing an item closes it.
// `first` picks what takes focus on opening (the first item by default).
export function popover(ctx, { root, button, panel, first }) {
  const items = () =>
    [...panel.querySelectorAll('[role=menuitem]')].filter(
      (item) => !item.closest('[hidden]'),
    );
  const outside = (event) => {
    if (!root.contains(event.target)) close();
  };
  function close({ focus = false } = {}) {
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    ctx.document.removeEventListener('click', outside);
    if (focus) button.focus();
  }
  function open() {
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    ctx.document.addEventListener('click', outside);
    (first?.() ?? items()[0])?.focus();
  }
  button.addEventListener('click', () =>
    panel.hidden ? open() : close({ focus: true }),
  );
  // Close before the item's own action runs elsewhere (a dialog, a navigation), so it never stays open behind it. Focus returns to the button, so an action that leaves the page open (a failure) keeps it; a dialog then takes focus itself.
  panel.addEventListener(
    'click',
    (event) => {
      if (event.target.closest('[role=menuitem]')) close({ focus: true });
    },
    { capture: true },
  );
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !panel.hidden) {
      event.preventDefault();
      close({ focus: true });
      return;
    }
    if (panel.hidden || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp'))
      return;
    event.preventDefault();
    const list = items();
    const at = list.indexOf(ctx.document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    list[
      at === -1
        ? step === 1
          ? 0
          : list.length - 1
        : (at + step + list.length) % list.length
    ]?.focus();
  });
  return { open, close };
}

// An (i) button beside a title whose text shows in a small popover: on hover or focus, and pinned open by a click (Escape or an
// outside click closes it). The text stays in the page for screen readers through aria-describedby.
export function infoTip(ctx, { label, text }) {
  const id = `info-tip-${(counter += 1)}`;
  const button = h(
    'button',
    {
      class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
      type: 'button',
      'data-action': 'info',
      'aria-label': label,
      title: label,
      'aria-expanded': 'false',
      'aria-controls': id,
      'aria-describedby': id,
    },
    icon('info'),
  );
  const panel = h(
    'p',
    { class: 'info-tip__panel', id, role: 'tooltip', hidden: true },
    text,
  );
  const root = h('span', { class: 'info-tip' }, button, panel);
  popover(ctx, { root, button, panel, first: () => null });
  return root;
}

// A "⋯" row menu. `items` are [action, text, onSelect, { danger }?].
export function rowMenu(ctx, { label, name = 'row', items }) {
  const id = `row-menu-${(counter += 1)}`;
  const button = h(
    'button',
    {
      class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
      type: 'button',
      'data-action': `${name}-menu`,
      'aria-label': label,
      title: label,
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-controls': id,
    },
    icon('ellipsis'),
  );
  const panel = h(
    'ul',
    {
      class: 'account-menu__list row-menu__panel',
      id,
      role: 'menu',
      'aria-label': label,
      'data-menu': name,
      hidden: true,
    },
    items.map(([action, text, onSelect, { danger } = {}]) =>
      h(
        'li',
        { role: 'none' },
        h(
          'button',
          {
            class: `account-menu__item${danger ? ' row-menu__item--danger' : ''}`,
            type: 'button',
            role: 'menuitem',
            'data-action': action,
            onClick: onSelect,
          },
          text,
        ),
      ),
    ),
  );
  const root = h('div', { class: 'row-menu' }, button, panel);
  popover(ctx, { root, button, panel });
  return root;
}
