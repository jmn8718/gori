import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { openSheet } from './dialog.js';
import { emptyState, errorState } from './states.js';
import { isAbortOrAuth, table } from './common.js';

const RANGES = ['24h', '7d', '30d'];

// The shared body of Executions and the Audit log: workspace and time-range filters (API side, kept in the link),
// optional in-page filters, cursor "Load more", and a side sheet per row.
//   config: { path, route, caption, headers, row(ctx, item, openDetails) -> cells[], sheetTitle, fields(item) -> [[label, Node|string]],
//             emptyKey, timeField, inPage?: { match(item, filters) }, scope?, byId? }
// `byId` adds an id field: `?id=` in the link loads that one record, whatever its age, and opens its details.
// A workspace tab passes `scope`, the query that picks its workspace ({} on the member route): it lists all time, without filters.
export async function renderHistory(ctx, route, config) {
  const { t } = ctx.i18n;
  const range = RANGES.includes(route.query.since) ? route.query.since : '7d';
  const workspace = route.query.workspace ?? '';
  const wanted = config.byId && route.query.id ? route.query.id : '';
  const inPage = {
    tool: route.query.tool ?? '',
    outcome: route.query.outcome ?? '',
  };
  const items = new Map();
  let next = null;

  const load = async (cursor) => {
    const query = wanted
      ? { ...config.scope, id: wanted, limit: 50, cursor }
      : config.scope
        ? { ...config.scope, limit: 50, cursor }
        : {
            workspace: workspace || undefined,
            since: range,
            limit: 50,
            cursor,
          };
    const page = await ctx.api.get(config.path, { query, signal: ctx.signal });
    for (const item of page.items)
      if (!items.has(item.id)) items.set(item.id, item);
    next = page.next_cursor;
  };
  const [workspaces] = await Promise.all([
    config.scope
      ? { items: [] }
      : ctx.api
          .get('workspaces', { query: { limit: 200 }, signal: ctx.signal })
          .catch((error) => {
            if (isAbortOrAuth(error)) throw error;
            return { items: [] };
          }),
    load(),
  ]);

  const go = (query) =>
    ctx.navigate(buildHash(route.name, {}, { ...route.query, ...query }));
  const option = (value, label, selected) =>
    h('option', { value, selected: selected || null }, label);
  const workspaceOptions = [
    option('', t('history.filter.all'), workspace === ''),
    option('operator', t('history.filter.operator'), workspace === 'operator'),
    ...workspaces.items.map((item) =>
      option(item.id, item.name, workspace === item.id),
    ),
  ];
  if (
    workspace &&
    workspace !== 'operator' &&
    !workspaces.items.some((item) => item.id === workspace)
  )
    workspaceOptions.push(option(workspace, workspace, true));

  const field = (label, control) =>
    h(
      'div',
      { class: 'ds-field filter' },
      h('label', { class: 'ds-field__label' }, label, control),
    );
  const workspaceSelect = h(
    'select',
    {
      class: 'ds-control ds-control--select',
      name: 'workspace',
      onChange: (event) =>
        go({ workspace: event.currentTarget.value, since: range }),
    },
    workspaceOptions,
  );
  const rangeSelect = h(
    'select',
    {
      class: 'ds-control ds-control--select',
      name: 'since',
      onChange: (event) => go({ since: event.currentTarget.value }),
    },
    RANGES.map((value) =>
      option(value, t(`history.range.${value}`), value === range),
    ),
  );
  const filters = config.scope
    ? []
    : [
        field(t('history.filter.workspace'), workspaceSelect),
        field(t('history.filter.range'), rangeSelect),
      ];

  const { element: tableElement, tbody } = table(ctx, {
    caption: config.caption,
    headers: [{ text: t('history.open'), hidden: true }, ...config.headers],
  });
  tableElement.classList.add('ds-table--stack');
  const message = h('div');
  const more = h('div', { class: 'toolbar-end' });
  let note = null;

  // A failed page keeps the rows already shown and offers Retry in the same place.
  async function loadMore() {
    try {
      await load(next);
    } catch (error) {
      if (isAbortOrAuth(error)) return;
      more.replaceChildren(errorState(ctx, error, loadMore));
      return;
    }
    paint();
  }

  function paint() {
    const visible = [...items.values()].filter(
      (item) => !config.inPage || config.inPage.match(item, inPage),
    );
    tbody.replaceChildren(
      ...visible.map((item) => {
        const openDetails = () =>
          openSheet(ctx, {
            title: t(config.sheetTitle),
            body: h(
              'dl',
              { class: 'ds-details' },
              config
                .fields(item)
                .map(([label, value]) =>
                  h(
                    'div',
                    { class: 'ds-details__row' },
                    h('dt', {}, label),
                    h('dd', {}, value),
                  ),
                ),
            ),
          });
        const cells = config.row(ctx, item);
        // The details button gets its own narrow first column; the first data cell (the time) is the row heading.
        const open = h(
          'button',
          {
            class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
            type: 'button',
            'data-action': 'open-details',
            'aria-label': t('history.open'),
            title: t('history.open'),
            onClick: openDetails,
          },
          icon('file-text'),
        );
        return h(
          'tr',
          {},
          h('td', { class: 'cell-icon' }, open),
          cells.map((cell, index) =>
            h(
              index === 0 ? 'th' : 'td',
              {
                scope: index === 0 ? 'row' : null,
                'data-label':
                  config.headers[index].text ?? config.headers[index],
              },
              cell,
            ),
          ),
        );
      }),
    );
    tableElement.hidden = visible.length === 0;
    message.replaceChildren(
      items.size === 0
        ? emptyState(ctx, { message: t(config.emptyKey) })
        : visible.length === 0
          ? h('p', {}, t('history.nomatch'))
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

  if (config.inPage) {
    const update = () => {
      ctx.setHash(
        buildHash(
          route.name,
          {},
          { ...route.query, tool: inPage.tool, outcome: inPage.outcome },
        ),
      );
      paint();
    };
    filters.push(
      field(
        t('history.filter.tool'),
        h('input', {
          class: 'ds-control',
          type: 'search',
          name: 'tool',
          value: inPage.tool,
          autocomplete: 'off',
          onInput: (event) => {
            inPage.tool = event.currentTarget.value.trim();
            update();
          },
        }),
      ),
      field(
        t('history.filter.outcome'),
        h(
          'select',
          {
            class: 'ds-control ds-control--select',
            name: 'outcome',
            onChange: (event) => {
              inPage.outcome = event.currentTarget.value;
              update();
            },
          },
          ['', 'success', 'error'].map((value) =>
            option(
              value,
              t(`history.outcome.${value || 'all'}`),
              value === inPage.outcome,
            ),
          ),
        ),
      ),
    );
    note = h(
      'p',
      { class: 'ds-field__hint', 'data-note': 'inpage' },
      t('history.note.inpage'),
    );
  }

  if (config.byId) {
    const input = h('input', {
      class: 'ds-control',
      type: 'search',
      name: 'id',
      value: wanted,
      autocomplete: 'off',
      spellcheck: 'false',
    });
    filters.push(
      h(
        'form',
        {
          class: 'filter',
          role: 'search',
          onSubmit: (event) => {
            event.preventDefault();
            ctx.navigate(
              buildHash(route.name, route.params, {
                ...route.query,
                id: input.value.trim(),
              }),
            );
          },
        },
        field(t('history.filter.id'), input),
      ),
    );
  }

  paint();
  if (wanted && items.size === 1)
    tbody.querySelector('[data-action=open-details]')?.click();
  return h(
    'div',
    {},
    filters.length ? h('div', { class: 'filters' }, filters) : null,
    note,
    tableElement,
    message,
    more,
  );
}
