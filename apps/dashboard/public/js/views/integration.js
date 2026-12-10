import { h } from '../dom.js';
import { openDialog } from './dialog.js';
import { renderProviders } from './providers.js';
import { keyState } from './integrations.js';
import {
  fieldText,
  integrationOf,
  localized,
  providerName,
  showFormError,
} from './common.js';

// One integration: its platform credential (a key, the OAuth app, or none for an own-key-only one) and its access, which the
// startup config sets (read-only here).
// Key fields are write-only: cleared the moment they are submitted, never rendered back, logged or placed in an error.
export async function renderIntegration(ctx, route) {
  const { t } = ctx.i18n;
  const id = route.params.id;
  const base = `integrations/${encodeURIComponent(id)}`;
  const integration = await ctx.api.get(base, { signal: ctx.signal });
  const name = providerName(ctx, id);
  ctx.setTitle(name);

  let keySection;
  // An integration that borrows an OAuth provider has no app of its own: its page shows the provider's, which it is enabled through by its permission.
  if (integration.kind === 'oauth') {
    const via = integration.oauth_provider;
    const shared = via
      ? [
          h(
            'p',
            { 'data-borrows': via },
            t('integrations.app.borrows', {
              integration: name,
              name: providerName(ctx, via),
            }),
          ),
          integration.platform_configured
            ? null
            : h(
                'p',
                { class: 'form-error', 'data-borrows-off': true },
                t('integrations.app.borrows.off', { integration: name }),
              ),
        ]
      : [];
    keySection = h(
      'section',
      { 'data-section': 'platform-key' },
      ...shared,
      await renderProviders(ctx, { only: via ?? id }),
    );
  } else if (integration.kind === 'own_key_only')
    keySection = h(
      'section',
      { class: 'ds-card credential-card', 'data-section': 'platform-key' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', {}, t('integrations.key.title')),
        keyState(ctx, integration),
      ),
      localized(ctx, integrationOf(ctx, id)?.hint)
        ? h(
            'p',
            { class: 'ds-field__hint' },
            localized(ctx, integrationOf(ctx, id).hint),
          )
        : null,
    );
  else if (integration.kind === 'custom_mcp')
    keySection = h(
      'section',
      { class: 'ds-card credential-card', 'data-section': 'platform-key' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', {}, t('integrations.key.title')),
        keyState(ctx, integration),
      ),
      h(
        'p',
        { class: 'ds-field__hint' },
        t('integrations.key.custom_mcp.hint'),
      ),
    );
  else keySection = await platformKey();

  async function platformKey() {
    const provider = (
      await ctx.api.get('providers', { signal: ctx.signal })
    ).find((item) => item.id === id);
    const inputs = provider.fields.map((field) =>
      h('input', {
        class: 'ds-control',
        id: `platform-${id}-${field}`,
        name: field,
        type: 'password',
        autocomplete: 'off',
        spellcheck: 'false',
        required: true,
      }),
    );
    const error = h('p', { class: 'form-error', role: 'alert' });
    const save = h(
      'button',
      { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
      t(
        integration.platform_configured
          ? 'integrations.key.replace'
          : 'common.save',
      ),
    );
    const remove = integration.platform_configured
      ? h(
          'button',
          {
            class: 'ds-btn ds-btn--danger-outline ds-btn--md',
            type: 'button',
            'data-action': 'remove',
            onClick: openRemove,
          },
          t('common.remove'),
        )
      : '';
    const form = h(
      'form',
      {
        novalidate: true,
        onSubmit: async (event) => {
          event.preventDefault();
          const secrets = Object.fromEntries(
            inputs.map((input) => [input.name, input.value]),
          );
          inputs.forEach((input) => {
            input.value = '';
          });
          if (Object.values(secrets).some((value) => !value.trim())) return;
          save.disabled = true;
          error.replaceChildren();
          try {
            await ctx.api.put(`${base}/key`, { secrets });
          } catch (failure) {
            if (failure?.code === 'unauthorized') return;
            showFormError(ctx, error, failure);
            save.disabled = false;
            return;
          }
          await ctx.rerender();
        },
      },
      provider.fields.map((field, index) =>
        h(
          'div',
          { class: 'ds-field' },
          h(
            'label',
            { class: 'ds-field__label', for: inputs[index].id },
            fieldText(ctx, id, field).label,
          ),
          inputs[index],
        ),
      ),
      error,
      h('div', { class: 'credential-actions' }, save, remove),
    );

    function openRemove() {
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
              await ctx.api.delete(`${base}/key`);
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
        t('integrations.key.remove.confirm'),
      );
      const opened = openDialog(ctx, {
        title: t('integrations.key.remove.title', { provider: name }),
        body: [h('p', {}, t('integrations.key.remove.body')), dialogError],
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

    return h(
      'section',
      { class: 'ds-card credential-card', 'data-section': 'platform-key' },
      h(
        'div',
        { class: 'card-head' },
        h('h2', {}, t('integrations.key.title')),
        keyState(ctx, integration),
      ),
      form,
    );
  }

  return h(
    'div',
    { class: 'card-stack' },
    keySection,
    h(
      'section',
      { class: 'ds-card credential-card', 'data-section': 'access' },
      h('h2', {}, t('integrations.access')),
      h(
        'p',
        { 'data-access': integration.access },
        t(`integrations.access.${integration.access}`),
      ),
      h('p', { class: 'ds-field__hint' }, t('integrations.access.hint')),
    ),
  );
}
