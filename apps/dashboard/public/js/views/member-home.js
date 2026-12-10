import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';
import { emptyState } from './states.js';
import { table } from './common.js';
import { renderWorkspace } from './workspace.js';

// The member's workspaces, read fresh from GET me so an accepted invite shows at once. With only one there is nothing to
// choose: that workspace opens in place, replacing this history entry so Back does not bounce here.
export async function renderMemberHome(ctx) {
  const { t } = ctx.i18n;
  const me = await ctx.api.get('me', { signal: ctx.signal });
  if (me.workspaces.length === 1) {
    const [only] = me.workspaces;
    ctx.setHash(buildHash('workspace', { id: only.id }));
    return renderWorkspace(ctx, {
      name: 'workspace',
      params: { id: only.id },
      query: { tab: 'overview' },
    });
  }
  const lead = h(
    'p',
    {},
    t('member.home.lead', { name: me.user.name || me.user.email }),
  );
  if (!me.workspaces.length)
    return h(
      'div',
      {},
      lead,
      emptyState(ctx, { message: t('member.home.empty') }),
    );
  const { element, tbody } = table(ctx, {
    caption: t('workspaces.caption'),
    headers: [
      { text: t('workspaces.col.open'), hidden: true },
      t('workspaces.col.name'),
    ],
  });
  tbody.replaceChildren(
    ...me.workspaces.map((workspace) =>
      h(
        'tr',
        { 'data-workspace': workspace.id },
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
        h(
          'th',
          { scope: 'row' },
          h(
            'a',
            { href: buildHash('workspace', { id: workspace.id }) },
            workspace.name,
          ),
        ),
      ),
    ),
  );
  return h('div', {}, lead, element);
}
