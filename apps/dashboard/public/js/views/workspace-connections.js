import { h, icon } from '../dom.js';
import { openDialog } from './dialog.js';
import { badge, providerName, showFormError } from './common.js';
import { infoTip } from './menu.js';

// The results the OAuth callback hands back in ?oauth=, each shown once on the integration's page.
export const NOTICES = [
  'connected',
  'reconnected',
  'denied',
  'failed',
  'connection_limit_reached',
];

// A provider can be connected when this workspace may use it and the server would pick an app for it (its own or Gori's):
// `uses` is the server's own choice, so this matches what the start route accepts.
export const canConnect = (entry) =>
  entry.kind === 'oauth' && entry.allowed && entry.uses !== 'none';

// A connection's status badge; an unknown status shows as its code.
// Active is the only healthy state and cannot be switched off, so it shows nothing; anything else needs the member's attention.
export function connectionStatus(ctx, connection) {
  if (connection.status === 'active') return null;
  const key = `connections.status.${connection.status}`;
  const text = ctx.i18n.t(key) === key ? connection.status : ctx.i18n.t(key);
  return badge(text, 'warn');
}

// One connection in a Connected accounts list, OAuth account or saved key alike: the provider's icon, its label, its status,
// `meta` (when and for whom), and the ⋯ menu (where Rename lives).
export function connectionRow(
  ctx,
  { id, mark, label, status, meta, menu, extra },
) {
  return h(
    'li',
    { class: 'ds-list__item connection-row', 'data-connection': id },
    mark,
    h(
      'div',
      { class: 'ds-list__main' },
      h(
        'span',
        { class: 'ds-list__title connection-row__title' },
        h('span', { class: 'connection-row__label' }, label),
        status,
      ),
      h('span', { class: 'ds-list__meta' }, meta),
      extra,
    ),
    h('div', { class: 'ds-list__trail' }, menu),
  );
}

// The box around a provider's connections: "Connected accounts" with + Connect (when `onConnect` is given) in its own header.
export function accountsBox(
  ctx,
  { section, titleId, lead, onConnect, children },
) {
  const { t } = ctx.i18n;
  const add = onConnect
    ? h(
        'button',
        {
          class: 'ds-btn ds-btn--secondary ds-btn--sm',
          type: 'button',
          'data-action': 'connect-inline',
          onClick: (event) => onConnect(event.currentTarget),
        },
        icon('plus'),
        t('connections.connect.go'),
      )
    : null;
  return h(
    'section',
    { 'data-section': section, 'aria-labelledby': titleId },
    // The lead is an (i) beside the title, shown on hover or click.
    h(
      'div',
      { class: 'card-head' },
      h(
        'div',
        { class: 'accounts-title' },
        h('h2', { id: titleId }, t('connections.title')),
        lead
          ? infoTip(ctx, { label: t('common.more_info'), text: lead })
          : null,
      ),
      add,
    ),
    children,
  );
}

// A permission's short name: the last part of a URL scope (gmail.send), or the scope itself (talk_message).
export const scopeName = (scope) => scope.split('/').pop();

// A permission checkbox, labelled by the tools it unlocks (their titles, from /tools) with its short name below; a scope that
// unlocks no listed tool is labelled by its short name alone.
export function permissionChoice(tools, scope, checked) {
  const titles = tools
    .filter((tool) => tool.scope?.includes(scope))
    .map((tool) => tool.title ?? tool.id)
    .join(', ');
  return h(
    'label',
    { class: 'ds-choice' },
    h('input', {
      type: 'checkbox',
      class: 'ds-choice__box',
      name: 'scope',
      value: scope,
      ...(checked ? { checked: true } : {}),
    }),
    h(
      'span',
      { class: 'ds-choice__text' },
      titles
        ? [titles, h('code', { class: 'permission-scope' }, scopeName(scope))]
        : h('code', {}, scopeName(scope)),
    ),
  );
}

// Which permissions a connection gets: `allowed` are offered, `held` start ticked. Continue is refused with nothing ticked (the
// server would refuse it too). `onSave(chosen)` may be async; if it throws, the error shows in the dialog and it stays open.
export function openPermissions(
  ctx,
  { integration, allowed, held, tools = [], onSave },
) {
  const { t } = ctx.i18n;
  const choices = allowed.map((scope) =>
    permissionChoice(tools, scope, held.includes(scope)),
  );
  const error = h('p', { class: 'form-error', role: 'alert' });
  const save = h(
    'button',
    {
      class: 'ds-btn ds-btn--primary ds-btn--md',
      type: 'submit',
      'data-action': 'save-permissions',
    },
    t('connections.permissions.continue'),
  );
  const form = h(
    'form',
    {
      novalidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        const chosen = choices
          .map((choice) => choice.querySelector('input'))
          .filter((box) => box.checked)
          .map((box) => box.value);
        error.replaceChildren();
        if (!chosen.length) {
          error.textContent = t('connections.permissions.none');
          return;
        }
        save.disabled = true;
        try {
          await onSave(chosen);
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          showFormError(ctx, error, failure);
          save.disabled = false;
          return;
        }
        opened.close();
      },
    },
    h(
      'fieldset',
      { class: 'ds-field permission-list' },
      h(
        'legend',
        { class: 'ds-field__label' },
        t('connections.permissions.lead', {
          name: providerName(ctx, integration),
        }),
      ),
      choices,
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
      save,
    ),
  );
  const opened = openDialog(ctx, {
    title: t('connections.permissions.title'),
    body: form,
  });
  return opened;
}

