import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { badge, providerName } from './common.js';

// What each integration's key state looks like in a list: a platform key, or why there is none.
export function keyState(ctx, integration) {
  const { t } = ctx.i18n;
  if (integration.kind === 'own_key_only')
    return badge(t('integrations.key.own_only'));
  if (integration.kind === 'custom_mcp')
    return badge(t('integrations.key.custom_mcp'));
  if (
    integration.kind === 'oauth' &&
    integration.oauth_provider &&
    !integration.platform_configured
  )
    return badge(
      t('integrations.app.borrowed_unset', {
        name: providerName(ctx, integration.oauth_provider),
      }),
    );
  if (integration.kind === 'oauth')
    return badge(
      t(
        integration.platform_configured
          ? 'integrations.app.set'
          : 'integrations.app.unset',
      ),
      integration.platform_configured ? 'ok' : null,
    );
  return badge(
    t(
      integration.platform_configured
        ? 'integrations.key.set'
        : 'integrations.key.unset',
    ),
    integration.platform_configured ? 'ok' : null,
  );
}

// The list is grouped by what the platform holds: platform keys, OAuth apps, or nothing (each workspace brings its own key or servers).
const GROUPS = ['platform_key', 'oauth', 'own'];
const groupOf = (kind) =>
  kind === 'own_key_only' || kind === 'custom_mcp' ? 'own' : kind;

export async function renderIntegrations(ctx, route) {
  const { t } = ctx.i18n;
  if (route.moved) ctx.setHash(buildHash('integrations'));
  const list = await ctx.api.get('integrations', { signal: ctx.signal });
  // Ready (green border): its platform key or app is configured, or it needs none because each workspace brings its own.
  const card = (integration) =>
    h(
      'section',
      {
        class: `ds-card credential-card${integration.platform_configured || groupOf(integration.kind) === 'own' ? ' credential-card--ready' : ''}`,
        'data-integration': integration.id,
      },
      h(
        'div',
        { class: 'card-head' },
        h('h3', {}, providerName(ctx, integration.id)),
        h(
          'a',
          {
            class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
            href: buildHash('integration', { id: integration.id }),
            'data-action': 'view-integration',
            'aria-label': t('integrations.view', {
              name: providerName(ctx, integration.id),
            }),
            title: t('integrations.view', {
              name: providerName(ctx, integration.id),
            }),
          },
          icon('eye'),
        ),
      ),
      h('p', {}, keyState(ctx, integration)),
      h(
        'p',
        {},
        `${t('integrations.access')}: ${t(`integrations.access.${integration.access}`)}`,
      ),
    );
  return h(
    'div',
    {},
    h('p', {}, t('integrations.lead')),
    GROUPS.map((group) => [
      group,
      list.filter((integration) => groupOf(integration.kind) === group),
    ])
      .filter(([, items]) => items.length)
      .map(([group, items]) =>
        h(
          'section',
          {
            class: 'integration-group',
            'data-group': group,
            'aria-labelledby': `integration-group-${group}`,
          },
          h(
            'h2',
            { id: `integration-group-${group}` },
            t(`integrations.group.${group}`),
          ),
          h('div', { class: 'credential-grid' }, items.map(card)),
        ),
      ),
  );
}
