import { h } from '../dom.js';
import { openConfirm, openDialog } from './dialog.js';
import { errorState } from './states.js';
import { badge, isAbortOrAuth, showFormError, time } from './common.js';

// Mirrors WEBHOOK_EVENTS in packages/core/src/webhooks.js (the server validates).
const EVENTS = [
  'connection.activated',
  'connection.expired',
  'approval.requested',
  'approval.approved',
  'approval.failed',
  'approval.denied',
  'approval.expired',
  'trigger.fired',
  'trigger.disabled',
];
const STATUS_KIND = { delivered: 'ok', pending: 'warn', failed: 'danger' };

// The workspace's one signed webhook (#37): URL, events, on/off, the secret shown once after create or rotate, a test send,
// removal and the recent deliveries. Every value is set as text; nothing from the API is parsed as HTML.
export async function renderWebhook(ctx, workspace) {
  const { t } = ctx.i18n;
  const base = `workspaces/${encodeURIComponent(workspace.id)}/webhook`;
  const root = h('section', {
    'data-section': 'webhook',
    'aria-labelledby': 'webhook-title',
    class: 'webhook',
  });
  let subscription = null;
  let deliveries = [];

  // A missing webhook is a 404; anything else is shown with Retry inside this card only.
  async function load() {
    try {
      subscription = await ctx.api.get(base);
    } catch (failure) {
      if (failure?.status !== 404) throw failure;
      subscription = null;
    }
    deliveries = subscription
      ? await ctx.api.get(`${base}/deliveries`, { query: { limit: 10 } })
      : [];
  }
  async function reload() {
    try {
      await load();
      paint();
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      root.replaceChildren(
        h('h2', { id: 'webhook-title' }, t('webhook.title')),
        errorState(ctx, failure, reload),
      );
    }
  }

  // The secret lives only in this closure and this dialog; confirming blanks the node and drops the dialog.
  function showSecret(value) {
    let secret = value;
    const code = h('code', { class: 'token', 'data-secret': true }, secret);
    const copy = h(
      'button',
      {
        class: 'ds-btn ds-btn--secondary ds-btn--md',
        type: 'button',
        onClick: async () => {
          if (await ctx.copyText(secret)) copy.textContent = t('common.copied');
        },
      },
      t('common.copy'),
    );
    const done = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'button',
        'data-action': 'confirm-secret',
        onClick: () => {
          secret = null;
          code.textContent = '';
          opened.close();
        },
      },
      t('keys.token.stored'),
    );
    const opened = openDialog(ctx, {
      title: t('webhook.secret.title'),
      dismissible: false,
      body: [h('p', {}, t('webhook.secret.warning')), code],
      actions: [copy, done],
    });
  }

  function form() {
    const url = h('input', {
      class: 'ds-control',
      id: 'webhook-url',
      name: 'url',
      type: 'url',
      maxlength: '2048',
      required: true,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: 'https://',
    });
    url.value = subscription?.url ?? '';
    const boxes = EVENTS.map((event) =>
      h(
        'label',
        { class: 'ds-choice' },
        h('input', {
          type: 'checkbox',
          class: 'ds-choice__box',
          'data-event': event,
          ...(!subscription || subscription.events.includes(event)
            ? { checked: true }
            : {}),
        }),
        h(
          'span',
          { class: 'ds-choice__text' },
          t(`webhook.event.${event}`),
          ' ',
          h('code', {}, event),
        ),
      ),
    );
    const enabled = h('input', {
      type: 'checkbox',
      role: 'switch',
      class: 'ds-switch',
      name: 'enabled',
      ...(subscription?.enabled === false ? {} : { checked: true }),
    });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const save = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'submit',
        'data-action': 'save-webhook',
      },
      t('common.save'),
    );
    return h(
      'form',
      {
        novalidate: true,
        onSubmit: async (event) => {
          event.preventDefault();
          const events = boxes
            .map((box) => box.querySelector('input'))
            .filter((box) => box.checked)
            .map((box) => box.getAttribute('data-event'));
          if (!url.value.trim()) return;
          if (!events.length) {
            error.replaceChildren(t('webhook.events.none'));
            return;
          }
          save.disabled = true;
          error.replaceChildren();
          let saved;
          try {
            saved = await ctx.api.put(base, {
              url: url.value.trim(),
              events,
              enabled: enabled.checked,
            });
          } catch (failure) {
            save.disabled = false;
            if (failure?.code !== 'unauthorized')
              showFormError(ctx, error, failure);
            return;
          }
          if (saved.secret) showSecret(saved.secret);
          await reload();
        },
      },
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: 'webhook-url' },
          t('webhook.url'),
        ),
        url,
      ),
      h(
        'fieldset',
        { class: 'ds-field' },
        h('legend', { class: 'ds-field__label' }, t('webhook.events')),
        ...boxes,
      ),
      h(
        'label',
        { class: 'ds-choice' },
        enabled,
        h('span', { class: 'ds-choice__text' }, t('webhook.enabled')),
      ),
      error,
      h('div', { class: 'ds-toolbar' }, save),
    );
  }

  function actions() {
    const result = h('p', { 'data-test-result': true, role: 'status' });
    const test = h(
      'button',
      {
        class: 'ds-btn ds-btn--secondary ds-btn--md',
        type: 'button',
        'data-action': 'test-webhook',
        onClick: async () => {
          test.disabled = true;
          result.replaceChildren();
          try {
            const sent = await ctx.api.post(`${base}/test`);
            result.replaceChildren(
              sent.status === 'delivered'
                ? t('webhook.test.delivered', {
                    status: String(sent.last_status),
                  })
                : t('webhook.test.failed', { error: sent.last_error ?? '' }),
            );
            deliveries = await ctx.api.get(`${base}/deliveries`, {
              query: { limit: 10 },
            });
            list.replaceWith((list = deliveryList()));
          } catch (failure) {
            if (failure?.code !== 'unauthorized')
              showFormError(ctx, result, failure);
          }
          test.disabled = false;
        },
      },
      t('webhook.test'),
    );
    const rotate = h(
      'button',
      {
        class: 'ds-btn ds-btn--secondary ds-btn--md',
        type: 'button',
        'data-action': 'rotate-webhook',
        onClick: () =>
          openConfirm(ctx, {
            title: t('webhook.rotate.title'),
            body: t('webhook.rotate.body'),
            confirmLabel: t('webhook.rotate'),
            danger: true,
            onConfirm: async () => {
              const { secret } = await ctx.api.post(`${base}/rotate-secret`);
              showSecret(secret);
            },
          }),
      },
      t('webhook.rotate'),
    );
    const remove = h(
      'button',
      {
        class: 'ds-btn ds-btn--danger-outline ds-btn--md',
        type: 'button',
        'data-action': 'remove-webhook',
        onClick: () =>
          openConfirm(ctx, {
            title: t('webhook.remove.title'),
            body: t('webhook.remove.body'),
            confirmLabel: t('common.remove'),
            danger: true,
            onConfirm: async () => {
              await ctx.api.delete(base);
              await reload();
            },
          }),
      },
      t('common.remove'),
    );
    let list = deliveryList();
    return [
      h('div', { class: 'ds-toolbar' }, test, rotate, remove),
      result,
      h('h3', {}, t('webhook.deliveries')),
      list,
    ];
  }

  function deliveryList() {
    if (!deliveries.length)
      return h('p', { 'data-deliveries': true }, t('webhook.deliveries.empty'));
    return h(
      'ul',
      {
        class: 'ds-list',
        'data-deliveries': true,
        'aria-label': t('webhook.deliveries'),
      },
      deliveries.map((delivery) =>
        h(
          'li',
          { class: 'ds-list__item' },
          h(
            'div',
            { class: 'ds-list__main' },
            h(
              'span',
              { class: 'ds-list__title' },
              h('code', {}, delivery.event_type),
            ),
            h(
              'span',
              { class: 'ds-list__meta' },
              time(ctx, delivery.created_at),
              delivery.last_error
                ? ` · ${delivery.last_error}`
                : delivery.last_status
                  ? ` · HTTP ${delivery.last_status}`
                  : '',
            ),
          ),
          badge(
            t(`webhook.status.${delivery.status}`),
            STATUS_KIND[delivery.status],
          ),
        ),
      ),
    );
  }

  function paint() {
    root.replaceChildren(
      h('h2', { id: 'webhook-title' }, t('webhook.title')),
      h('p', {}, t(subscription ? 'webhook.lead' : 'webhook.none')),
      form(),
      ...(subscription ? actions() : []),
    );
  }

  await reload();
  return root;
}
