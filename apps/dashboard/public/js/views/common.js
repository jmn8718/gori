import { h, icon } from '../dom.js';
import { relativeTime } from '../format.js';

// A translated message for an ApiError, with its stable code.
export function errorParts(ctx, error) {
  const { t } = ctx.i18n;
  const code = error?.code ?? 'unknown_error';
  const key = `error.${code}`;
  return { code, message: t(key) === key ? t('error.generic') : t(key) };
}

export const time = (ctx, iso) =>
  h(
    'time',
    { datetime: iso, title: ctx.i18n.formatDate(iso) },
    relativeTime(iso, new Date(), ctx.i18n.lang),
  );

// A cancelled request or an expired session ends the view quietly: the app handles it.
export const isAbortOrAuth = (error) =>
  error?.name === 'AbortError' || error?.code === 'unauthorized';

export const badge = (text, kind) =>
  h('span', { class: `ds-badge${kind ? ` ds-badge--${kind}` : ''}` }, text);

// An { en, ko } text from the integration catalog in the page language, English when that language is missing.
export const localized = (ctx, text) =>
  text ? (text[ctx.i18n.lang] ?? text.en) : undefined;
// What config.json says of an integration or OAuth provider (core catalog.js integrationInfo), or undefined.
export const integrationOf = (ctx, id) => ctx.catalog?.integrations?.[id];
export const oauthProviderOf = (ctx, id) => ctx.catalog?.oauth_providers?.[id];

// An integration's or OAuth provider's name from the catalog; custom MCP's from the strings; anything else keeps its id.
export const providerName = (ctx, id) =>
  localized(ctx, (integrationOf(ctx, id) ?? oauthProviderOf(ctx, id))?.name) ??
  (ctx.i18n.t(`provider.${id}`) === `provider.${id}`
    ? id
    : ctx.i18n.t(`provider.${id}`));

// A design-system table in its scroller. Returns { element, tbody } so callers can repaint rows.
export function table(ctx, { caption, headers }) {
  const tbody = h('tbody');
  const element = h(
    'div',
    {
      class: 'ds-table-wrap',
      role: 'region',
      tabindex: '0',
      'aria-label': caption,
    },
    h(
      'table',
      { class: 'ds-table' },
      h('caption', { class: 'ds-sr-only' }, caption),
      // A header is a string, or { text, num: true } for a right-aligned numeric column.
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          headers.map((header) =>
            h(
              'th',
              { scope: 'col', class: header.num ? 'ds-num' : null },
              header.hidden
                ? h('span', { class: 'ds-sr-only' }, header.text)
                : (header.text ?? header),
            ),
          ),
        ),
      ),
      tbody,
    ),
  );
  return { element, tbody };
}

// An inline error line for forms and dialogs: the code in monospace and a translated message, never raw server text.
export function showFormError(ctx, node, error) {
  const { code, message } = errorParts(ctx, error);
  node.replaceChildren(h('code', {}, code), ` ${message}`);
}

// A provider box: its initial, its name and a status chip; the whole box is a button that opens the provider's dialog.
// `status(label, ok)` repaints the chip and the accessible name.
// `name` overrides the catalog name (a custom MCP server's own name).
// A provider's icon: its capital initial until real logos are added; every provider icon goes through here.
export const providerIcon = (
  ctx,
  provider,
  { name = providerName(ctx, provider), size = 'md' } = {},
) =>
  h(
    'span',
    { class: `provider-icon provider-icon--${size}`, 'aria-hidden': 'true' },
    ([...name][0] ?? '').toUpperCase(),
  );

// `meta` is an optional line under the name, such as "3 tools".
export function providerTile(
  ctx,
  provider,
  onClick,
  name = providerName(ctx, provider),
  { meta = null } = {},
) {
  const chip = h('span', {
    class: 'credential-tile__status',
    'data-status': true,
  });
  const element = h(
    'button',
    {
      class: 'ds-card credential-tile',
      type: 'button',
      'data-provider': provider,
      'data-action': 'configure',
      onClick,
    },
    providerIcon(ctx, provider, { name }),
    h(
      'span',
      { class: 'credential-tile__text' },
      h('span', { class: 'credential-tile__name' }, name),
      meta
        ? h('span', { class: 'credential-tile__meta', 'data-meta': true }, meta)
        : null,
    ),
    chip,
  );
  // Only a connected integration gets a chip, on the tile's right; the others show none.
  const status = (connected) => {
    const label = ctx.i18n.t('integrations.chip.connected');
    // The check alone marks it; the tile's aria-label and the chip's title say Connected in words.
    chip.replaceChildren(connected ? badge(icon('check'), 'ok') : '');
    chip.title = connected ? label : '';
    element.setAttribute('aria-label', connected ? `${name}, ${label}` : name);
  };
  return { element, status };
}

// A key field's label and hint in the page language from the integration's credentials ("REST API key", not restApiKey); a field
// without a label keeps its name, and one without a hint has none.
export function fieldText(ctx, provider, field) {
  const spec = integrationOf(ctx, provider)?.credentials?.find(
    (entry) => entry.name === field,
  );
  return {
    label: localized(ctx, spec?.label) ?? field,
    hint: localized(ctx, spec?.hint),
  };
}
