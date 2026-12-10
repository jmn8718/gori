import { h, icon } from '../dom.js';
import { shortId } from '../format.js';
import { openDialog } from './dialog.js';
import { emptyState, errorState } from './states.js';
import {
  badge,
  errorParts,
  isAbortOrAuth,
  providerName,
  showFormError,
  table,
  time,
} from './common.js';

const EXPIRY_DAYS = ['30', '90', '365'];

export async function renderKeys(ctx, workspace) {
  const { t } = ctx.i18n;
  const base = `workspaces/${encodeURIComponent(workspace.id)}/keys`;
  let keys = await ctx.api.get(base, { signal: ctx.signal });

  const { element: tableElement, tbody } = table(ctx, {
    caption: t('keys.caption'),
    headers: [
      '',
      t('keys.col.name'),
      t('keys.col.tools'),
      t('keys.col.expires'),
      t('keys.col.created'),
      t('keys.col.status'),
    ],
  });
  const empty = h('div');
  const notice = h('div', { 'data-notice': true });

  // A failed reload is reported on the page with Retry (the dialog that triggered it is already closed).
  const refresh = async () => {
    try {
      keys = await ctx.api.get(base);
      notice.replaceChildren();
      paint();
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      notice.replaceChildren(errorState(ctx, failure, refresh));
    }
  };

  function status(key) {
    if (key.revoked_at) return badge(t('keys.status.revoked'), 'danger');
    if (key.expires_at && Date.parse(key.expires_at) <= Date.now())
      return badge(t('keys.status.expired'), 'warn');
    return badge(t('keys.status.active'), 'ok');
  }

  function paint() {
    tbody.replaceChildren(
      ...keys.map((key) =>
        h(
          'tr',
          {},
          h(
            'td',
            { class: 'cell-icon' },
            h(
              'button',
              {
                class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
                type: 'button',
                'data-action': 'view-key',
                'data-key-id': key.id,
                'aria-label': t('keys.view', { name: key.name }),
                title: t('keys.view', { name: key.name }),
                onClick: () => openDetails(key),
              },
              icon('eye'),
            ),
          ),
          h('th', { scope: 'row' }, key.name),
          h(
            'td',
            {},
            key.scope
              ? h('code', {}, key.scope.join(', '))
              : t('keys.tools.all'),
          ),
          h(
            'td',
            {},
            key.expires_at
              ? ctx.i18n.formatDate(key.expires_at)
              : t('keys.expires.never'),
          ),
          h('td', {}, time(ctx, key.created_at)),
          h('td', {}, status(key)),
        ),
      ),
    );
    tableElement.hidden = keys.length === 0;
    empty.replaceChildren(
      keys.length === 0 ? emptyState(ctx, { message: t('keys.empty') }) : '',
    );
  }

  // The token exists only in this closure and this dialog; confirming blanks the node and drops the dialog.
  function showToken(created) {
    let token = created.token;
    const code = h('code', { class: 'token', 'data-token': true }, token);
    const copy = h(
      'button',
      {
        class: 'ds-btn ds-btn--secondary ds-btn--md',
        type: 'button',
        onClick: async () => {
          if (await ctx.copyText(token)) copy.textContent = t('common.copied');
        },
      },
      t('common.copy'),
    );
    const done = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'button',
        'data-action': 'confirm-token',
        onClick: async () => {
          token = null;
          code.textContent = '';
          opened.close();
          await refresh();
        },
      },
      t('keys.token.stored'),
    );
    const opened = openDialog(ctx, {
      title: t('keys.token.title'),
      dismissible: false,
      body: [h('p', {}, t('keys.token.warning')), code],
      actions: [copy, done],
    });
  }

  // The scope picker: tools grouped by ID prefix, each group with an "all" box that maps to `<prefix>.*`.
  function scopePicker(tools) {
    const groups = new Map();
    for (const tool of tools) {
      const prefix = tool.id.split('.')[0];
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix).push(tool);
    }
    const choice = (attrs, label) =>
      h(
        'label',
        { class: 'ds-choice' },
        h('input', { type: 'checkbox', class: 'ds-choice__box', ...attrs }),
        h('span', { class: 'ds-choice__text' }, label),
      );
    const sections = [...groups].map(([prefix, members]) => {
      const name = providerName(ctx, prefix);
      const all = choice(
        { 'data-scope': `${prefix}.*` },
        t('keys.create.scope.group', { group: name }),
      );
      const boxes = members.map((tool) =>
        choice({ 'data-scope': tool.id, 'data-group': prefix }, tool.title),
      );
      all.querySelector('input').addEventListener('change', (event) => {
        for (const box of boxes)
          box.querySelector('input').disabled = event.currentTarget.checked;
      });
      return h('div', { class: 'scope-group' }, all, ...boxes);
    });
    const list = h('div', { class: 'scope-list', hidden: true }, ...sections);
    const limit = choice({ name: 'limit-tools' }, t('keys.create.scope.some'));
    limit.querySelector('input').addEventListener('change', (event) => {
      list.hidden = !event.currentTarget.checked;
    });
    const read = () => {
      if (!limit.querySelector('input').checked) return undefined;
      const checked = [...list.querySelectorAll('input[data-scope]')]
        .filter((box) => box.checked && !box.disabled)
        .map((box) => box.getAttribute('data-scope'));
      return checked.sort();
    };
    return {
      element: h(
        'fieldset',
        { class: 'ds-field' },
        h('legend', { class: 'ds-field__label' }, t('keys.create.scope')),
        limit,
        list,
      ),
      read,
    };
  }

  function openCreate() {
    // The dialog opens at once; the tool list fills its slot when it arrives. Until then, or if it fails, the key allows all tools.
    let picker;
    const scopeSlot = h('div', { 'data-scope-slot': true });
    ctx.api.get('tools').then(
      (tools) => {
        picker = scopePicker(tools);
        scopeSlot.replaceChildren(picker.element);
      },
      (failure) => {
        if (failure?.code === 'unauthorized') return;
        scopeSlot.replaceChildren(
          h(
            'p',
            { class: 'form-error', role: 'alert' },
            errorParts(ctx, failure).message,
          ),
        );
      },
    );
    const input = h('input', {
      class: 'ds-control',
      id: 'key-name',
      name: 'name',
      maxlength: '100',
      required: true,
      autocomplete: 'off',
    });
    const expiry = h(
      'select',
      {
        class: 'ds-control ds-control--select',
        id: 'key-expiry',
        name: 'expiry',
      },
      h('option', { value: '' }, t('keys.create.expiry.never')),
      ...EXPIRY_DAYS.map((days) =>
        h('option', { value: days }, t(`keys.create.expiry.${days}d`)),
      ),
    );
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
          const scope = picker?.read();
          if (scope && scope.length === 0) {
            error.replaceChildren(t('keys.create.scope.none_selected'));
            return;
          }
          const body = {
            name,
            ...(scope ? { scope } : {}),
            ...(expiry.value
              ? {
                  expires_at: new Date(
                    Date.now() + Number(expiry.value) * 86_400_000,
                  ).toISOString(),
                }
              : {}),
          };
          create.disabled = true;
          error.replaceChildren();
          try {
            const created = await ctx.api.post(base, body);
            opened.close();
            showToken(created);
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
          { class: 'ds-field__label', for: 'key-name' },
          t('keys.create.name'),
        ),
        input,
        h('p', { class: 'ds-field__hint' }, t('keys.create.hint')),
      ),
      scopeSlot,
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: 'key-expiry' },
          t('keys.create.expiry'),
        ),
        expiry,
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
      title: t('keys.create.title'),
      body: form,
    });
  }

  // Only the hash and the last four characters are stored; keys made before those were kept show dots alone.
  function openDetails(key) {
    const row = (label, value) =>
      h(
        'div',
        { class: 'ds-details__row' },
        h('dt', {}, label),
        h('dd', {}, value),
      );
    const close = h(
      'button',
      {
        class: 'ds-btn ds-btn--ghost ds-btn--md',
        type: 'button',
        onClick: () => opened.close(),
      },
      t('common.close'),
    );
    const revoke = h(
      'button',
      {
        class: 'ds-btn ds-btn--danger-outline ds-btn--md',
        type: 'button',
        'data-action': 'revoke',
        onClick: () => {
          opened.close();
          openRevoke(key);
        },
      },
      t('keys.revoke'),
    );
    const opened = openDialog(ctx, {
      title: key.name,
      body: h(
        'dl',
        { class: 'ds-details', 'data-key-details': true },
        row(
          t('keys.detail.key'),
          h(
            'code',
            { 'data-masked-key': true },
            `gori_${'•'.repeat(12)}${key.token_last4 ?? '••••'}`,
          ),
        ),
        row(t('keys.col.status'), status(key)),
        row(
          t('keys.col.tools'),
          key.scope ? h('code', {}, key.scope.join(', ')) : t('keys.tools.all'),
        ),
        row(
          t('keys.col.expires'),
          key.expires_at
            ? ctx.i18n.formatDate(key.expires_at)
            : t('keys.expires.never'),
        ),
        row(t('keys.col.created'), time(ctx, key.created_at)),
        key.revoked_at
          ? row(t('keys.detail.revoked'), time(ctx, key.revoked_at))
          : null,
      ),
      actions: key.revoked_at ? [close] : [close, revoke],
    });
  }

  // Typing the key's name guards against a slip. If another key shares the name, the id prefix is what to type.
  function openRevoke(key) {
    const expected = keys.some(
      (other) => other.id !== key.id && other.name === key.name,
    )
      ? shortId(key.id)
      : key.name;
    const input = h('input', {
      class: 'ds-control',
      id: 'revoke-confirm',
      name: 'confirm',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const confirm = h(
      'button',
      {
        class: 'ds-btn ds-btn--danger-outline ds-btn--md',
        type: 'button',
        'data-action': 'confirm-revoke',
        disabled: true,
        onClick: async () => {
          confirm.disabled = true;
          try {
            await ctx.api.delete(`${base}/${encodeURIComponent(key.id)}`);
          } catch (failure) {
            if (failure?.code === 'unauthorized') return;
            showFormError(ctx, error, failure);
            confirm.disabled = input.value !== expected;
            return;
          }
          opened.close();
          await refresh();
        },
      },
      t('keys.revoke.confirm'),
    );
    input.addEventListener('input', () => {
      confirm.disabled = input.value !== expected;
    });
    const opened = openDialog(ctx, {
      title: t('keys.revoke.title', { name: key.name }),
      body: [
        h('p', {}, t('keys.revoke.breaks')),
        h(
          'div',
          { class: 'ds-field' },
          h(
            'label',
            { class: 'ds-field__label', for: 'revoke-confirm' },
            t('keys.revoke.type', { expected }),
          ),
          input,
        ),
        error,
      ],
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
  }

  paint();
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'ds-toolbar' },
      h(
        'div',
        { class: 'ds-toolbar__end' },
        h(
          'button',
          {
            class: 'ds-btn ds-btn--primary ds-btn--md',
            type: 'button',
            'data-action': 'create-key',
            onClick: openCreate,
          },
          t('keys.create'),
        ),
      ),
    ),
    notice,
    tableElement,
    empty,
  );
}