export const connectionsPath = (workspace) =>
  `workspaces/${encodeURIComponent(workspace.id)}/connections`;

// Starts the OAuth flow and sends the whole browser to the provider's consent screen. Reconnecting is the same flow for the
// connection's provider: the server keeps the existing connection (and its label) when the same account comes back.
export async function startConnection(ctx, workspace, body) {
  const { authorize_url: url } = await ctx.api.post(
    `${connectionsPath(workspace)}/start`,
    body,
  );
  // Only ever follow an https address: this value is sent to window.location.
  if (typeof url !== 'string' || !/^https:\/\//.test(url))
    throw Object.assign(new Error('bad_response'), { code: 'bad_response' });
  ctx.redirect(url);
}

// `path` is the connection's address: an OAuth connection by default, or a saved key's (credentials/<id>).
export function openRename(
  ctx,
  workspace,
  connection,
  settle,
  path = `${connectionsPath(workspace)}/${encodeURIComponent(connection.id)}`,
) {
  const { t } = ctx.i18n;
  const input = h('input', {
    class: 'ds-control',
    id: 'connection-label',
    name: 'label',
    'aria-label': t('connections.rename.label'),
    maxlength: '100',
    autocomplete: 'off',
    value: connection.label ?? '',
  });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const save = h(
    'button',
    { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
    t('common.save'),
  );
  const form = h(
    'form',
    {
      novalidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        const label = input.value.trim();
        if (!label) return;
        save.disabled = true;
        error.replaceChildren();
        try {
          await ctx.api.patch(path, { label });
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          showFormError(ctx, error, failure);
          save.disabled = false;
          return;
        }
        opened.close();
        await settle();
      },
    },
    h('div', { class: 'ds-field' }, input),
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
      save,
    ),
  );
  const opened = openDialog(ctx, {
    title: t('connections.rename.title'),
    body: form,
  });
}

// A custom MCP server does not say whose account signs in, so its connections need a name before the flow starts.
export function openConnectNamed(ctx, onName) {
  const { t } = ctx.i18n;
  const input = h('input', {
    class: 'ds-control',
    id: 'connection-new-label',
    name: 'label',
    maxlength: '100',
    autocomplete: 'off',
    required: true,
  });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const form = h(
    'form',
    {
      novalidate: true,
      onSubmit: (event) => {
        event.preventDefault();
        const label = input.value.trim();
        if (!label) {
          error.replaceChildren(t('connections.connect.label.missing'));
          return;
        }
        opened.close();
        return onName(label);
      },
    },
    h(
      'div',
      { class: 'ds-field' },
      h(
        'label',
        { class: 'ds-field__label', for: input.id },
        t('connections.connect.label.required'),
      ),
      input,
      h(
        'p',
        { class: 'ds-field__hint' },
        t('connections.connect.label.custom_hint'),
      ),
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
      h(
        'button',
        { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
        t('connections.connect.go'),
      ),
    ),
  );
  const opened = openDialog(ctx, {
    title: t('connections.connect.title'),
    body: form,
  });
}

export function openDisconnect(ctx, workspace, connection, settle) {
  const { t } = ctx.i18n;
  const dialogError = h('p', { class: 'form-error', role: 'alert' });
  const confirm = h(
    'button',
    {
      class: 'ds-btn ds-btn--danger-outline ds-btn--md',
      type: 'button',
      'data-action': 'confirm-disconnect',
      onClick: async () => {
        confirm.disabled = true;
        try {
          await ctx.api.delete(
            `${connectionsPath(workspace)}/${encodeURIComponent(connection.id)}`,
          );
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          confirm.disabled = false;
          showFormError(ctx, dialogError, failure);
          return;
        }
        opened.close();
        await settle();
      },
    },
    t('connections.disconnect.confirm'),
  );
  const opened = openDialog(ctx, {
    title: t('connections.disconnect.title', {
      label: connection.label ?? connection.id,
    }),
    body: [h('p', {}, t('connections.disconnect.body')), dialogError],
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
