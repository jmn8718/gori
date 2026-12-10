import { h } from '../dom.js';
import { buildHash } from '../router.js';
import { isAbortOrAuth, errorParts } from './common.js';

// An invite link: which workspace, for which email, and Accept. The app mounts it alone in a card like sign-in, with no
// dashboard around it; accepting opens that workspace in the dashboard. Errors show the sentence, not the code.
// An invite for another email can only be accepted after signing in as that email, so that case offers Sign out; like
// every sign-out it returns to the home page, so the invite link is opened again after signing in.
export const renderInvite = (ctx, route) =>
  renderInviteOf(ctx, route, {
    path: `invites/${encodeURIComponent(route.params.token)}`,
    lead: (invite) =>
      ctx.i18n.t('invite.lead', {
        workspace: invite.workspace.name,
        email: invite.email,
      }),
    // The account menu lists the member's workspaces from ctx.me, shared with the app.
    done: async (result) => {
      if (
        ctx.me &&
        !ctx.me.workspaces.some(
          (workspace) => workspace.id === result.workspace.id,
        )
      )
        ctx.me.workspaces.push(result.workspace);
      await ctx.navigate(buildHash('workspace', { id: result.workspace.id }));
    },
  });

// The invite card; a plugin's invite (another kind) passes its own `path`, `lead` and `done`.
export async function renderInviteOf(ctx, route, { path, lead, done }) {
  const { t } = ctx.i18n;
  ctx.setTitle(t('invite.title'));
  let invite;
  try {
    invite = await ctx.api.get(path, { signal: ctx.signal });
  } catch (failure) {
    if (isAbortOrAuth(failure)) throw failure;
    const mismatch = failure?.code === 'invite_email_mismatch';
    return h(
      'div',
      { 'data-section': 'invite' },
      h(
        'p',
        { class: 'signin__error', role: 'alert' },
        errorParts(ctx, failure).message,
      ),
      mismatch
        ? h(
            'p',
            {},
            t('invite.signed_in_as', {
              name: ctx.me?.user?.name || ctx.me?.user?.email || '',
            }),
          )
        : null,
      mismatch
        ? h(
            'button',
            {
              class: 'ds-btn ds-btn--secondary ds-btn--md signin__submit',
              type: 'button',
              'data-action': 'invite-signout',
              onClick: () => ctx.signOut(),
            },
            t('signout'),
          )
        : null,
    );
  }
  const error = h('p', { class: 'signin__error', role: 'alert' });
  const accept = h(
    'button',
    {
      class: 'ds-btn ds-btn--primary ds-btn--md signin__submit',
      type: 'button',
      'data-action': 'accept-invite',
      onClick: async () => {
        accept.disabled = true;
        error.replaceChildren();
        let result;
        try {
          result = await ctx.api.post(`${path}/accept`, {});
        } catch (failure) {
          if (failure?.code === 'unauthorized') return;
          error.textContent = errorParts(ctx, failure).message;
          accept.disabled = false;
          return;
        }
        await done(result);
      },
    },
    t('invite.accept'),
  );
  return h(
    'div',
    { 'data-section': 'invite' },
    h('p', {}, lead(invite)),
    accept,
    error,
  );
}
