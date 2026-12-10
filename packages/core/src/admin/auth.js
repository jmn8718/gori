// Who is calling the admin API? One function resolves a request to an admin principal (or null); everything else
// (routes, service, audit) only ever sees the principal. Per-user accounts later add a second resolver returning the
// same shape with the person's id as `actor`, and nothing else changes.
// Web Crypto only, so the Worker can import it.
const encoder = new TextEncoder();
const digest = async (value) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));

// Compares two equal-length digests without stopping at the first difference.
function sameDigest(a, b) {
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

// Whether two secrets are equal, compared as equal-length digests. The admin key and the operator key both use it.
export async function sameSecret(given, expected) {
  return sameDigest(...(await Promise.all([digest(given), digest(expected)])));
}

// Today: the bearer token equals GORI_ADMIN_KEY. Compared as equal-length digests in constant time.
export async function resolveAdminPrincipal(request, env) {
  const key = env.GORI_ADMIN_KEY;
  if (!key) return null;
  const match = /^Bearer (\S+)$/.exec(
    request.headers.get('authorization') ?? '',
  );
  if (!match) return null;
  if (!(await sameSecret(match[1], key))) return null;
  return { kind: 'admin', actor: 'admin-key', role: 'owner' };
}

// Startup check. Messages name the variable, never its value.
export function checkAdminConfig(env) {
  const key = env.GORI_ADMIN_KEY;
  if (!key) return;
  if (/\s/.test(key))
    throw new Error(
      'GORI_ADMIN_KEY must not contain whitespace (it could never match a bearer token)',
    );
  if (key.length < 32)
    throw new Error(
      'GORI_ADMIN_KEY must be at least 32 characters (generate one with: openssl rand -hex 32)',
    );
  if (env.GORI_API_KEY && key === env.GORI_API_KEY)
    throw new Error('GORI_ADMIN_KEY must differ from GORI_API_KEY');
  if (/^gori_[a-f0-9]{64}$/.test(key))
    throw new Error(
      'GORI_ADMIN_KEY must not look like a workspace API key (gori_ followed by 64 hex characters)',
    );
}
