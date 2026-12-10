import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { openConfirm, openDialog } from './dialog.js';
import { badge, errorParts, table } from './common.js';

export const authBadge = (ctx, server) => {
  const key = `mcp_servers.auth.${server.auth}`;
  return badge(ctx.i18n.t(key) === key ? server.auth : ctx.i18n.t(key));
};

let counter = 0;
const serversPath = (workspace) =>
  `workspaces/${encodeURIComponent(workspace.id)}/mcp-servers`;

// The add or edit form in a modal: `server` is the stored one when editing, else undefined.
export function openServerForm(ctx, workspace, server) {
  const { t } = ctx.i18n;
  const base = serversPath(workspace);
  const id = `mcp-${(counter += 1)}`;
  const field = (name, label, control, hint) =>
    h(
      'div',
      { class: 'ds-field', 'data-field': name },
      h('label', { class: 'ds-field__label', for: control.id }, label),
      control,
      hint ? h('p', { class: 'ds-field__hint' }, hint) : null,
    );
  const input = (name, attributes) =>
    h('input', {
      class: 'ds-control',
      id: `${id}-${name}`,
      name,
      autocomplete: 'off',
      spellcheck: 'false',
      ...attributes,
    });
  const name = input('name', {
    maxlength: '100',
    placeholder: 'Acme MCP',
    value: server?.name ?? '',
    required: true,
  });
  const url = input('url', {
    type: 'url',
    maxlength: '2000',
    placeholder: 'https://mcp.example.com/mcp',
    value: server?.url ?? '',
    required: true,
  });
  const auth = h(
    'select',
    { class: 'ds-control', id: `${id}-auth`, name: 'auth' },
    ['none', 'api_key', 'dcr_oauth'].map((value) =>
      h(
        'option',
        {
          value,
          ...((server?.auth ?? 'none') === value ? { selected: true } : {}),
        },
        t(`mcp_servers.auth.${value}`),
      ),
    ),
  );
  const apiKey = input('api_key', { type: 'password', maxlength: '4000' });
  const headerName = input('header_name', {
    maxlength: '100',
    value: server?.header_name ?? 'Authorization',
  });
  const headerPrefix = input('header_prefix', {
    maxlength: '50',
    value: server?.header_prefix ?? 'Bearer',
  });
  const keyFields = h(
    'div',
    { 'data-auth': 'api_key' },
    field(
      'api_key',
      t('mcp_servers.api_key'),
      apiKey,
      server?.has_key ? t('mcp_servers.api_key.keep') : null,
    ),
    h(
      'details',
      { class: 'mcp-advanced' },
      h('summary', {}, t('mcp_servers.advanced')),
      field('header_name', t('mcp_servers.header_name'), headerName),
      field(
        'header_prefix',
        t('mcp_servers.header_prefix'),
        headerPrefix,
        t('mcp_servers.header_prefix.hint'),
      ),
    ),
  );
  const oauthHint = h(
    'p',
    { class: 'ds-field__hint', 'data-auth': 'dcr_oauth' },
    t('mcp_servers.dcr.hint'),
  );
  const paint = () => {
    keyFields.hidden = auth.value !== 'api_key';
    oauthHint.hidden = auth.value !== 'dcr_oauth';
  };
  auth.addEventListener('change', paint);
  paint();

  const error = h('p', { class: 'form-error', role: 'alert' });
  const controls = {
    name,
    url,
    auth,
    api_key: apiKey,
    header_name: headerName,
    header_prefix: headerPrefix,
  };
  // invalid_input names its field first ("url must name a public host…"): that field is marked, explained under it in the
  // page language, and focused. Anything else is one plain sentence; the error code is not shown.
  const clearInvalid = () => {
    for (const control of Object.values(controls))
      control.removeAttribute('aria-invalid');
    form
      .querySelectorAll('[data-field-error]')
      .forEach((node) => node.remove());
  };
  const showError = (failure) => {
    const field =
      failure?.code === 'invalid_input'
        ? /^(name|url|auth|api_key|header_name|header_prefix)\b/.exec(
            failure.message ?? '',
          )?.[1]
        : null;
    if (!field) {
      error.textContent = errorParts(ctx, failure).message;
      return;
    }
    error.replaceChildren();
    const control = controls[field];
    const note = h(
      'p',
      {
        class: 'ds-field__error',
        id: `${control.id}-error`,
        'data-field-error': field,
      },
      t(`mcp_servers.error.${field}`),
    );
    control.setAttribute('aria-invalid', 'true');
    control.setAttribute('aria-describedby', note.id);
    control.closest('.ds-field').append(note);
    control.closest('details')?.setAttribute('open', '');
    control.focus();
  };
  const save = h(
    'button',
    {
      class: 'ds-btn ds-btn--primary ds-btn--md',
      type: 'submit',
      'data-action': 'save-mcp',
    },
    t(server ? 'common.save' : 'mcp_servers.add.go'),
  );
  const form = h(
    'form',
    {
      novalidate: true,
      onSubmit: async (event) => {
        event.preventDefault();
        clearInvalid();
        const key = apiKey.value;
        apiKey.value = '';
        const body = {
          name: name.value.trim(),
          url: url.value.trim(),
          auth: auth.value,
        };
        if (body.auth === 'api_key') {
          Object.assign(body, {
            header_name: headerName.value.trim(),
            header_prefix: headerPrefix.value.trim(),
          });
          if (key.trim()) body.api_key = key.trim();
          else if (!server?.has_key) {
            error.replaceChildren(t('mcp_servers.api_key.required'));
            return;
          }
        }
        if (!body.name || !body.url) return;
        save.disabled = true;
        error.replaceChildren(t('mcp_servers.connecting'));
        try {
          if (server)
            await ctx.api.patch(
              `${base}/${encodeURIComponent(server.id)}`,
              body,
            );
          else await ctx.api.post(base, body);
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          showError(failure);
          save.disabled = false;
          return;
        }
        opened.close();
        await ctx.rerender();
      },
    },
    h('p', {}, t('mcp_servers.add.lead')),
    field('name', t('mcp_servers.name'), name),
    field('url', t('mcp_servers.url'), url),
    field('auth', t('mcp_servers.auth'), auth),
    oauthHint,
    keyFields,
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
    title: t(server ? 'mcp_servers.edit.title' : 'mcp_servers.add.title'),
    body: form,
  });
}

