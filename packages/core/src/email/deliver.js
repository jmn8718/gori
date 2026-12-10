import { isDevelopment } from '../config.js';
import { inviteMessage } from './messages.js';

// Emails an invite's link after the response (waitUntil, or fire-and-forget); in development with no mailer the link is logged. Returns the invite.
// Every step, the workspace read included, runs in the background: the invite already exists, so the caller always gets its link.
// `compose` (optional) builds another kind of invite message; the default is the workspace invite.
export function deliverInvite({
  env,
  store,
  mailer,
  log,
  waitUntil = () => {},
  invite,
  workspaceId,
  lang,
  compose,
}) {
  const message =
    compose ??
    (async () =>
      inviteMessage({
        url: invite.url,
        workspaceName: (await store.getWorkspace(workspaceId)).name,
        name: invite.name,
        lang,
      }));
  const deliver = async () => {
    if (mailer.enabled) {
      await mailer.send({ to: invite.email, ...(await message()) });
    } else if (isDevelopment(env))
      log(`invite_link email=${invite.email} url=${invite.url}`);
  };
  waitUntil(
    deliver().catch((error) =>
      log(`invite_email_failed error=${error?.name ?? 'Error'}`),
    ),
  );
  return invite;
}
