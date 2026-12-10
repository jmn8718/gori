import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { rowMenu } from './menu.js';
import {
  renderKeyConnections,
  renderOAuthApps,
} from './workspace-credentials.js';
import {
  NOTICES,
  accountsBox,
  canConnect,
  connectionRow,
  connectionStatus,
  connectionsPath,
  openConnectNamed,
  openDisconnect,
  openPermissions,
  openRename,
  startConnection,
} from './workspace-connections.js';
import { agentCard } from './agent-card.js';
import {
  openServerForm,
  openServerRemove,
  renderMcpServers,
} from './workspace-mcp-servers.js';
import {
  badge,
  integrationOf,
  localized,
  oauthProviderOf,
  providerIcon,
  providerName,
  showFormError,
  table,
  time,
} from './common.js';

// One integration in one workspace (#/workspaces/<id>/integrations/<provider>), in both modes: which key it uses, the workspace's
// own key or OAuth app, its connected accounts, and its tools. Who may use it (its access, from the startup config) shows on the operator's
// platform-wide page, which only the admin gets a link to. Labels, accounts and tool text are only ever set as text.
export async function renderWorkspaceIntegration(ctx, route) {
  const { t } = ctx.i18n;
  const { id, provider } = route.params;
  const workspace = await ctx.api.get(`workspaces/${encodeURIComponent(id)}`, {
    signal: ctx.signal,
  });
  if (provider.startsWith('mcp:'))
    return renderCustomServer(ctx, workspace, provider, route);
  // A member's workspace lists only the integrations it may use; anything else is not a page.
  const entry = (workspace.integrations ?? []).find(
    (item) => item.id === provider,
  );
  if (!entry) return h('p', {}, t('notfound.lead'));
  const name = providerName(ctx, provider);
  ctx.setTitle(name);
  // Custom MCP: its servers, each with its own page. Off for this workspace, the operator sees why instead.
  if (entry.kind === 'custom_mcp') {
    return h(
      'div',
      { class: 'card-stack', 'data-page': 'workspace-integration' },
      entry.allowed
        ? await renderMcpServers(ctx, workspace)
        : h('p', {}, t('error.integration_not_enabled')),
    );
  }
  const oauth = entry.kind === 'oauth';
  // An integration that borrows an OAuth provider uses the workspace's accounts and app of that provider.
  const via = entry.oauth_provider ?? provider;
  // The OAuth apps' scopes (the Gori app's and the workspace's own) limit the permissions a connection may ask for. Optional:
  // without them Connect skips the permission picker and the server asks for its default.
  const appsOf = (path) =>
    oauth ? ctx.api.get(path, { signal: ctx.signal }).catch(() => []) : [];
  const [catalog, connections, { policies }, platformApps, ownApps] =
    await Promise.all([
      ctx.api.get('tools', { signal: ctx.signal }),
      oauth
        ? ctx.api.get(connectionsPath(workspace), { signal: ctx.signal })
        : [],
      // Policies are optional: without them the page shows no switches.
      ctx.api
        .get(`workspaces/${encodeURIComponent(workspace.id)}/tool-policies`, {
          signal: ctx.signal,
        })
        .catch(() => ({ policies: [] })),
      appsOf('oauth/providers'),
      appsOf(`workspaces/${encodeURIComponent(workspace.id)}/oauth-apps`),
    ]);
  // The integration's permissions an app ('platform' or 'own') allows. A removed app lists none; a disabled Gori app counts as none.
  const appScopes = (app) =>
    (app === 'own' ? ownApps : platformApps).find(
      (item) => item.id === via && item.enabled !== false,
    )?.scopes ?? [];
  const allowedBy = (app) =>
    (integrationOf(ctx, provider)?.scopes ?? []).filter((scope) =>
      appScopes(app).includes(scope),
    );

  // The operator's allowed badge and access link; members only ever see integrations their workspace may use.
  const allowedLine =
    ctx.mode === 'member'
      ? null
      : h(
          'section',
          { 'data-section': 'allowed' },
          h(
            'p',
            {},
            badge(
              t(
                entry.allowed
                  ? 'integrations.allowed'
                  : 'integrations.not_allowed',
              ),
              entry.allowed ? 'ok' : null,
            ),
            ' ',
            h(
              'a',
              {
                href: buildHash('integration', { id: provider }),
                'data-action': 'access',
              },
              t('integrations.access'),
            ),
          ),
        );

  // Two rows, each with its own +: the header uses the platform's side (the Gori app, or the operator's platform key) and appears
  // only when the operator has set it; the row below is the workspace's own app or keys, always offered.
  const keyPath = `workspaces/${encodeURIComponent(workspace.id)}/integrations/${encodeURIComponent(provider)}`;
  // Adding the first own key while pinned to the platform key goes back to automatic, so the key just added is used.
  const onChange = async ({ added }) => {
    if (added && entry.key_source === 'platform')
      await ctx.api.put(keyPath, { key_source: null });
    await ctx.rerender();
  };
  const accounts = oauth
    ? connectionsSection(
        ctx,
        workspace,
        entry,
        connections,
        route.query.oauth,
        { allowedBy, tools: catalog },
      )
    : await renderKeyConnections(ctx, workspace, provider, { onChange });
  const headError = h('p', { class: 'form-error', role: 'alert' });
  const usePlatform = async (button) => {
    button.disabled = true;
    headError.replaceChildren();
    try {
      await ctx.api.put(keyPath, { key_source: 'platform' });
    } catch (failure) {
      if (failure?.code === 'unauthorized') return;
      showFormError(ctx, headError, failure);
      button.disabled = false;
      return;
    }
    await ctx.rerender();
  };
  const header = oauth
    ? integrationHeader(
        ctx,
        provider,
        entry.platform_available && canConnect(entry)
          ? (button) => accounts.connect('platform', button)
          : null,
      )
    : integrationHeader(
        ctx,
        provider,
        entry.allowed && entry.platform_available && entry.uses !== 'platform'
          ? usePlatform
          : null,
        {
          label: t('integrations.use_platform'),
          inUse: entry.uses === 'platform',
        },
      );
  const ownRow = oauth
    ? h(
        'section',
        { 'data-section': 'workspace-key' },
        await renderOAuthApps(ctx, workspace, {
          provider: via,
          connect: canConnect(entry)
            ? (button) => accounts.connect('own', button)
            : null,
        }),
      )
    : ownKeyRow(ctx, provider, {
        add: entry.allowed ? () => accounts.connect() : null,
      });

  return h(
    'div',
    { class: 'card-stack', 'data-page': 'workspace-integration' },
    h('div', { class: 'integration-heads' }, header, ownRow, headError),
    allowedLine,
    accounts.element,
    agentCard(ctx, workspace),
    toolsSection(
      ctx,
      catalog.filter((tool) => tool.provider === provider),
      {
        policies: new Map(policies.map((policy) => [policy.tool_id, policy])),
        workspace,
      },
    ),
  );
}

