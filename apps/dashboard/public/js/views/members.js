import { h, icon } from '../dom.js';
import { openConfirm, openDialog } from './dialog.js';
import { errorState } from './states.js';
import { isAbortOrAuth, showFormError, table, time } from './common.js';

// Who can sign in to this workspace's dashboard, and the invites still open. Shared by both apps: the operator also sees
// each email's current sign-in code (to read out when email is off) and can add a member at once; members never see codes.
// A person is shown by name, else by email; the operator gets the email as a tooltip on a name.
export async function renderMembers(ctx, workspace) {
  const { t, formatDate } = ctx.i18n;
  const admin = ctx.mode !== 'member';
  // A plugin may close email invites to a member on a workspace (`can_invite: false` on its row in `me`); the server refuses them anyway.
  const canInvite =
    admin ||
    ctx.me?.workspaces.find((row) => row.id === workspace.id)?.can_invite !==
      false;
  const base = `workspaces/${encodeURIComponent(workspace.id)}`;
  let list = await ctx.api.get(`${base}/members`, { signal: ctx.signal });

  const members = table(ctx, {
    caption: t('members.title'),
    headers: [
      t('members.col.name'),
      t('members.col.added'),
      ...(admin ? [t('members.col.code')] : []),
      { text: t('members.col.actions'), hidden: true },
    ],
  });
  const invites = table(ctx, {
    caption: t('members.invites.title'),
    headers: [
      t('members.col.name'),
      t('members.col.expires'),
      ...(admin ? [t('members.col.code')] : []),
      { text: t('members.col.actions'), hidden: true },
    ],
  });
  const noInvites = h('p', {}, t('members.invites.empty'));
  const notice = h('div', { 'data-notice': true });

  const refresh = async () => {
    try {
      list = await ctx.api.get(`${base}/members`);
      notice.replaceChildren();
      paint();
    } catch (failure) {
      if (isAbortOrAuth(failure)) return;
      notice.replaceChildren(errorState(ctx, failure, refresh));
    }
  };

  const shown = (row) => row.name || row.email;
  const who = (row) =>
    h(
      'th',
      { scope: 'row', title: admin && row.name ? row.email : null },
      shown(row),
    );
  const codeCell = (row) =>
    admin
      ? [
          h(
            'td',
            {},
            row.code
              ? [
                  h('code', { 'data-code': true }, row.code.code),
                  ' ',
                  t('members.code.until', {
                    date: formatDate(row.code.expires_at),
                  }),
                ]
              : t('common.none'),
          ),
        ]
      : [];
  const iconButton = (action, label, name, onClick, extra = {}) =>
    h(
      'button',
      {
        class: `ds-btn ${action === 'copy-link' ? 'ds-btn--ghost' : 'ds-btn--quiet-danger'} ds-btn--icon-only ds-btn--sm`,
        type: 'button',
        'data-action': action,
        'aria-label': label,
        title: label,
        onClick,
        ...extra,
      },
      icon(name),
    );

  // Copying swaps the icon to a check and says "Copied" so the click visibly did something.
  function copyButton(url) {
    const button = iconButton(
      'copy-link',
      t('members.copy_link'),
      'copy',
      async () => {
        if (!(await ctx.copyText(url))) return;
        button.replaceChildren(icon('check'));
        button.setAttribute('aria-label', t('common.copied'));
        button.title = t('common.copied');
      },
      { 'data-url': url },
    );
    return button;
  }

  function paint() {
    // A member cannot remove the last member (the server refuses with last_member); the operator can.
    const lastOne = !admin && list.members.length === 1;
    members.tbody.replaceChildren(
      ...list.members.map((member) =>
        h(
          'tr',
          { 'data-member': member.user_id },
          who(member),
          h('td', {}, time(ctx, member.created_at)),
          ...codeCell(member),
          h(
            'td',
            { class: 'ds-table__actions' },
            h(
              'div',
              { class: 'row-actions' },
              iconButton(
                'remove-member',
                lastOne ? t('members.last') : t('members.remove'),
                'trash',
                () => openRemove(member),
                { disabled: lastOne },
              ),
            ),
          ),
        ),
      ),
    );
    invites.tbody.replaceChildren(
      ...list.invites.map((invite) =>
        h(
          'tr',
          { 'data-invite': invite.id },
          who(invite),
          h('td', {}, formatDate(invite.expires_at)),
          ...codeCell(invite),
          h(
            'td',
            { class: 'ds-table__actions' },
            h(
              'div',
              { class: 'row-actions' },
              invite.url ? copyButton(invite.url) : null,
              canInvite
                ? iconButton(
                    'revoke-invite',
                    t('members.invite.revoke'),
                    'trash',
                    () => openRevoke(invite),
                  )
                : null,
            ),
          ),
        ),
      ),
    );
    invites.element.hidden = list.invites.length === 0;
    noInvites.hidden = list.invites.length > 0;
  }

  function openRemove(member) {
    openConfirm(ctx, {
      title: t('members.remove.title'),
      body: t('members.remove.body', { name: shown(member) }),
      confirmLabel: t('members.remove'),
      danger: true,
      onConfirm: async () => {
        await ctx.api.delete(
          `${base}/members/${encodeURIComponent(member.user_id)}`,
        );
        // Removing yourself ends your access to this workspace.
        if (!admin && member.user_id === ctx.me?.user?.id) {
          await ctx.navigate('#/');
          return;
        }
        await refresh();
      },
    });
  }

  function openRevoke(invite) {
    openConfirm(ctx, {
      title: t('members.invite.revoke'),
      body: t('members.invite.revoke.body', { name: shown(invite) }),
      confirmLabel: t('members.invite.revoke'),
      danger: true,
      onConfirm: async () => {
        await ctx.api.delete(
          `${base}/invites/${encodeURIComponent(invite.id)}`,
        );
        await refresh();
      },
    });
  }

  // An email and an optional name, posted by `send` as one body; `done` decides what the dialog shows next.
  function emailDialog({ title, hint, submitLabel, send, done }) {
    const input = h('input', {
      class: 'ds-control',
      id: 'member-email-input',
      name: 'email',
      type: 'email',
      autocomplete: 'off',
      required: true,
    });
    const nameInput = h('input', {
      class: 'ds-control',
      id: 'member-name-input',
      name: 'name',
      autocomplete: 'off',
      maxlength: 100,
    });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const submit = h(
      'button',
      { class: 'ds-btn ds-btn--primary ds-btn--md', type: 'submit' },
      submitLabel,
    );
    const form = h(
      'form',
      {
        novalidate: true,
        onSubmit: async (event) => {
          event.preventDefault();
          const email = input.value.trim();
          const name = nameInput.value.trim();
          if (!email) return;
          submit.disabled = true;
          error.replaceChildren();
          let result;
          try {
            result = await send(name ? { email, name } : { email });
          } catch (failure) {
            if (failure?.code === 'unauthorized') return;
            showFormError(ctx, error, failure);
            submit.disabled = false;
            return;
          }
          done(result, opened);
          refresh();
        },
      },
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: input.id },
          t('members.col.email'),
        ),
        input,
        h('p', { class: 'ds-field__hint' }, hint),
      ),
      h(
        'div',
        { class: 'ds-field' },
        h(
          'label',
          { class: 'ds-field__label', for: nameInput.id },
          t('members.col.name'),
        ),
        nameInput,
        h('p', { class: 'ds-field__hint' }, t('members.name.hint')),
      ),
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
        submit,
      ),
    );
    const opened = openDialog(ctx, { title, body: form });
  }

  // The new link is shown once here, to copy into a chat when email is slow or off; it also stays in the invite list.
  const openInvite = () =>
    emailDialog({
      title: t('members.invite'),
      hint: t('members.invite.hint'),
      submitLabel: t('members.invite.send'),
      send: (person) =>
        ctx.api.post(`${base}/invites`, { ...person, lang: ctx.i18n.lang }),
      done: (invite, opened) => {
        opened.dialog
          .querySelector('.ds-modal__body')
          .replaceChildren(
            h('p', {}, t('members.invite.sent', { name: shown(invite) })),
            h(
              'div',
              { class: 'copy-field' },
              h(
                'code',
                { 'data-invite-url': true, title: invite.url },
                invite.url,
              ),
              copyButton(invite.url),
            ),
          );
        opened.foot.replaceChildren(
          h(
            'button',
            {
              class: 'ds-btn ds-btn--primary ds-btn--md',
              type: 'button',
              onClick: () => opened.close(),
            },
            t('common.close'),
          ),
        );
      },
    });

  const openAdd = () =>
    emailDialog({
      title: t('members.add'),
      hint: t('members.add.hint'),
      submitLabel: t('members.add'),
      send: (person) => ctx.api.post(`${base}/members`, person),
      done: (result, opened) => opened.close(),
    });

  paint();
  return h(
    'section',
    {
      'data-section': 'members',
      ...(admin
        ? { 'aria-labelledby': 'members-title' }
        : { 'aria-label': t('members.title') }),
    },
    h(
      'div',
      { class: 'ds-toolbar' },
      h(
        'p',
        { class: 'ds-toolbar__grow' },
        t(admin ? 'members.lead.admin' : 'members.lead'),
      ),
      h(
        'div',
        { class: 'ds-toolbar__end' },
        admin
          ? h(
              'button',
              {
                class: 'ds-btn ds-btn--secondary ds-btn--md',
                type: 'button',
                'data-action': 'add-member',
                onClick: openAdd,
              },
              t('members.add'),
            )
          : null,
        canInvite
          ? h(
              'button',
              {
                class: 'ds-btn ds-btn--primary ds-btn--md',
                type: 'button',
                'data-action': 'invite',
                onClick: openInvite,
              },
              t('members.invite'),
            )
          : null,
      ),
    ),
    notice,
    // Members see this section's name as the page title.
    admin ? h('h2', { id: 'members-title' }, t('members.title')) : null,
    members.element,
    h('h2', {}, t('members.invites.title')),
    invites.element,
    noInvites,
  );
}
