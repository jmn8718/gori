import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';

const HIDDEN = 'gori.hide.agent-card';

// "Use these tools from your agent": where to go next once an account or key is connected. A member goes to the workspace's
// Agents tab (MCP address and keys); the operator, who has no Agents tab, to its Keys. Closing it hides it in this browser.
export function agentCard(ctx, workspace) {
  const { t } = ctx.i18n;
  let hidden = false;
  try {
    hidden = ctx.prefs?.getItem(HIDDEN) === '1';
  } catch {
    /* storage may be blocked: show the card */
  }
  if (hidden) return null;
  const member = ctx.mode === 'member';
  const card = h(
    'section',
    {
      class: 'ds-card agent-card',
      'data-section': 'use-from-agent',
      'aria-labelledby': 'agent-card-title',
    },
    h(
      'div',
      { class: 'ds-card__head' },
      h(
        'h2',
        { id: 'agent-card-title' },
        icon('code'),
        ' ',
        t('agent_card.title'),
      ),
      h(
        'button',
        {
          class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
          type: 'button',
          'data-action': 'dismiss',
          'aria-label': t('common.close'),
          title: t('common.close'),
          onClick: () => {
            try {
              ctx.prefs?.setItem(HIDDEN, '1');
            } catch {
              /* still closes for now */
            }
            card.remove();
          },
        },
        icon('x'),
      ),
    ),
    h(
      'div',
      { class: 'ds-card__body' },
      h('p', {}, t('agent_card.body')),
      h(
        'a',
        {
          class: 'ds-btn ds-btn--secondary ds-btn--md',
          href: buildHash(
            'workspace',
            { id: workspace.id },
            { tab: member ? 'agents' : 'keys' },
          ),
        },
        t(member ? 'agent_card.link.agents' : 'agent_card.link.keys'),
      ),
    ),
  );
  return card;
}