// The provider's initial, name and what it does, with Connect account at the top right (#53). A long description is cut
// to its first lines with Read more.
// `label` names the + (Connect account by default); `inUse` marks the platform key as the one this workspace uses.
function integrationHeader(
  ctx,
  provider,
  connect,
  { label, inUse = false } = {},
) {
  const { t } = ctx.i18n;
  const name = providerName(ctx, provider);
  const description =
    localized(ctx, integrationOf(ctx, provider)?.description) ?? '';
  const lead = h(
    'p',
    { class: 'integration-head__lead', id: 'integration-head-lead' },
    description,
  );
  const long = description.length > 160;
  if (long) lead.classList.add('is-clamped');
  const more = long
    ? h(
        'button',
        {
          class: 'ds-btn ds-btn--link ds-btn--sm',
          type: 'button',
          'data-action': 'read-more',
          'aria-controls': lead.id,
          'aria-expanded': 'false',
          onClick: () => {
            const open = lead.classList.toggle('is-clamped') === false;
            more.setAttribute('aria-expanded', String(open));
            more.textContent = t(
              open ? 'integration.read_less' : 'integration.read_more',
            );
          },
        },
        t('integration.read_more'),
      )
    : null;
  const buttonLabel = label ?? t('connections.connect.account');
  const button = connect
    ? h(
        'button',
        {
          class: 'ds-btn ds-btn--primary ds-btn--icon-only ds-btn--md',
          type: 'button',
          'data-action': 'connect',
          'aria-label': buttonLabel,
          title: buttonLabel,
          onClick: () => connect(button),
        },
        icon('plus'),
      )
    : null;
  return h(
    'header',
    { class: 'ds-card integration-head', 'data-section': 'header' },
    providerIcon(ctx, provider, { size: 'lg' }),
    h(
      'div',
      { class: 'integration-head__text' },
      h(
        'p',
        { class: 'integration-head__name' },
        name,
        inUse ? [' ', badge(t('integrations.in_use'), 'ok')] : null,
      ),
      description ? lead : null,
      more,
    ),
    button ? h('div', { class: 'integration-head__end' }, button) : null,
  );
}

