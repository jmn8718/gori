import { h } from '../dom.js';
import { badge, showFormError, time } from './common.js';
import { openDialog } from './dialog.js';

// Member mode only (#77): writes on the workspace's saved keys wait here for a member to approve or deny them.
const KINDS = {
  pending: 'warn',
  approved: 'ok',
  denied: 'danger',
  expired: null,
  failed: 'danger',
};
const statusBadge = (ctx, status) =>
  badge(ctx.i18n.t(`approvals.status.${status}`), KINDS[status] ?? undefined);
// Input values as the agent sent them: strings as they are, anything else as JSON.
const valueOf = (value) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);

export async function renderApprovals(ctx, workspace, route) {
  const { t } = ctx.i18n;
  const base = `workspaces/${encodeURIComponent(workspace.id)}/approvals`;
  const list = h('div', {});
  const notice = h('p', {
    'data-notice': 'approval',
    role: 'status',
    hidden: true,
  });
  const toggle = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'ds-switch',
    name: 'show-settled',
    onChange: () => load(),
  });
  const say = (text) => {
    notice.textContent = text;
    notice.hidden = false;
  };

  async function load() {
    const { approvals } = await ctx.api.get(base, {
      query: { status: toggle.checked ? 'all' : 'pending' },
      signal: ctx.signal,
    });
    list.replaceChildren(
      approvals.length
        ? h(
            'ul',
            { class: 'ds-list', 'aria-label': t('tab.approvals') },
            approvals.map(row),
          )
        : h(
            'p',
            { 'data-empty': 'approvals' },
            t(toggle.checked ? 'approvals.empty.all' : 'approvals.empty'),
          ),
    );
  }

  const row = (approval) =>
    h(
      'li',
      { class: 'ds-list__item', 'data-approval': approval.approval_id },
      h(
        'div',
        { class: 'ds-list__main' },
        h(
          'span',
          { class: 'ds-list__title' },
          approval.tool_title,
          ' ',
          statusBadge(ctx, approval.status),
        ),
        h(
          'span',
          { class: 'ds-list__meta' },
          h('code', {}, approval.tool_id),
          ' · ',
          approval.connection_label ?? t('approvals.platform_key'),
          ' · ',
          t('approvals.requested'),
          ' ',
          time(ctx, approval.created_at),
          approval.status === 'pending'
            ? [
                ' · ',
                t('approvals.expires'),
                ' ',
                time(ctx, approval.expires_at),
              ]
            : null,
        ),
      ),
      h(
        'div',
        { class: 'ds-list__trail' },
        h(
          'button',
          {
            class: 'ds-btn ds-btn--secondary ds-btn--sm',
            type: 'button',
            'data-action': 'review-approval',
            onClick: () => open(approval.approval_id),
          },
          t(
            approval.status === 'pending'
              ? 'approvals.review'
              : 'approvals.view',
          ),
        ),
      ),
    );

  // The detail: what will run, on which account, with the exact input. Approve asks once more before it runs.
  async function open(approvalId) {
    let approval;
    try {
      approval = await ctx.api.get(
        `${base}/${encodeURIComponent(approvalId)}`,
        { signal: ctx.signal },
      );
    } catch (failure) {
      if (failure?.code === 'unauthorized' || failure?.name === 'AbortError')
        return;
      say(
        t(`error.${failure?.code}`) === `error.${failure?.code}`
          ? t('approvals.not_found')
          : t(`error.${failure.code}`),
      );
      return;
    }
    const error = h('p', { class: 'form-error', role: 'alert' });
    const field = (label, value, name) => [
      h('dt', {}, label),
      h('dd', name ? { 'data-field': name } : {}, value),
    ];
    const input = Object.entries(approval.input ?? {});
    const pending = approval.status === 'pending';
    const decide = async (action, button) => {
      button.disabled = true;
      try {
        const settled = await ctx.api.post(
          `${base}/${encodeURIComponent(approvalId)}/${action}`,
          {},
        );
        // An approved run the provider refused keeps status approved with an error: never show it as success.
        say(
          t(
            settled.status === 'approved' && settled.error
              ? 'approvals.outcome.approved_error'
              : `approvals.outcome.${settled.status}`,
            { error: settled.error ?? '' },
          ),
        );
      } catch (failure) {
        if (failure?.code === 'unauthorized') return;
        if (failure?.code !== 'approval_settled') {
          button.disabled = false;
          showFormError(ctx, error, failure);
          return;
        }
        say(t('approvals.already_settled'));
      }
      opened.close();
      await load();
    };
    const deny = h(
      'button',
      {
        class: 'ds-btn ds-btn--danger-outline ds-btn--md',
        type: 'button',
        'data-action': 'deny',
        onClick: (event) => decide('deny', event.currentTarget),
      },
      t('approvals.deny'),
    );
    const confirm = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'button',
        'data-action': 'confirm-approve',
        onClick: (event) => decide('approve', event.currentTarget),
      },
      t('approvals.confirm'),
    );
    const approve = h(
      'button',
      {
        class: 'ds-btn ds-btn--primary ds-btn--md',
        type: 'button',
        'data-action': 'approve',
        onClick: () => {
          approve.replaceWith(confirm);
          error.replaceChildren(t('approvals.confirm_body'));
          confirm.focus();
        },
      },
      t('approvals.approve'),
    );
    const opened = openDialog(ctx, {
      title: approval.tool_title,
      body: [
        h(
          'dl',
          { class: 'approval-detail' },
          field(t('approvals.field.status'), statusBadge(ctx, approval.status)),
          field(t('approvals.field.action'), h('code', {}, approval.tool_id)),
          field(
            t('approvals.field.account'),
            approval.connection_label ?? t('approvals.platform_key'),
          ),
          field(t('approvals.field.requested'), time(ctx, approval.created_at)),
          pending
            ? field(
                t('approvals.field.expires'),
                time(ctx, approval.expires_at),
              )
            : null,
          approval.error
            ? field(t('approvals.field.error'), h('code', {}, approval.error))
            : null,
        ),
        pending
          ? [
              h('h3', {}, t('approvals.input')),
              input.length
                ? h(
                    'dl',
                    { class: 'approval-detail' },
                    input.map(([name, value]) =>
                      field(name, h('pre', {}, valueOf(value)), name),
                    ),
                  )
                : h('p', {}, t('approvals.no_input')),
            ]
          : null,
        error,
      ],
      actions: pending
        ? [
            h(
              'button',
              {
                class: 'ds-btn ds-btn--ghost ds-btn--md',
                type: 'button',
                onClick: () => opened.close(),
              },
              t('common.cancel'),
            ),
            deny,
            approve,
          ]
        : [
            h(
              'button',
              {
                class: 'ds-btn ds-btn--ghost ds-btn--md',
                type: 'button',
                onClick: () => opened.close(),
              },
              t('common.close'),
            ),
          ],
    });
  }

  await load();
  if (route?.query?.approval) open(route.query.approval);
  return h(
    'div',
    { 'data-panel': 'approvals', class: 'card-stack' },
    h(
      'div',
      { class: 'card-head' },
      h('p', {}, t('approvals.lead')),
      h(
        'label',
        { class: 'ds-choice' },
        toggle,
        h('span', { class: 'ds-choice__text' }, t('approvals.show_settled')),
      ),
    ),
    notice,
    list,
  );
}
