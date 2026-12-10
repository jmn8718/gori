// Monthly call quota helpers: pure functions, no storage. The period is the UTC calendar month, 'YYYY-MM'.
export const periodOf = (date = new Date()) => date.toISOString().slice(0, 7);

export function nextPeriodStart(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

// The largest allowance accepted: the PostgreSQL integer maximum, so a stored or bound value can never overflow.
export const MAX_MONTHLY_LIMIT = 2147483647;

// An empty value means "no limit" (null). Anything else must be a non-negative integer or a string of digits.
export function parseMonthlyLimit(value) {
  if (value === undefined || value === null || value === '') return null;
  const number =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0 || number > MAX_MONTHLY_LIMIT)
    throw new RangeError('monthly limit must be a non-negative integer');
  return number;
}

// The workspace's own limit wins, then GORI_DEFAULT_MONTHLY_CALLS, then no limit.
export function effectiveLimit(workspaceLimit, env = {}) {
  if (workspaceLimit !== null && workspaceLimit !== undefined)
    return { limit: workspaceLimit, source: 'workspace' };
  const limit = parseMonthlyLimit(env.GORI_DEFAULT_MONTHLY_CALLS);
  return limit === null
    ? { limit: null, source: null }
    : { limit, source: 'env' };
}