// The workspace's own keys for a key integration, as a row like the header: + opens the form that saves one (labelled, so
// agents can pick it with `connection`). Always offered, with no status chip.
function ownKeyRow(ctx, provider, { add }) {
  const { t } = ctx.i18n;
  const name = providerName(ctx, provider);
  const label = t('credentials.own.add');
  return h(
    'section',
    {
      class: 'ds-card integration-head',
      'data-section': 'own-keys',
      'aria-label': t('credentials.own.title', { provider: name }),
    },
    h(
      'div',
      { class: 'integration-head__text' },
      h(
        'p',
        { class: 'integration-head__name' },
        t('credentials.own.title', { provider: name }),
      ),
      h('p', { class: 'integration-head__lead' }, t('credentials.own.lead')),
    ),
    add
      ? h(
          'div',
          { class: 'integration-head__end' },
          h(
            'button',
            {
              class: 'ds-btn ds-btn--primary ds-btn--icon-only ds-btn--md',
              type: 'button',
              'data-action': 'add-own-key',
              'aria-label': label,
              title: label,
              onClick: add,
            },
            icon('plus'),
          ),
        )
      : null,
  );
}

// One custom MCP server (provider `mcp:<server id>`): its tools, and for a DCR OAuth server its connected accounts.
// Only where the mcp integration is enabled (a member's workspace lists only enabled integrations).
async function renderCustomServer(ctx, workspace, provider, route) {
  const { t } = ctx.i18n;
  if (
    !(workspace.integrations ?? []).some(
      (item) => item.id === 'mcp' && item.allowed,
    )
  )
    return h('p', {}, t('notfound.lead'));
  const [servers, connections] = await Promise.all([
    ctx.api.get(`workspaces/${encodeURIComponent(workspace.id)}/mcp-servers`, {
      signal: ctx.signal,
    }),
    ctx.api.get(connectionsPath(workspace), { signal: ctx.signal }),
  ]);
  const server = servers.find((item) => `mcp:${item.id}` === provider);
  if (!server) return h('p', {}, t('notfound.lead'));
  ctx.setTitle(server.name);
  const entry = {
    id: provider,
    name: server.name,
    kind: 'oauth',
    allowed: true,
    uses: 'mcp',
    custom: true,
  };
  const iconButton = (action, name, label, onClick, tone = 'ghost') =>
    h(
      'button',
      {
        class: `ds-btn ds-btn--${tone} ds-btn--icon-only ds-btn--md`,
        type: 'button',
        'data-action': action,
        'aria-label': label,
        title: label,
        onClick,
      },
      icon(name),
    );
  const header = h(
    'header',
    { class: 'ds-card integration-head', 'data-section': 'header' },
    providerIcon(ctx, provider, { name: server.name, size: 'lg' }),
    h(
      'div',
      { class: 'integration-head__text' },
      h('h2', { class: 'integration-head__name' }, server.name),
      h('p', { class: 'integration-head__lead' }, h('code', {}, server.url)),
    ),
    h(
      'div',
      { class: 'integration-head__end' },
      iconButton('edit-mcp', 'pencil', t('mcp_servers.edit'), () =>
        openServerForm(ctx, workspace, server),
      ),
      iconButton(
        'remove-mcp',
        'trash',
        t('common.remove'),
        () => openServerRemove(ctx, workspace, server),
        'danger-outline',
      ),
    ),
  );
  return h(
    'div',
    { class: 'card-stack', 'data-page': 'workspace-integration' },
    header,
    server.auth === 'dcr_oauth'
      ? connectionsSection(
          ctx,
          workspace,
          entry,
          connections,
          route.query.oauth,
        ).element
      : null,
    server.auth === 'dcr_oauth' ? agentCard(ctx, workspace) : null,
    // A DCR server lists its tools once an account connects.
    toolsSection(
      ctx,
      server.tools.map((tool) => ({ ...tool, summary: tool.description })),
      {
        none:
          server.auth === 'dcr_oauth'
            ? 'mcp_servers.tools.after_connect'
            : undefined,
      },
    ),
  );
}

