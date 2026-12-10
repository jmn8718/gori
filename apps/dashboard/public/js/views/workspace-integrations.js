import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { isAbortOrAuth, providerTile } from './common.js';
import { emptyState } from './states.js';
import { connectionsPath } from './workspace-connections.js';

// The workspace's integrations as boxes: a connected one (an account, key or server saved, or the Gori key in use) carries a Connected chip,
// and opens the integration's page, which holds its credentials, connections and tools. Members only get the
// integrations their workspace may use; the operator also sees the ones that are off.
export async function renderWorkspaceIntegrations(
  ctx,
  workspace,
  route = { name: 'workspace', params: { id: workspace.id }, query: {} },
) {
  const { t } = ctx.i18n;
  const entries = workspace.integrations ?? [];
  if (!entries.length)
    return emptyState(ctx, { message: t('integrations.workspace.empty') });
  // Counts are hints: a list that cannot be read leaves its count out, and the boxes still render.
  const hint = async (wanted, path, fallback) => {
    if (!wanted) return fallback;
    try {
      return await ctx.api.get(path, { signal: ctx.signal });
    } catch (failure) {
      if (isAbortOrAuth(failure)) throw failure;
      return null;
    }
  };
  const id = encodeURIComponent(workspace.id);
  const [connections, servers, catalog, keys] = await Promise.all([
    hint(
      entries.some(
        (entry) =>
          entry.kind === 'oauth' ||
          (entry.kind === 'custom_mcp' && entry.allowed),
      ),
      connectionsPath(workspace),
      [],
    ),
    // Custom MCP servers get a tile each. Where the integration is off they cannot be used, so they are not shown.
    hint(
      entries.some((entry) => entry.kind === 'custom_mcp' && entry.allowed),
      `workspaces/${id}/mcp-servers`,
      [],
    ),
    hint(true, 'tools', null),
    hint(
      entries.some(
        (entry) =>
          entry.kind === 'platform_key' || entry.kind === 'own_key_only',
      ),
      `workspaces/${id}/credentials`,
      [],
    ),
  ]);
  // A built-in integration counts its own connections (a Gmail account does not connect YouTube); a custom server, those of its provider.
  const active = (match) =>
    (connections ?? []).filter(
      (connection) => connection.status === 'active' && match(connection),
    ).length;
  const saved = (provider) =>
    keys === null
      ? null
      : keys.filter((key) => key.provider === provider).length;
  const toolCount = (provider) =>
    catalog === null
      ? null
      : catalog.filter((tool) => tool.provider === provider).length;
  const countText = (count) =>
    count === 1
      ? t('integrations.tools.one')
      : t('integrations.tools.other', { count });

  // Connected: an allowed integration with an active account, a saved key or server, or the Gori key in use. The Connected filter shows these.
  function connected(entry) {
    if (!entry.allowed) return false;
    if (entry.kind === 'oauth')
      return active((connection) => connection.integration === entry.id) > 0;
    return entry.uses === 'platform' || saved(entry.id) > 0;
  }

  // Custom MCP is not a tile: its page opens from the button beside the filter, and each server keeps its own tile.
  const mcp = entries.find((entry) => entry.kind === 'custom_mcp');
  const builtIn = entries
    .filter((entry) => entry !== mcp)
    .map((entry) => {
      const href = buildHash('workspace-integration', {
        id: workspace.id,
        provider: entry.id,
      });
      const { element, status } = providerTile(
        ctx,
        entry.id,
        () => ctx.navigate(href),
        undefined,
        {
          meta:
            toolCount(entry.id) === null
              ? null
              : countText(toolCount(entry.id)),
        },
      );
      element.dataset.integration = entry.id;
      const ready = connected(entry);
      status(ready);
      return { element, ready };
    });
  const custom = (servers ?? []).map((server) => {
    const provider = `mcp:${server.id}`;
    const { element, status } = providerTile(
      ctx,
      provider,
      () =>
        ctx.navigate(
          buildHash('workspace-integration', { id: workspace.id, provider }),
        ),
      server.name,
      { meta: countText(server.tools.length) },
    );
    element.dataset.integration = provider;
    // An OAuth server is ready once an account is connected; the others are ready as saved.
    const ready =
      server.auth !== 'dcr_oauth' ||
      active((connection) => connection.provider === provider) > 0;
    status(ready);
    return { element, ready };
  });
  const tiles = [...builtIn, ...custom];
  // Built-in integrations first, untitled (named for screen readers), then the workspace's own MCP servers under a heading.
  // A group the filter empties hides.
  const groups = [
    ['builtin', builtIn],
    ['custom', custom],
  ]
    .filter(([, items]) => items.length)
    .map(([name, items]) => ({
      items,
      element: h(
        'section',
        {
          class: 'integration-group',
          'data-group': name,
          ...(name === 'builtin'
            ? { 'aria-label': t('integrations.workspace.group.builtin') }
            : { 'aria-labelledby': `integrations-group-${name}` }),
        },
        name === 'builtin'
          ? null
          : h(
              'h3',
              { id: `integrations-group-${name}` },
              t(`integrations.workspace.group.${name}`),
            ),
        h(
          'div',
          { class: 'credential-tiles' },
          items.map((tile) => tile.element),
        ),
      ),
    }));

  // All / Connected, kept in the link (?show=connected) so a shared link opens on the same view.
  let show = route.query?.show === 'connected' ? 'connected' : 'all';
  const buttons = ['all', 'connected'].map((name) =>
    h(
      'button',
      {
        class: 'ds-btn ds-btn--ghost ds-btn--sm integrations-filter__option',
        type: 'button',
        'data-filter': name,
        onClick: () => {
          show = name;
          ctx.setHash(
            buildHash(route.name, route.params, {
              ...route.query,
              show: name === 'all' ? undefined : name,
            }),
          );
          apply();
        },
      },
      t(`integrations.filter.${name}`),
      h(
        'span',
        { class: 'ds-badge' },
        String(
          name === 'all'
            ? tiles.length
            : tiles.filter((tile) => tile.ready).length,
        ),
      ),
    ),
  );
  const apply = () => {
    buttons.forEach((button) =>
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.filter === show),
      ),
    );
    tiles.forEach((tile) => {
      tile.element.hidden = show === 'connected' && !tile.ready;
    });
    groups.forEach((group) => {
      group.element.hidden = group.items.every((tile) => tile.element.hidden);
    });
  };
  apply();

  // No visible heading: the page title (members) or the selected tab (operator) already names this section.
  return h(
    'section',
    {
      'data-section': 'integrations',
      'aria-label': t('integrations.workspace.title'),
    },
    h(
      'div',
      { class: 'integrations-bar' },
      h(
        'div',
        {
          class: 'integrations-filter',
          role: 'group',
          'aria-label': t('integrations.filter.label'),
        },
        buttons,
      ),
      mcp
        ? h(
            'a',
            {
              class: 'ds-btn ds-btn--primary ds-btn--sm',
              href: buildHash('workspace-integration', {
                id: workspace.id,
                provider: 'mcp',
              }),
              'data-action': 'custom-mcp',
            },
            icon('server'),
            t('provider.mcp'),
          )
        : null,
    ),
    groups.map((group) => group.element),
  );
}
