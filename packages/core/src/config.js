// Startup checks shared by the Node server and the Worker. Messages name the variable, never its value.
import { parseMonthlyLimit } from './quota.js';
import { redirectUri } from './oauth/flow.js';
import { instanceApprovalDefault } from './approvals.js';
import { RATE_PROVIDERS, parseRateLimits } from './rate.js';

export { checkAdminConfig } from './admin/auth.js';

// The operator key has no Gori rate limit, so it must not be guessable.
export function checkApiKeyConfig(env) {
  if (env.GORI_API_KEY && env.GORI_API_KEY.length < 32)
    throw new Error(
      'GORI_API_KEY must be at least 32 characters (generate one with: openssl rand -hex 32)',
    );
}

export function checkQuotaConfig(env) {
  try {
    parseMonthlyLimit(env.GORI_DEFAULT_MONTHLY_CALLS);
  } catch {
    throw new Error(
      'GORI_DEFAULT_MONTHLY_CALLS must be an integer from 0 to 2147483647',
    );
  }
}

export function checkRateLimitConfig(env) {
  try {
    parseRateLimits(env.GORI_RATE_LIMITS);
  } catch {
    throw new Error(
      `GORI_RATE_LIMITS must be a comma-separated list of provider:limit (providers: ${RATE_PROVIDERS.join(', ')}; limits 0 to 2147483647)`,
    );
  }
}

export function checkApprovalConfig(env) {
  if (env.GORI_APPROVAL_DEFAULT && !instanceApprovalDefault(env))
    throw new Error('GORI_APPROVAL_DEFAULT must be required or none');
}

export function checkPublicUrl(env) {
  if (env.GORI_PUBLIC_URL && !redirectUri(env))
    throw new Error('GORI_PUBLIC_URL must be an http(s) URL without a path');
}

export const isDevelopment = (env) => env.GORI_ENV === 'development';

// A bare address or `Name <address>`; no control characters, so the value cannot inject a header.
const SENDER_ADDRESS = '[^\\s@<>",;]+@[^\\s@<>",;]+\\.[^\\s@<>",;]+';
const SENDER = new RegExp(
  `^(?:${SENDER_ADDRESS}|[^<>\\p{Cc}]+ <${SENDER_ADDRESS}>)$`,
  'u',
);

export function checkEmailConfig(env) {
  if (
    env.GORI_ENV !== undefined &&
    env.GORI_ENV !== '' &&
    !['development', 'production'].includes(env.GORI_ENV)
  )
    throw new Error('GORI_ENV must be development or production');
  const provider = env.GORI_EMAIL_PROVIDER;
  if (!provider) return;
  if (!['resend', 'mailpit'].includes(provider))
    throw new Error('GORI_EMAIL_PROVIDER must be resend or mailpit');
  if (provider === 'resend' && !env.RESEND_API_KEY)
    throw new Error(
      'RESEND_API_KEY is required when GORI_EMAIL_PROVIDER is resend',
    );
  if (!env.GORI_EMAIL_FROM)
    throw new Error(
      'GORI_EMAIL_FROM is required when GORI_EMAIL_PROVIDER is set',
    );
  if (/\p{Cc}/u.test(env.GORI_EMAIL_FROM) || !SENDER.test(env.GORI_EMAIL_FROM))
    throw new Error(
      'GORI_EMAIL_FROM must be an address (gori@example.com) or a name and address (Gori <gori@example.com>)',
    );
}

const RETENTION_ERROR =
  'GORI_RETENTION_DAYS must be a whole number of days from 1 to 36500';

// Off (null) unless set: self-hosted installs keep every record unless their operator opts in.
// The name the admin dashboard shows (sidebar and tab title), for deployments under another name.
export const platformName = (env) => env.GORI_PLATFORM_NAME?.trim() || 'Gori';

export function checkPlatformName(env) {
  const name = platformName(env);
  if (name.length > 40 || /[\p{Cc}]/u.test(name))
    throw new Error(
      'GORI_PLATFORM_NAME must be at most 40 characters with no control characters',
    );
}

export function parseRetentionDays(value) {
  if (value === undefined || value === '') return null;
  const days = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(days >= 1 && days <= 36500)) throw new Error(RETENTION_ERROR);
  return days;
}

export function checkRetentionConfig(env) {
  parseRetentionDays(env.GORI_RETENTION_DAYS);
}

// Provider keys used to come from these variables; they now live only in storage (admin dashboard). Names only, never values.
const LEGACY_CREDENTIAL_VARIABLES = [
  'NAVER_CLIENT_ID',
  'NAVER_CLIENT_SECRET',
  'KAKAO_REST_API_KEY',
  'OPENDART_API_KEY',
];
export const legacyCredentialVariables = (env) =>
  LEGACY_CREDENTIAL_VARIABLES.filter((name) => env[name]);