// A switch that saves on change with PUT `path`; `body(checked)` is the request body. A failed save puts the switch back and says why.
function saveSwitch(ctx, { label, help, checked, path, body, name }) {
  const error = h('p', { class: 'form-error', role: 'alert' });
  const input = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'ds-switch',
    name,
    ...(checked ? { checked: true } : {}),
    onChange: async () => {
      error.replaceChildren();
      input.disabled = true;
      try {
        await ctx.api.put(path, body(input.checked));
      } catch (failure) {
        input.checked = !input.checked;
        if (failure?.code !== 'unauthorized')
          showFormError(ctx, error, failure);
      }
      input.disabled = false;
    },
  });
  const helpId = help ? `${name}-help` : null;
  if (helpId) input.setAttribute('aria-describedby', helpId);
  return h(
    'div',
    { class: 'approval-switch' },
    h(
      'label',
      { class: 'ds-choice' },
      input,
      h('span', { class: 'ds-choice__text' }, label),
    ),
    help ? h('p', { class: 'ds-list__meta', id: helpId }, help) : null,
    error,
  );
}

// Returns the Connected accounts box and `connect(app, button)`, which begins the OAuth flow with the Gori app ('platform') or the
// workspace's own ('own'), first asking which permissions when the app allows more than one. Connections belong to the workspace:
// those an app made for its own users through the API (Gori-User-Id) are grouped apart, under End users.
// `allowedBy(app)` lists the integration's permissions an app allows; `tools` names what each permission unlocks.
function connectionsSection(
  ctx,
  workspace,
  entry,
  all,
  result,
  { allowedBy = () => [], tools = [] } = {},
) {
  const { t } = ctx.i18n;
  // Each connection serves one integration (Gmail and YouTube on one Google account are two); a custom server's are told apart by provider.
  const connections = all.filter((connection) =>
    entry.custom
      ? connection.provider === entry.id
      : connection.integration === entry.id,
  );
  // The app a connection was made with, as start's oauth_app names it; null (before workspace apps) is the Gori app.
  const appOf = (connection) =>
    connection.oauth_app === 'workspace' ? 'own' : 'platform';
  const own = (scopes) =>
    scopes.filter((scope) =>
      (integrationOf(ctx, entry.id)?.scopes ?? []).includes(scope),
    );
  const error = h('p', { class: 'form-error', role: 'alert' });
  // The OAuth callback's result (?oauth=) is shown once: later actions re-render without it.
  const settle = () => {
    ctx.setHash(
      buildHash('workspace-integration', {
        id: workspace.id,
        provider: entry.id,
      }),
    );
    return ctx.rerender();
  };
  const notice = NOTICES.includes(result)
    ? h(
        'p',
        { 'data-notice': 'oauth', role: 'status' },
        t(`connections.notice.${result}`),
      )
    : null;
  const start = async (body, button) => {
    if (button) button.disabled = true;
    error.replaceChildren();
    try {
      await startConnection(ctx, workspace, body);
    } catch (failure) {
      if (failure?.code === 'unauthorized') return;
      showFormError(ctx, error, failure);
      if (button) button.disabled = false;
    }
  };
  // A custom server does not say whose account signs in, so it asks for a name first. No choice of one permission: it is asked for as is.
  const openInline =
    canConnect(entry) && entry.custom
      ? () =>
          openConnectNamed(ctx, (label) => start({ provider: entry.id, label }))
      : null;
  const connect = (app, button) => {
    const allowed = allowedBy(app);
    if (allowed.length < 2)
      return start({ provider: entry.id, oauth_app: app }, button);
    openPermissions(ctx, {
      integration: entry.id,
      allowed,
      held: allowed,
      tools,
      onSave: (scopes) =>
        startConnection(ctx, workspace, {
          provider: entry.id,
          scopes,
          oauth_app: app,
        }),
    });
  };
  // Narrowing is a PATCH; ticking a permission the connection lacks signs in again with the ticked list.
  const editPermissions = (connection) => {
    const held = own(connection.scopes ?? []);
    const allowed = [...new Set([...allowedBy(appOf(connection)), ...held])];
    openPermissions(ctx, {
      integration: entry.id,
      allowed,
      held,
      tools,
      onSave: async (scopes) => {
        if (scopes.every((scope) => held.includes(scope))) {
          await ctx.api.patch(
            `${connectionsPath(workspace)}/${encodeURIComponent(connection.id)}`,
            { scopes },
          );
          await settle();
        } else
          await startConnection(ctx, workspace, {
            provider: entry.id,
            connection_id: connection.id,
            scopes,
            oauth_app: appOf(connection),
          });
      },
    });
  };
  const mark = providerIcon(ctx, entry.id, {
    name: entry.name ?? providerName(ctx, entry.id),
    size: 'sm',
  });

  // A list, not a table: the table's scroller would clip the open menu.
  const rowOf = (connection) => {
    const label = connection.label ?? connection.account_ref ?? connection.id;
    // Agents can name active and needs-reauth connections, so only those offer Rename.
    const named =
      connection.status === 'active' || connection.status === 'needs_reauth';
    return connectionRow(ctx, {
      id: connection.id,
      mark: mark.cloneNode(true),
      label,
      status: connectionStatus(ctx, connection),
      meta: [
        connection.user_id ? [h('code', {}, connection.user_id), ' · '] : null,
        `${t('integration.col.connected')} `,
        time(ctx, connection.created_at),
      ],
      // Built-in providers only: a custom server's connection has no approval sign-in. On means 'quick'.
      // A provider that cannot force a fresh sign-in (no reauth in the catalog) asks to pick the account, so the setting does not apply to it.
      extra: entry.custom
        ? null
        : oauthProviderOf(ctx, connection.provider)?.reauth === false
          ? h(
              'p',
              { class: 'ds-list__meta' },
              t('approvals.signin.no_reauth', {
                name: providerName(ctx, connection.provider),
              }),
            )
          : saveSwitch(ctx, {
              name: `approval-signin-${connection.id}`,
              label: t('approvals.signin.label'),
              help: t('approvals.signin.help', {
                name: providerName(ctx, connection.provider),
              }),
              checked: connection.approval_signin === 'quick',
              path: `${connectionsPath(workspace)}/${encodeURIComponent(connection.id)}/approval-signin`,
              body: (on) => ({ approval_signin: on ? 'quick' : 'restricted' }),
            }),
      menu: rowMenu(ctx, {
        name: 'connection',
        label: t('integration.connection.actions', { label }),
        items: [
          named
            ? [
                'rename',
                t('connections.rename'),
                () => openRename(ctx, workspace, connection, settle),
              ]
            : null,
          // Workspace accounts only: start names a connection only for those. Pending rows cannot be changed yet.
          named &&
          connection.user_id === '' &&
          !entry.custom &&
          allowedBy(appOf(connection)).length > 1
            ? [
                'permissions',
                t('connections.permissions.edit'),
                () => editPermissions(connection),
              ]
            : null,
          // A reconnect keeps the permissions it holds that its own app still allows, asking that app (the key source may point
          // elsewhere now). With none (its app removed or disabled, or nothing to keep), the key source picks the app and the default.
          entry.custom
            ? null
            : [
                'reconnect',
                t('integration.reconnect'),
                () => {
                  const keep = own(connection.scopes ?? []).filter((scope) =>
                    allowedBy(appOf(connection)).includes(scope),
                  );
                  return start({
                    provider: entry.id,
                    ...(connection.user_id === ''
                      ? { connection_id: connection.id }
                      : {}),
                    ...(keep.length
                      ? { scopes: keep, oauth_app: appOf(connection) }
                      : {}),
                  });
                },
              ],
          [
            'disconnect',
            t('connections.disconnect'),
            () => openDisconnect(ctx, workspace, connection, settle),
            { danger: true },
          ],
        ].filter(Boolean),
      }),
    });
  };
  const listOf = (rows) =>
    h(
      'ul',
      { class: 'ds-list', 'aria-label': t('connections.title') },
      rows.map(rowOf),
    );
  const workspaceRows = connections.filter((connection) => !connection.user_id);
  const endUsers = connections.filter((connection) => connection.user_id);
  const element = accountsBox(ctx, {
    section: 'connections',
    titleId: 'integration-connections-title',
    lead: t('connections.lead'),
    // A built-in integration connects from its header (Gori app) and own-app row; a custom server page has neither.
    onConnect: openInline,
    children: [
      notice,
      error,
      connections.length
        ? [
            h('h3', {}, t('connections.group.workspace')),
            workspaceRows.length
              ? listOf(workspaceRows)
              : h('p', {}, t('connections.empty')),
            endUsers.length
              ? [
                  h('h3', {}, t('connections.group.end_users')),
                  listOf(endUsers),
                ]
              : null,
          ]
        : h('p', {}, t('connections.empty')),
    ],
  });
  return { element, connect };
}

