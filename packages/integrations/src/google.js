// Google's OAuth provider, shared by Gmail and YouTube (both name it as their `oauth`, so core keeps one app and one set of
// connections for both), and the one request helper their tools use.
const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
const YOUTUBE_READONLY = 'https://www.googleapis.com/auth/youtube.readonly';

export const google = {
  id: 'google',
  title: 'Google',
  name: { en: 'Google', ko: '구글' },
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  userinfoUrl: 'https://openid.connect.googleapis.com/v1/userinfo',
  allowedScopes: [
    'openid',
    'email',
    GMAIL_READONLY,
    ...['send', 'compose', 'modify', 'labels'].map(
      (name) => `https://www.googleapis.com/auth/gmail.${name}`,
    ),
    YOUTUBE_READONLY,
    'https://www.googleapis.com/auth/youtube.force-ssl',
  ],
  // Without these Google issues no refresh token.
  authParams: { access_type: 'offline', prompt: 'consent' },
  // Google documents no way to force a fresh login: an approval sign-in makes the person pick the account.
  approvalParams: { prompt: 'select_account' },
};

// One request to a Google API with a connection's access token. Returns { body } or { failure }, a finished tool result.
// Provider bodies are never forwarded: a 403 body is read only to tell a quota refusal from any other one.
const QUOTA_REASONS = new Set([
  'quotaExceeded',
  'rateLimitExceeded',
  'dailyLimitExceeded',
  'userRateLimitExceeded',
]);

export async function googleCall(
  url,
  token,
  fetcher,
  {
    notFound = false,
    method = 'GET',
    json,
    limitError = 'provider_rate_limited',
  } = {},
) {
  let response;
  try {
    response = await fetcher(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return {
      failure: {
        status: 502,
        error: 'provider_unavailable',
        providerAttempts: 1,
      },
    };
  }
  if (response.status === 401)
    return {
      failure: {
        status: 409,
        error: 'connection_expired',
        providerAttempts: 1,
      },
    };
  if (notFound && response.status === 404)
    return { failure: { status: 404, error: 'no_data', providerAttempts: 1 } };
  if (response.status === 403) {
    const reasons = await response.json().then(
      (body) => body?.error?.errors?.map((entry) => entry?.reason) ?? [],
      () => [],
    );
    const limited = reasons.some((reason) => QUOTA_REASONS.has(reason));
    return {
      failure: {
        status: limited ? 429 : 502,
        error: limited ? limitError : 'provider_error',
        providerAttempts: 1,
      },
    };
  }
  if (response.status === 429)
    return { failure: { status: 429, error: limitError, providerAttempts: 1 } };
  if (!response.ok)
    return {
      failure: { status: 502, error: 'provider_error', providerAttempts: 1 },
    };
  if (response.status === 204) return { body: {} };
  try {
    return { body: await response.json() };
  } catch {
    return {
      failure: { status: 502, error: 'provider_error', providerAttempts: 1 },
    };
  }
}
