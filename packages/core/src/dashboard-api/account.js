// Member account routes: emailed-code sign-in, verify, sign-out, me and its name, reading and accepting an invite, and sending one.
// Each takes the route context from http.js and returns data or a Response; failures are AdminErrors.
import { AdminError } from '../admin/errors.js';
import { parseEmail, parseUserName } from '../admin/input.js';
import { isDevelopment } from '../config.js';
import { deliverInvite } from '../email/deliver.js';
import { signInCodeMessage } from '../email/messages.js';
import { sessionCookie, sessionToken } from './auth.js';
import { addingMember, letsSignIn, memberAccount } from '../plugins.js';

const SIGN_IN_WINDOW = 15 * 60 * 1000;
const SIGN_IN_LIMIT = 5;
const SIGN_IN_DAILY_LIMIT = 20;
const SIGN_IN_ADDRESS_LIMIT = 20;

const json = (data, status, headers) =>
  Response.json(data, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });

// Sends a code only to a member of some workspace, an email with an open invite, or one a plugin lets in (plugins.js `signIn`), at
// most 5 requests per 15 minutes and 20 per (UTC) day per email, and 20 per 15 minutes per client address (counted first, for every
// request, under the key `ip:<address>`). While an email's code is still live no new one is sent, so a stranger cannot replace it
// or burn the email's limits. Unknown emails write nothing but the address count.
async function sendSignInCode(
  { env, store, mailer, log, clientAddress },
  email,
  lang,
) {
  const quarter = new Date(
    Math.floor(Date.now() / SIGN_IN_WINDOW) * SIGN_IN_WINDOW,
  ).toISOString();
  if (
    clientAddress &&
    (await store.noteSignInRequest(`ip:${clientAddress}`, quarter)) >
      SIGN_IN_ADDRESS_LIMIT
  )
    return;
  const user = await store.findUser(email);
  const member = user && (await store.listUserWorkspaces(user.id)).length > 0;
  if (
    !member &&
    !(await store.hasOpenInvite(email)) &&
    !(await letsSignIn(email, store))
  )
    return;
  if (await store.currentSignInCode(email)) return;
  const recent = await store.noteSignInRequest(email, quarter);
  const today = await store.noteSignInRequest(
    email,
    new Date().toISOString().slice(0, 10),
  );
  if (recent > SIGN_IN_LIMIT || today > SIGN_IN_DAILY_LIMIT) return;
  const created = await store.createSignInCodeIfNone(email);
  if (!created) return;
  const { code } = created;
  if (mailer.enabled) {
    // A code nobody received must not block the next request for its lifetime.
    const sent = await mailer
      .send({ to: email, ...signInCodeMessage({ code, lang }) })
      .catch(() => false);
    if (!sent) await store.discardSignInCode(email, code);
  } else if (isDevelopment(env))
    log(`sign_in_code email=${email} code=${code}`);
}

export function requestSignIn(context) {
  const email = parseEmail(context.body?.email);
  // All work after validation runs after the response, so its timing says nothing about whether the email is known.
  context.waitUntil(
    sendSignInCode(context, email, context.body?.lang).catch((error) =>
      context.log(`sign_in_failed error=${error?.name ?? 'Error'}`),
    ),
  );
  return json({ sent: true }, 202);
}

export async function verifySignIn({ env, store, body }) {
  const email = parseEmail(body?.email);
  if (!(await store.verifySignInCode(email, body?.code)))
    throw new AdminError('invalid_code');
  const { user, token } = await store.signIn(email);
  return json({ user, ...(await memberAccount(user, store)) }, 200, {
    'set-cookie': sessionCookie(token, env),
  });
}

export async function signOut({ env, store, request }) {
  await store.deleteSession(sessionToken(request, env));
  return new Response(null, {
    status: 204,
    headers: {
      'cache-control': 'no-store',
      'set-cookie': sessionCookie('', env, { clear: true }),
    },
  });
}

// A plugin may add fields and workspaces (plugins.js `me`).
export async function me({ store, principal }) {
  const user = {
    id: principal.userId,
    email: principal.email,
    name: principal.name,
  };
  return { user, ...(await memberAccount(user, store)) };
}

// Sets (or, with null or '', clears) the signed-in user's display name. Audited as the user.
export async function updateMe({ createAudit, principal, body }) {
  return createAudit(principal.actor).setUserName(
    principal.userId,
    parseUserName(body?.name),
  );
}

// An open invite for the signed-in email. Expired, revoked, used and unknown tokens look the same.
async function openInvite(store, principal, token) {
  const invite = await store.findInvite(token);
  if (!invite) throw new AdminError('invite_not_found');
  if (invite.email !== principal.email)
    throw new AdminError('invite_email_mismatch');
  return invite;
}

export async function readInvite({ store, principal, params }) {
  const invite = await openInvite(store, principal, params.token);
  return {
    workspace: { id: invite.workspace_id, name: invite.workspace_name },
    email: invite.email,
  };
}

export async function acceptInvite({ store, createAudit, principal, params }) {
  const invite = await openInvite(store, principal, params.token);
  // Audited as the user; the token never reaches the audit event.
  const audited = createAudit(principal.actor);
  await addingMember(
    {
      workspaceId: invite.workspace_id,
      email: principal.email,
      name: principal.name,
      actor: principal.actor,
    },
    store,
  );
  if (!(await audited.acceptInvite(params.token, principal.userId)))
    throw new AdminError('invite_not_found');
  return {
    workspace: { id: invite.workspace_id, name: invite.workspace_name },
  };
}

// Creates the invite, then emails its link after the response; in development with no email provider the link is logged instead.
export async function sendInvite({
  principal,
  params,
  body,
  service,
  ...context
}) {
  return deliverInvite({
    ...context,
    invite: await service.createInvite(principal, params.id, body),
    workspaceId: params.id,
    lang: body?.lang,
  });
}