// The provider's tools with a search over name and description; each row opens to its description and input fields.
function toolsSection(
  ctx,
  tools,
  { none = 'integration.tools.none', policies = new Map(), workspace } = {},
) {
  const { t } = ctx.i18n;
  const describe = (tool) =>
    (ctx.i18n.lang === 'ko' ? tool.description : tool.summary) ?? '';
  const rows = tools.map((tool) => {
    const schema = tool.inputSchema ?? {};
    const required = new Set(schema.required ?? []);
    const { element, tbody } = table(ctx, {
      caption: t('integration.tools.inputs', { tool: tool.id }),
      headers: ['name', 'type', 'required'].map((column) =>
        t(`integration.tools.col.${column}`),
      ),
    });
    tbody.append(
      ...Object.entries(schema.properties ?? {}).map(([field, spec]) =>
        h(
          'tr',
          {},
          h('td', {}, h('code', {}, field)),
          h('td', {}, String(spec?.type ?? '')),
          h(
            'td',
            {},
            t(
              required.has(field)
                ? 'integration.tools.required'
                : 'integration.tools.optional',
            ),
          ),
        ),
      ),
    );
    return h(
      'details',
      { class: 'ds-disclosure', 'data-tool': tool.id },
      h(
        'summary',
        {},
        h('span', {}, tool.title ?? tool.id),
        ' ',
        h('code', {}, tool.id),
      ),
      h(
        'div',
        { class: 'ds-disclosure__body' },
        h('p', {}, describe(tool)),
        // Only write tools have a policy; the server lists them.
        policies.has(tool.id)
          ? saveSwitch(ctx, {
              name: `approval-${tool.id}`,
              label: t(
                policies.get(tool.id).approver === 'members'
                  ? 'approvals.policy.members'
                  : 'approvals.policy.label',
              ),
              checked: policies.get(tool.id).approval === 'required',
              path: `workspaces/${encodeURIComponent(workspace.id)}/tool-policies/${encodeURIComponent(tool.id)}`,
              body: (on) => ({ approval: on ? 'required' : 'none' }),
            })
          : null,
        tbody.children.length
          ? element
          : h('p', {}, t('integration.tools.no_inputs')),
      ),
    );
  });
  const empty = h('p', { 'data-empty': '', hidden: rows.length > 0 }, t(none));
  const search = h('input', {
    class: 'ds-control',
    type: 'search',
    name: 'tool-search',
    'aria-label': t('integration.tools.search'),
    placeholder: t('integration.tools.search'),
    onInput: (event) => {
      const query = event.currentTarget.value.trim().toLowerCase();
      rows.forEach((row, index) => {
        const tool = tools[index];
        row.hidden = ![
          tool.id,
          tool.title,
          tool.summary,
          tool.description,
        ].some((text) => (text ?? '').toLowerCase().includes(query));
      });
      empty.hidden = rows.some((row) => !row.hidden);
    },
  });
  const searchIcon = icon('search');
  searchIcon.classList.add('ds-search__icon');
  return h(
    'section',
    { 'data-section': 'tools', 'aria-labelledby': 'integration-tools-title' },
    h('h2', { id: 'integration-tools-title' }, t('integration.tools.title')),
    h('div', { class: 'ds-search tools-search' }, searchIcon, search),
    h('div', { class: 'tool-list' }, rows),
    empty,
  );
}
