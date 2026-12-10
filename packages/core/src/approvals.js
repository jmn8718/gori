import { accessOf } from './idempotency.js';
import { oauthProviders } from './oauth/providers.js';
import { integrations } from './integrations.js';
import { minuteOf, retryAfterSeconds } from './rate.js';
import { emitApprovalEvent } from './webhooks.js';

export const APPROVAL_TTL_MS = 15 * 60 * 1000;

// GORI_APPROVAL_DEFAULT: 'required' or 'none'; anything else (including empty) is unset.
export const instanceApprovalDefault = (env) =>
  ['required', 'none'].includes(env?.GORI_APPROVAL_DEFAULT)
    ? env.GORI_APPROVAL_DEFAULT
    : undefined;

// Reads and custom tools never wait for approval; a built-in write follows the workspace's policy for the tool, the workspace default ('*'),
// the instance default, then its catalog default, else needs approval.
export const approvalOf = (tool, policies = {}, instanceDefault = undefined) =>
  tool.server || accessOf(tool) !== 'write'
    ? 'none'
    : (policies[tool.id] ??
      policies['*'] ??
      instanceDefault ??
      tool.approval ??
      'required');

// Who approves a held write: 'owner' re-authenticates through the connection's provider, which must have a forced re-login (reauthParams)
// or an account-picker (approvalParams) sign-in (#21); 'members' decide on the dashboard for a tool on a workspace's saved key (#77). null: nobody can.
export const approverOf = (tool) => {
  if (tool.server) return null;
  if (tool.connection) {
    const provider = oauthProviders[tool.connection.provider];
    return provider?.reauthParams || provider?.approvalParams ? 'owner' : null;
  }
  return ['platform_key', 'own_key_only'].includes(
    integrations[tool.provider]?.kind,
  )
    ? 'members'
    : null;
};
export const approvable = (tool) => approverOf(tool) !== null;

// A pending row past its expiry reads as expired without waiting for a sweep.
export const approvalBody = (row, now = Date.now()) => ({
  approval_id: row.id,
  status:
    row.status === 'pending' && new Date(row.expiresAt).getTime() < now
      ? 'expired'
      : row.status,
  tool_id: row.toolId,
  approver: row.approver ?? 'owner',
  expires_at: row.expiresAt,
  ...(row.executionId ? { execution_id: row.executionId } : {}),
  ...(row.errorCode ? { error: row.errorCode } : {}),
});

// Reads one approval for the polling routes (HTTP and MCP): the workspace's, and the end user's who asked. A poll costs a rate-limit unit, never quota.
// A pending row past its expiry is settled here.
// Returns { body } or { status, error, retryAfter? }.
export async function pollApproval({
  store,
  workspaceId,
  userId,
  approvalId,
  rateLimit,
}) {
  if (rateLimit) {
    const now = new Date();
    if (
      !(await rateLimit.reserve('gori.get_approval', minuteOf(now), 60)).allowed
    )
      return {
        status: 429,
        error: 'rate_limited',
        retryAfter: retryAfterSeconds(now),
      };
  }
  const row = await store.getApproval(workspaceId, approvalId);
  if (!row || row.userId !== userId)
    return { status: 404, error: 'approval_not_found' };
  const body = approvalBody(row);
  await expireIfDue(store, row);
  return { body };
}

// Settles a pending row past its expiry as expired (the compare-and-set makes one caller write the audit event and the approval.expired webhook).
// Returns the status it reads as. Called lazily by the routes that read an approval and by the background sweep.
export async function expireIfDue(
  store,
  row,
  { now = Date.now(), log = console.error } = {},
) {
  const { status } = approvalBody(row, now);
  if (
    row.status === 'pending' &&
    status === 'expired' &&
    (await store.settleApproval(row.workspaceId, row.id, {
      from: 'pending',
      to: 'expired',
    }))
  ) {
    await store.recordAuditEvent({
      workspaceId: row.workspaceId,
      action: 'approval.expired',
      targetId: row.id,
      actor: 'system',
      details: { approval_id: row.id, tool_id: row.toolId },
    });
    await emitApprovalEvent(store, row.workspaceId, row.id, log);
  }
  return status;
}
