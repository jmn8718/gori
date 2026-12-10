import { h, icon } from '../dom.js';
import { buildHash } from '../router.js';

const KEY = '<YOUR_KEY>'; // keys are shown once at creation, so snippets never hold a real one

// Member-mode panel: the MCP URL and client setup from docs/agents.md, with the key left as a placeholder.
export function renderAgents(ctx, workspace) {
  const { t } = ctx.i18n;
  const origin = ctx.document.defaultView.location.origin;
  const url = `${origin}/mcp`;
  const header = `Authorization: Bearer ${KEY}`;
  const snippets = [
    [
      'claude-code',
      t('agents.claude_code'),
      `claude mcp add --transport http gori ${url} \\\n  --header "${header}"`,
    ],
    [
      'mcp-servers',
      t('agents.mcp_servers'),
      JSON.stringify(
        {
          mcpServers: {
            gori: { url, headers: { Authorization: `Bearer ${KEY}` } },
          },
        },
        null,
        2,
      ),
    ],
    ['http', t('agents.http'), `curl ${origin}/v1/tools \\\n  -H "${header}"`],
  ];

  // An icon-only copy button; it turns into a check and says "Copied" once the text is on the clipboard.
  const copyButton = (name, text) => {
    const button = h(
      'button',
      {
        class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
        type: 'button',
        'data-copy': name,
        'aria-label': t('common.copy'),
        title: t('common.copy'),
        onClick: async () => {
          if (!(await ctx.copyText(text))) return;
          button.replaceChildren(icon('check'));
          button.setAttribute('aria-label', t('common.copied'));
          button.title = t('common.copied');
        },
      },
      icon('copy'),
    );
    return button;
  };

  // Examples use the design system's code block, as on the public site: a bar with the title and copy, then the code.
  return h(
    'div',
    { 'data-panel': 'agents', class: 'card-stack' },
    h(
      'div',
      {},
      h('div', { class: 'ds-field__label' }, t('agents.url')),
      h(
        'div',
        { class: 'copy-field' },
        h('code', { 'data-field': 'mcp-url', title: url }, url),
        copyButton('mcp-url', url),
      ),
    ),
    h(
      'p',
      {},
      h(
        'a',
        { href: buildHash('workspace', { id: workspace.id }, { tab: 'keys' }) },
        t('agents.keys_link'),
      ),
      ' ',
      t('agents.scope_note'),
    ),
    snippets.map(([name, title, text]) =>
      h(
        'div',
        { class: 'ds-code', 'data-snippet': name },
        h(
          'div',
          { class: 'ds-code__bar' },
          h('span', {}, title),
          copyButton(name, text),
        ),
        h('pre', {}, h('code', {}, text)),
      ),
    ),
  );
}
