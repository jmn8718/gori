import { h } from '../dom.js';
import { openDialog } from './dialog.js';
import { errorState } from './states.js';
import { rowMenu } from './menu.js';
import {
  accountsBox,
  connectionRow,
  openRename,
} from './workspace-connections.js';
import {
  fieldText,
  isAbortOrAuth,
  providerIcon,
  providerName,
  showFormError,
  time,
} from './common.js';
import { renderProviders } from './providers.js';

// A key integration's connections on its page (#53): every key the workspace saved for this provider, each with a label agents
// name in a tool's `connection` input. Returns the section and `connect()`, which opens the consent card the header's
// Connect account button shows. Secret fields are write-only: cleared as soon as they are submitted, and no value is ever
// rendered back, logged, or placed in an error.
// `onChange({ added })`, when given, runs after a key is added or removed in place of reloading the list: which key is in use
// may change, so the page re-renders.
export async function renderKeyConnections(
  ctx,
  workspace,
  provider,
  { onChange } = {},
) {
  const { t } = ctx.i18n;
  const base = `workspaces/${encodeURIComponent(workspace.id)}/credentials`;
  const name = providerName(ctx, provider);
  const [providers, initial] = await Promise.all([
    ctx.api.get('providers', { signal: ctx.signal }),
    ctx.api.get(base, { signal: ctx.signal }),
  ]);
  const fields = providers.find((entry) => entry.id === provider)?.fields ?? [];
  let connections = initial.filter((row) => row.provider === provider);

  const notice = h('div', { 'data-notice': true });
  const list = h('div', {});
  // A failed reload is reported once on the page with Retry; it never makes a save that worked look like it failed.
  const reload = async () => {
    try {
      connections = (await ctx.api.get(base)).filter(
        (row) => row.provider === provider,
      );
      notice.replaceChildren();
      paint();
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      notice.replaceChildren(errorState(ctx, failure, reload));
    }
  };

  // The secret inputs for this provider, each labelled in words with a hint on where to find it.
  const secretFields = (prefix) =>
    fields.map((field) => {
      const input = h('input', {
        class: 'ds-control',
        id: `${prefix}-${field}`,
        name: field,
        type: 'password',
        autocomplete: 'off',
        spellcheck: 'false',
        required: true,
      });
      const { label, hint } = fieldText(ctx, provider, field);
      return {
        input,
        node: h(
          'div',
          { class: 'ds-field' },
          h('label', { class: 'ds-field__label', for: input.id }, label),
          input,
          hint ? h('p', { class: 'ds-field__hint' }, hint) : null,
        ),
      };
    });
  // A blank field keeps what was typed and says so; otherwise the values are read and the fields cleared.
  const readSecrets = (inputs, error) => {
    const blank = inputs.find(({ input }) => !input.value.trim());
    if (blank) {
      error.replaceChildren(t('credentials.missing'));
      blank.input.focus();
      return null;
    }
    const secrets = Object.fromEntries(
      inputs.map(({ input }) => [input.name, input.value]),
    );
    inputs.forEach(({ input }) => {
      input.value = '';
    });
    return secrets;
  };
  // Sends one change; on failure the error shows in the dialog and the button comes back.
  const send = async (button, error, request, opened, after = reload) => {
    button.disabled = true;
    error.replaceChildren();
    try {
      await request();
    } catch (failure) {
      if (failure?.code === 'unauthorized') return;
      showFormError(ctx, error, failure);
      button.disabled = false;
      return;
    }
    opened.close();
    await after();
  };

  // "Gori wants to connect to your <provider>": a label (the first one is the provider's name) and the provider's keys.
  function connect() {
    const label = h('input', {
      class: 'ds-control',
      id: 'key-connection-label',
      name: 'label',
      maxlength: '100',
      autocomplete: 'off',
      required: true,
      value: connections.some((row) => row.label === name) ? '' : name,
    });
    const inputs = secretFields('key-connection');
    const error = h('p', { class: 'form-error', role: 'alert' });
    const go = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md ds-btn--block',
        type: 'submit',
        'data-action': 'connect-key',
      },
      t('connections.connect.account'),
    );
    const form = h(
      'form',
      {
        novalidate: true,
        class: 'key-consent',
        onSubmit: (event) => {
          event.preventDefault();
          const chosen = label.value.trim();
          if (!chosen) {
            error.replaceChildren(t('connections.connect.label.missing'));
            return;
          }
          const secrets = readSecrets(inputs, error);
          if (!secrets) return;
          return send(
            go,
            error,
            () => ctx.api.post(base, { provider, label: chosen, secrets }),
            opened,
            onChange ? () => onChange({ added: true }) : reload,
          );
        },
      },
      h(
        'div',
        { class: 'key-consent__icons', 'aria-hidden': 'true' },
        providerIcon(ctx, 'gori', { name: t('app.name') }),
        '↔',
        providerIcon(ctx, provider),
      ),
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: label.id },
          t('connections.connect.label.required'),
        ),
        label,
        h(
          'p',
          { class: 'ds-field__hint' },
          t('credentials.connect.label_hint'),
        ),
      ),
      inputs.map(({ node }) => node),
      h('p', { class: 'ds-field__hint' }, t('credentials.write_only')),
      error,
      go,
    );
    const opened = openDialog(ctx, {
      title: t('credentials.connect.title', {
        platform: t('app.name'),
        provider: name,
      }),
      body: form,
    });
  }

  function openReplace(connection) {
    const inputs = secretFields(`key-replace-${connection.id}`);
    const error = h('p', { class: 'form-error', role: 'alert' });
    const save = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'submit',
        'data-action': 'save',
      },
      t('integrations.key.replace'),
    );
    const form = h(
      'form',
      {
        novalidate: true,
        onSubmit: (event) => {
          event.preventDefault();
          const secrets = readSecrets(inputs, error);
          if (secrets)
            return send(
              save,
              error,
              () =>
                ctx.api.patch(`${base}/${encodeURIComponent(connection.id)}`, {
                  secrets,
                }),
              opened,
            );
        },
      },
      inputs.map(({ node }) => node),
      h('p', { class: 'ds-field__hint' }, t('credentials.write_only')),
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
      title: t('credentials.replace.title', { label: connection.label }),
      body: form,
    });
  }

  function openRemove(connection) {
    const dialogError = h('p', { class: 'form-error', role: 'alert' });
    const confirm = h(
      'button',
      {
        class: 'ds-btn ds-btn--danger-outline ds-btn--md',
        type: 'button',
        'data-action': 'confirm-remove',
        onClick: () =>
          send(
            confirm,
            dialogError,
            () =>
              ctx.api.delete(`${base}/${encodeURIComponent(connection.id)}`),
            opened,
            onChange ? () => onChange({ added: false }) : reload,
          ),
      },
      t('credentials.remove.confirm'),
    );
    const opened = openDialog(ctx, {
      title: t('credentials.remove.title', { label: connection.label }),
      body: [h('p', {}, t('credentials.remove.body')), dialogError],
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

  // A list, not a table: the table's scroller would clip the open menu. A saved key is always usable, so it is Active.
  const mark = providerIcon(ctx, provider, { size: 'sm' });
  function paint() {
    list.replaceChildren(
      connections.length
        ? h(
            'ul',
            { class: 'ds-list', 'aria-label': t('connections.title') },
            connections.map((connection) =>
              connectionRow(ctx, {
                id: connection.id,
                mark: mark.cloneNode(true),
                label: connection.label,
                meta: [
                  `${t('credentials.col.updated')} `,
                  time(ctx, connection.updated_at),
                ],
                menu: rowMenu(ctx, {
                  name: 'credential',
                  label: t('integration.connection.actions', {
                    label: connection.label,
                  }),
                  items: [
                    [
                      'rename',
                      t('connections.rename'),
                      () =>
                        openRename(
                          ctx,
                          workspace,
                          connection,
                          reload,
                          `${base}/${encodeURIComponent(connection.id)}`,
                        ),
                    ],
                    [
                      'replace',
                      t('integrations.key.replace'),
                      () => openReplace(connection),
                    ],
                    [
                      'remove',
                      t('common.remove'),
                      () => openRemove(connection),
                      { danger: true },
                    ],
                  ],
                }),
              }),
            ),
          )
        : h('p', {}, t('credentials.empty')),
    );
  }
  paint();

  const element = accountsBox(ctx, {
    section: 'key-connections',
    titleId: 'key-connections-title',
    lead: t('credentials.lead'),
    children: [notice, list],
  }); // Adding is on the own-key row.
  return { element, connect };
}

// The workspace's own OAuth app for one provider (#32): a box whose button opens the form in a modal.
// A failure here stays inside its section, so anything beside it remains usable.
export async function renderOAuthApps(
  ctx,
  workspace,
  { provider, connect } = {},
) {
  const { t } = ctx.i18n;
  const apps = h('div', {});
  const loadApps = async () => {
    try {
      apps.replaceChildren(
        await renderProviders(ctx, {
          base: `workspaces/${encodeURIComponent(workspace.id)}/oauth-apps`,
          lead: 'oauth_apps.lead',
          removeBody: 'oauth_apps.remove.body',
          only: provider,
          dialog: true,
          connect,
        }),
      );
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      apps.replaceChildren(errorState(ctx, failure, loadApps));
    }
  };
  await loadApps();
  return h(
    'section',
    { 'data-section': 'oauth-apps', 'aria-label': t('oauth_apps.title') },
    apps,
  );
}