// Removing from the server's own page goes back to the Custom MCP page, as the page is gone.
export function openServerRemove(ctx, workspace, server) {
  const { t } = ctx.i18n;
  openConfirm(ctx, {
    title: t('mcp_servers.remove.title', { name: server.name }),
    body: t('mcp_servers.remove.body'),
    confirmLabel: t('common.remove'),
    danger: true,
    onConfirm: async () => {
      await ctx.api.delete(
        `${serversPath(workspace)}/${encodeURIComponent(server.id)}`,
      );
      ctx.navigate(
        buildHash('workspace-integration', {
          id: workspace.id,
          provider: 'mcp',
        }),
      );
    },
  });
}

// A workspace's own remote MCP servers (#51). Saving connects to the server and lists its tools, so a wrong URL or key is
// refused at once. The API key is write-only: it is cleared once submitted and never rendered back.
export async function renderMcpServers(ctx, workspace) {
  const { t } = ctx.i18n;
  const servers = await ctx.api.get(serversPath(workspace), {
    signal: ctx.signal,
  });

  // The list stays one line per server: its tools, accounts, Edit and Remove are on its own page, opened from the icon on the left.
  const { element, tbody } = table(ctx, {
    caption: t('mcp_servers.title'),
    headers: [
      { text: t('mcp_servers.col.details'), hidden: true },
      ...['name', 'url', 'auth'].map((column) =>
        t(`mcp_servers.col.${column}`),
      ),
    ],
  });
  for (const server of servers) {
    const href = buildHash('workspace-integration', {
      id: workspace.id,
      provider: `mcp:${server.id}`,
    });
    const details = t('mcp_servers.details', { name: server.name });
    tbody.append(
      h(
        'tr',
        { 'data-mcp-server': server.id },
        h(
          'td',
          { class: 'mcp-servers__open' },
          h(
            'a',
            {
              class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
              href,
              'data-action': 'open-mcp',
              'aria-label': details,
              title: details,
            },
            icon('eye'),
          ),
        ),
        h('td', {}, h('a', { href }, h('strong', {}, server.name))),
        h('td', {}, h('code', {}, server.url)),
        h('td', {}, authBadge(ctx, server)),
      ),
    );
  }

  // Add sits at the top right, beside the title.
  return h(
    'section',
    { 'data-section': 'mcp-servers', 'aria-labelledby': 'mcp-servers-title' },
    h(
      'div',
      { class: 'card-head' },
      h('h2', { id: 'mcp-servers-title' }, t('mcp_servers.title')),
      h(
        'button',
        {
          class: 'ds-btn ds-btn--primary ds-btn--md',
          type: 'button',
          'data-action': 'add-mcp',
          onClick: () => openServerForm(ctx, workspace),
        },
        t('mcp_servers.add'),
      ),
    ),
    h('p', {}, t('mcp_servers.lead')),
    servers.length ? element : h('p', {}, t('mcp_servers.empty')),
  );
}
