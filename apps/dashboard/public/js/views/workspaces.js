import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { openDialog } from './dialog.js';
import { emptyState, errorState } from './states.js';
import { isAbortOrAuth, showFormError, table, time } from './common.js';

export async function renderWorkspaces(ctx) {
  const { t } = ctx.i18n;
  const rows = new Map();
  let next = null;

  const page = async (cursor) => {
    const result = await ctx.api.get('workspaces', {
      query: { limit: 50, cursor },
      signal: ctx.signal,
    });
    for (const workspace of result.items)
      if (!rows.has(workspace.id)) rows.set(workspace.id, workspace);
    next = result.next_cursor;
  };
  await page();

  const { element: tableElement, tbody } = table(ctx, {
    caption: t('workspaces.caption'),
    headers: [
      { text: t('workspaces.col.open'), hidden: true },
      t('workspaces.col.name'),
      t('workspaces.col.created'),
      t('workspaces.col.id'),
    ],
  });
  const more = h('div', { class: 'toolbar-end' });
  const empty = h('div');
  const root = h('div', {});

  const openCreate = () => {
    const input = h('input', {
      class: 'ds-control',
      id: 'workspace-name',
      name: 'name',
      maxlength: '100',
      required: true,
      autocomplete: 'off',
    });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const create = h(
      'button',
      { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
      t('common.create'),
    );
    const form = h(
      'form',
      {
        novalidate: true,
        onSubmit: async (event) => {
          event.preventDefault();
          const name = input.value.trim();
          if (!name) return;
          create.disabled = true;
          error.replaceChildren();
          try {
            const workspace = await ctx.api.post('workspaces', { name });
            rows.set(workspace.id, workspace);
            opened.close();
            paint(workspace.id);
          } catch (failure) {
            if (failure?.code === 'unauthorized') return;
            showFormError(ctx, error, failure);
            create.disabled = false;
          }
        },
      },
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: 'workspace-name' },
          t('workspaces.create.name'),
        ),
        input,
        h('p', { class: 'ds-field__hint' }, t('workspaces.create.hint')),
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
        create,
      ),
    );
    const opened = openDialog(ctx, {
      title: t('workspaces.create.title'),
      body: form,
    });
  };

  const createButton = h(
    'button',
    {
      class: 'ds-btn ds-btn--primary ds-btn--md',
      type: 'button',
      'data-action': 'create-workspace',
      onClick: openCreate,
    },
    t('workspaces.create'),
  );

  // A failed page keeps the rows already shown and offers Retry in the same place.
  async function loadMore() {
    try {
      await page(next);
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      more.replaceChildren(errorState(ctx, failure, loadMore));
      return;
    }
    paint();
  }

  // Newest first: a workspace created in this page goes to the top, the rest keep the server's order.
  function paint(newestId) {
    const ordered = [...rows.values()];
    if (newestId)
      ordered.sort((a, b) =>
        a.id === newestId ? -1 : b.id === newestId ? 1 : 0,
      );
    tbody.replaceChildren(
      ...ordered.map((workspace) =>
        h(
          'tr',
          {},
          h(
            'td',
            { class: 'cell-icon' },
            h(
              'a',
              {
                class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
                href: buildHash('workspace', { id: workspace.id }),
                'data-action': 'open-workspace',
                'aria-label': t('workspaces.open', { name: workspace.name }),
                title: t('workspaces.open', { name: workspace.name }),
              },
              icon('eye'),
            ),
          ),
          h('th', { scope: 'row' }, workspace.name),
          h('td', {}, time(ctx, workspace.created_at)),
          h('td', {}, h('code', {}, workspace.id)),
        ),
      ),
    );
    tableElement.hidden = rows.size === 0;
    empty.replaceChildren(
      rows.size === 0
        ? emptyState(ctx, {
            message: t('workspaces.empty'),
            actionLabel: t('workspaces.create'),
            onAction: openCreate,
          })
        : '',
    );
    more.replaceChildren(
      next
        ? h(
            'button',
            {
              class: 'ds-btn ds-btn--secondary ds-btn--md',
              type: 'button',
              'data-action': 'load-more',
              onClick: (event) => {
                event.currentTarget.disabled = true;
                loadMore();
              },
            },
            t('common.load_more'),
          )
        : '',
    );
  }
  paint();
  root.append(
    h(
      'div',
      { class: 'ds-toolbar' },
      h('div', { class: 'ds-toolbar__end' }, createButton),
    ),
    tableElement,
    empty,
    more,
  );
  return root;
}
