// Who is calling the member dashboard API? The session cookie, looked up (by hash, inside the store) as a session.
// Web APIs only, so the Worker can import it.
const isHttps = (env) => new URL(env.GORI_PUBLIC_URL).protocol === 'https:';

// On https the __Host- prefix makes the browser refuse a cookie with a Domain, another Path or no Secure, so a sibling
// subdomain cannot plant one. Plain http (local development) cannot use the prefix.
const cookieName = (env) =>
  isHttps(env) ? '__Host-gori_session' : 'gori_session';

// The session token, or null when the cookie is missing or sent more than once (a planted duplicate is not guessed between).
export function sessionToken(request, env) {
  const name = cookieName(env);
  const values = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim().split('='))
    .filter(([key]) => key === name)
    .map(([, ...value]) => value.join('='));
  return values.length === 1 ? values[0] : null;
}

export async function resolveMemberPrincipal(request, store, env) {
  const token = sessionToken(request, env);
  const session = token ? await store.getSession(token) : null;
  if (!session) return null;
  return {
    kind: 'member',
    actor: `user:${session.user.id}`,
    userId: session.user.id,
    email: session.user.email,
    name: session.user.name,
  };
}

// Max-Age matches the 30-day absolute limit; the server still enforces the idle and absolute limits.
export function sessionCookie(token, env, { clear = false } = {}) {
  const secure = isHttps(env) ? '; Secure' : '';
  return clear
    ? `${cookieName(env)}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`
    : `${cookieName(env)}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`;
}
