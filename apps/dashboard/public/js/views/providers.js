import { h, icon } from '../dom.js';
import { openDialog } from './dialog.js';
import {
  badge,
  localized,
  oauthProviderOf,
  providerName,
  showFormError,
} from './common.js';
import { permissionChoice } from './workspace-connections.js';

// The OAuth apps workspaces use to connect accounts, shown on an OAuth integration's page; who may use them is its access. The client secret is write-only: the field is always empty,
// is cleared the moment it is submitted, and no secret is ever rendered back, logged or placed in an error.
// Scopes every connection needs (the provider's base_scopes, such as openid and email) are added by the server, so only the extra ones are offered.

const SCOPES_DOC =
  'https://github.com/NYT87/gori/blob/main/docs/operations.md#oauth-connections';

// `base` is the admin path of the apps: the Gori apps (`oauth/providers`) or one workspace's own (`workspaces/<id>/oauth-apps`).
// A workspace app reports how many connections use it; changing its client id or removing it asks first, because they will need reconnecting.
// `only` limits the list to one provider id. Each app is a form on the page (only Remove asks first, in a dialog), or with
// `dialog` a row like the integration header: Configure your own credentials opens the form in a modal, and once the app is
// set, `connect(button)` (when given) connects an account with it, beside Edit credentials (#32).
export async function renderProviders(
  ctx,
  {
    base = 'oauth/providers',
    lead = 'providers.lead',
    removeBody = 'providers.remove.body',
    only,
    dialog = false,
    connect = null,
  } = {},
) {
  const { t } = ctx.i18n;
  // The tool catalog names what each permission unlocks; without it the permissions show their short names alone.
  const [listed, tools] = await Promise.all([
    ctx.api.get(base, { signal: ctx.signal }),
    ctx.api.get('tools', { signal: ctx.signal }).catch(() => []),
  ]);
  const providers = listed.filter(
    (provider) => only === undefined || provider.id === only,
  );
  const pathOf = (provider) => `${base}/${encodeURIComponent(provider.id)}`;

  // Where the provider sends people back to; it has to be registered in the provider's console.
  function redirectLine(provider) {
    if (!provider.redirect_uri)
      return h(
        'p',
        { class: 'ds-field__hint' },
        t('providers.redirect_uri.missing'),
      );
    const copy = h(
      'button',
      {
        class: 'ds-btn ds-btn--ghost ds-btn--icon-only ds-btn--sm',
        type: 'button',
        'data-action': 'copy-redirect',
        'aria-label': t('providers.copy'),
        title: t('providers.copy'),
        onClick: async () => {
          if (!(await ctx.copyText(provider.redirect_uri))) return;
          copy.replaceChildren(icon('check'));
          copy.setAttribute('aria-label', t('providers.copied'));
          copy.title = t('providers.copied');
        },
      },
      icon('copy'),
    );
    return h(
      'div',
      { class: 'ds-field' },
      h('div', { class: 'ds-field__label' }, t('providers.redirect_uri')),
      h(
        'div',
        { class: 'copy-field' },
        h(
          'code',
          { 'data-redirect-uri': true, title: provider.redirect_uri },
          provider.redirect_uri,
        ),
        copy,
      ),
      h('p', { class: 'ds-field__hint' }, t('providers.redirect_uri.hint')),
    );
  }

  // `opened` is the modal holding the form, in dialog mode; a save or Remove closes it first.
  function appForm(provider, opened = null) {
    const name = providerName(ctx, provider.id);
    const base = provider.base_scopes ?? ['openid', 'email'];
    const extra = provider.allowed_scopes.filter(
      (scope) => !base.includes(scope),
    );
    const clientId = h('input', {
      class: 'ds-control',
      id: `prov-${provider.id}-client-id`,
      name: 'client_id',
      autocomplete: 'off',
      spellcheck: 'false',
      maxlength: '200',
      value: provider.client_id ?? '',
    });
    const secret = h('input', {
      class: 'ds-control',
      id: `prov-${provider.id}-secret`,
      name: 'client_secret',
      type: 'password',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    // The app's scopes are a limit: each connection then chooses among them. Grouped by the integrations that sign in with this app
    // (Gmail, YouTube); a scope no integration uses is listed last, under the plain heading.
    const using = Object.entries(ctx.catalog?.integrations ?? {}).filter(
      ([id, item]) =>
        item.kind === 'oauth' && (item.oauth_provider ?? id) === provider.id,
    );
    const groups = using.map(([id, item]) => [
      providerName(ctx, id),
      extra.filter((scope) => (item.scopes ?? []).includes(scope)),
    ]);
    const grouped = new Set(groups.flatMap(([, scopes]) => scopes));
    groups.push([
      t('providers.field.scopes'),
      extra.filter((scope) => !grouped.has(scope)),
    ]);
    const choices = groups
      .filter(([, scopes]) => scopes.length)
      .map(([heading, scopes]) => [
        heading,
        scopes.map((scope) =>
          permissionChoice(tools, scope, provider.scopes.includes(scope)),
        ),
      ]);
    const boxes = choices.flatMap(([, rows]) =>
      rows.map((row) => row.querySelector('input')),
    );
    const error = h('p', { class: 'form-error', role: 'alert' });
    const warning = h('p', {
      class: 'form-error',
      role: 'alert',
      'data-confirm': true,
      hidden: true,
    });
    const save = h(
      'button',
      { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
      t('providers.save'),
    );
    // The typed secret leaves the field at once; it is kept here only until the save it was typed for (or its confirmation) is sent.
    let typed = '';
    const form = h(
      'form',
      {
        novalidate: true,
        onSubmit: async (event) => {
          event.preventDefault();
          if (secret.value.trim()) typed = secret.value.trim();
          secret.value = '';
          error.replaceChildren();
          if (!clientId.value.trim()) return;
          if (!provider.configured && !typed) {
            error.textContent = t('providers.secret_required');
            return;
          }
          if (
            provider.connections > 0 &&
            clientId.value.trim() !== provider.client_id &&
            warning.hidden
          ) {
            warning.textContent = t('oauth_apps.reconnect', {
              count: provider.connections,
            });
            warning.hidden = false;
            save.textContent = t('oauth_apps.save_anyway');
            return;
          }
          save.disabled = true;
          try {
            await ctx.api.put(pathOf(provider), {
              client_id: clientId.value.trim(),
              ...(typed ? { client_secret: typed } : {}),
              scopes: boxes
                .filter((box) => box.checked)
                .map((box) => box.value),
            });
          } catch (failure) {
            if (failure?.code === 'unauthorized') return;
            showFormError(ctx, error, failure);
            save.disabled = false;
            return;
          }
          typed = '';
          opened?.close();
          await ctx.rerender();
        },
      },
      redirectLine(provider),
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: clientId.id },
          t('providers.client_id'),
        ),
        clientId,
      ),
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: secret.id },
          t('providers.field.client_secret'),
        ),
        secret,
        h(
          'p',
          { class: 'ds-field__hint' },
          t('providers.field.client_secret.hint'),
        ),
      ),
      choices.map(([heading, rows]) =>
        h(
          'fieldset',
          { class: 'ds-field permission-list' },
          h('legend', { class: 'ds-field__label' }, heading),
          rows,
        ),
      ),
      extra.length
        ? h(
            'p',
            { class: 'ds-field__hint', 'data-hint': 'app-scopes' },
            t('providers.scopes.hint'),
            ' ',
            h(
              'a',
              { href: SCOPES_DOC, target: '_blank', rel: 'noopener' },
              t('providers.scopes.hint.link'),
            ),
          )
        : null,
      // The provider's own note (Naver: no scopes to choose here), from the integration catalog.
      localized(ctx, oauthProviderOf(ctx, provider.id)?.hint)
        ? h(
            'p',
            { class: 'ds-field__hint', 'data-provider-hint': true },
            localized(ctx, oauthProviderOf(ctx, provider.id).hint),
          )
        : null,
      error,
      warning,
      opened
        ? h(
            'div',
            { class: 'ds-modal__foot' },
            provider.configured
              ? h(
                  'button',
                  {
                    class: 'ds-btn ds-btn--danger-outline ds-btn--md',
                    type: 'button',
                    'data-action': 'remove',
                    onClick: () => {
                      opened.close();
                      openRemove(provider, name);
                    },
                  },
                  t('common.remove'),
                )
              : null,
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
          )
        : h(
            'div',
            { class: 'credential-actions' },
            save,
            provider.configured
              ? h(
                  'button',
                  {
                    class: 'ds-btn ds-btn--danger-outline ds-btn--md',
                    type: 'button',
                    'data-action': 'remove',
                    onClick: () => openRemove(provider, name),
                  },
                  t('common.remove'),
                )
              : null,
          ),
    );
    if (opened) return form;
    return h(
      'section',
      {
        class: 'ds-card credential-card',
        'data-provider': provider.id,
        'aria-label': name,
      },
      h(
        'div',
        { class: 'card-head' },
        h('h2', {}, t('providers.app.title')),
        h(
          'span',
          { 'data-status': true },
          badge(
            t(
              provider.configured
                ? 'providers.configured'
                : 'providers.not_configured',
            ),
            provider.configured ? 'ok' : null,
          ),
        ),
      ),
      form,
    );
  }

  function openRemove(provider, name) {
    const dialogError = h('p', { class: 'form-error', role: 'alert' });
    const confirm = h(
      'button',
      {
        class: 'ds-btn ds-btn--danger-outline ds-btn--md',
        type: 'button',
        'data-action': 'confirm-remove',
        onClick: async () => {
          confirm.disabled = true;
          try {
            await ctx.api.delete(pathOf(provider));
          } catch (failure) {
            if (failure?.code === 'unauthorized') return;
            confirm.disabled = false;
            showFormError(ctx, dialogError, failure);
            return;
          }
          opened.close();
          await ctx.rerender();
        },
      },
      t('providers.remove.confirm'),
    );
    const opened = openDialog(ctx, {
      title: t('providers.remove.title', { provider: name }),
      body: [
        h('p', {}, t(removeBody)),
        provider.connections > 0
          ? h(
              'p',
              {},
              t('oauth_apps.reconnect', { count: provider.connections }),
            )
          : null,
        dialogError,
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

  // The row for dialog mode, shaped like the integration header.
  function appRow(provider) {
    const name = providerName(ctx, provider.id);
    const open = () => {
      let shown;
      shown = openDialog(ctx, {
        title: t('oauth_apps.dialog.title', { provider: name }),
        body: appForm(provider, { close: () => shown.close() }),
      });
    };
    // Icon buttons: the label is the accessible name and the tooltip.
    const button = (action, label, glyph, primary, onClick) =>
      h(
        'button',
        {
          class: `ds-btn ${primary ? 'ds-btn--primary' : 'ds-btn--secondary'} ds-btn--icon-only ds-btn--md`,
          type: 'button',
          'data-action': action,
          'aria-label': label,
          title: label,
          onClick,
        },
        icon(glyph),
      );
    const connectButton =
      provider.configured && connect
        ? button(
            'connect-own',
            t('connections.connect.account'),
            'plus',
            true,
            () => connect(connectButton),
          )
        : null;
    return h(
      'section',
      {
        class: 'ds-card integration-head',
        'data-provider': provider.id,
        'aria-label': t('oauth_apps.own.title', { provider: name }),
      },
      h(
        'div',
        { class: 'integration-head__text' },
        // No status chip: the button (Configure or Edit credentials) already says whether the app is set.
        h(
          'p',
          { class: 'integration-head__name' },
          t('oauth_apps.own.title', { provider: name }),
        ),
        h('p', { class: 'integration-head__lead' }, t(lead)),
      ),
      h(
        'div',
        { class: 'integration-head__end' },
        provider.configured
          ? [
              button('configure', t('oauth_apps.edit'), 'pencil', false, open),
              connectButton,
            ]
          : button('configure', t('oauth_apps.add'), 'key-round', true, open),
      ),
    );
  }

  if (dialog) return h('div', {}, providers.map(appRow));
  return h(
    'div',
    {},
    h('p', {}, t(lead)),
    providers.map((provider) => appForm(provider)),
  );
}
