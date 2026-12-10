import { tools, executeTool } from './tools.js';
import { periodOf, nextPeriodStart } from './quota.js';
import { runnerOf } from './catalog.js';
import { allowsTool } from './scope.js';
import { minuteOf, retryAfterSeconds } from './rate.js';
import { parseCustomInput } from './custom-mcp.js';
import {
  accessOf,
  requiresKey,
  parseIdempotencyKey,
  fingerprintOf,
} from './idempotency.js';
import {
  approvalOf,
  approvable,
  approverOf,
  approvalBody,
} from './approvals.js';

// A built-in connected tool's input as { input, connection }, or null when invalid: `connection` (which account) is split off and
// checked here, the rest goes to the tool's own parse.
function parseConnected(toolId, input) {
  const runner = runnerOf(toolId);
  if (
    !runner ||
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input)
  )
    return null;
  const { connection, ...rest } = input;
  if (
    connection !== undefined &&
    (typeof connection !== 'string' ||
      !connection.trim() ||
      connection.length > 100)
  )
    return null;
  const parsed = runner.parse(rest);
  return parsed ? { input: parsed, connection: connection?.trim() } : null;
}

// Runs one tool call for a principal and records one usage event, whatever the channel ('http' or 'mcp').
// `failure` ({ status, error }) is a request already known to be bad (oversized or invalid body): nothing is executed, but it is still recorded.
// `quota` ({ limit, reserve(period, limit) -> { allowed, used }, release(period) }) is optional: when given, a unit is reserved before
// the call and given back unless the call succeeds; a refused call returns 429 quota_exceeded without executing anything.
// A failing reserve rejects (fails closed). The result carries `providerAttempts`, `quota`, `connectionId` and `executionId`; callers must not return them as provider data.
// `connections` ({ resolve({ provider, integration, scope, name }) -> { ok, ... } }) serves tools that need an OAuth connection: the input is validated and the connection
// resolved before quota is reserved, so a call refused for either reason costs nothing. A principal without `connections` cannot use those tools.
// `rateLimit` ({ limits: { [provider]: n }, reserve(provider, minute, limit) -> { allowed } }) is optional: a unit is taken after the scope and
// connection checks and before quota, and never given back (failed calls count too). A refused call is 429 rate_limited with `retryAfter` seconds.
// `custom` ({ tools, call(tool, input) }, see custom-mcp.js) adds the workspace's own MCP server tools. They need no integration grant (the
// workspace added them itself) and have no per-minute limit, but count toward quota like any call.
// `idempotencyKey` is the raw key the client sent (header or MCP argument). A malformed one is 400 invalid_input; a built-in write
// tool without one is 400 idempotency_key_required. Read tools ignore a well-formed key. Only a `workspace` principal may call write tools.
// `idempotency` ({ get(key), claim({ key, fingerprint, toolId }), finish(key, outcome), release(key) }, bound to the workspace) serves
// write tools called with a key: a stored row is looked up before the rate limit (a finished row with the same fingerprint is a replay
// that runs nothing and takes no unit; another fingerprint is 422 idempotency_key_reused; an unfinished row is 409 idempotency_in_progress),
// and the key is claimed after quota. A call that sent no provider request releases the key; one that did finishes it with its outcome,
// failures included, and a throw after a request keeps the claim unfinished. A replay returns `replayed: true` and the first `executionId`.
// `approvals` ({ policies() -> Promise<{ toolId: approval }>, create({ toolId, connectionId, input, idempotencyKey, fingerprint, approver }) -> { id, token, expiresAt } | null, get(id) -> row | null },
// bound to the workspace, user and API key) holds a write whose approval is 'required' (approvals.js): after the key is claimed, an approval is
// created instead of calling the provider, the quota unit goes back (the rate-limit unit stays spent), the key is finished with
// { httpStatus: 202, approvalId }, no execution is recorded, and the result is { status: 202, pending: { approvalId, token, expiresAt, approver } }.
// A null create is 409 connection_not_approvable (key and quota released). Without `approvals`, a write the catalog marks 'required' is
// refused with that code rather than run. A replayed key that points at an approval answers { status: 202 while pending else 200,
// replayed: true, approval: row } from approvals.get.
// `approved` ({ approvalId, accountRef, connectionId }) runs an approved write: no approval branch, no idempotency use at all and no rate-limit
// unit, but scope, integration access, input, connection and quota are checked again, and a connection whose account_ref is no longer
// `accountRef` (an owner's approval), or a saved key other than `connectionId` (members', #77), is 409 connection_not_approvable. It records and audits as an ordinary write.
// `audit(event)` records { action: 'tool.write', targetId, details } after every write that reached the provider, and
// { action: 'approval.requested', targetId: approvalId, details } when a write is held; best effort.
// `catalog` replaces the built-in tool list, for tests only.
export async function runTool({
  principal,
  toolId,
  input: rawInput,
  channel,
  client = null,
  fetcher = fetch,
  log = console.error,
  recordExecution,
  failure,
  quota,
  connections,
  rateLimit,
  custom,
  idempotencyKey,
  idempotency,
  approvals,
  approved,
  audit,
  catalog: builtIns = tools,
}) {
  const catalog = custom ? [...builtIns, ...custom.tools] : builtIns;
  // Names outside the catalog are recorded as 'unknown' so a client cannot write arbitrary text into usage records.
  const recordedId = catalog.some((tool) => tool.id === toolId)
    ? toolId
    : 'unknown';
  const startedAt = new Date().toISOString();
  const clock = performance.now();
  const period = periodOf();
  let usage;
  let refused = false;
  const known = recordedId === toolId && toolId !== 'unknown';
  const tool = known ? catalog.find((entry) => entry.id === toolId) : undefined;
  let refusal;
  let connectionId;
  let connected; // { accessToken, input } for a connection-backed tool that is ready to run
  const write = tool !== undefined && accessOf(tool) === 'write';
  // Without `approvals` only an explicit catalog 'required' counts (the catalog test makes every write declare one).
  const needsApproval =
    write &&
    !approved &&
    (approvals
      ? approvalOf(tool, await approvals.policies(), approvals.instanceDefault)
      : tool.approval) === 'required';
  let accountRef;
  // A field Gori added to a custom tool's schema is never forwarded to a remote server that did not declare it.
  let input = rawInput;
  if (
    tool?.server &&
    tool.idempotencyInput &&
    input &&
    typeof input === 'object' &&
    !Array.isArray(input)
  ) {
    input = { ...rawInput };
    delete input.idempotency_key;
  }
  const { key, error: keyError } = parseIdempotencyKey(idempotencyKey);
  // The operator key has no workspace to keep idempotency keys in.
  if (write && !failure && principal.kind !== 'workspace')
    refusal = { status: 403, error: 'tool_not_allowed', providerAttempts: 0 };
  // A key's scope is checked first: a tool it may not call costs nothing and resolves no connection.
  if (known && !failure && !allowsTool(principal.scope, toolId))
    refusal = { status: 403, error: 'tool_not_allowed', providerAttempts: 0 };
  // Then integration access: fails closed when the principal carries no allowed set.
  if (
    known &&
    !failure &&
    !refusal &&
    !principal.integrations?.has(tool.provider)
  )
    refusal = {
      status: 403,
      error: 'integration_not_enabled',
      providerAttempts: 0,
    };
  if (known && !failure && !refusal && keyError)
    refusal = { status: 400, error: 'invalid_input', providerAttempts: 0 };
  if (known && !failure && !refusal && !key && !approved && requiresKey(tool))
    refusal = {
      status: 400,
      error: 'idempotency_key_required',
      providerAttempts: 0,
    };
  // A held write must be approvable later; one that never could be is refused before it costs anything.
  if (
    needsApproval &&
    !failure &&
    !refusal &&
    (!approvals || !approvable(tool))
  )
    refusal = {
      status: 409,
      error: 'connection_not_approvable',
      providerAttempts: 0,
    };
  if (tool?.connection && !failure && !refusal) {
    const parsed = !connections
      ? null
      : tool.server
        ? parseCustomInput(tool, input)
        : parseConnected(toolId, input);
    if (!connections)
      refusal = {
        status: 403,
        error: 'provider_not_connected',
        providerAttempts: 0,
      };
    else if (!parsed)
      refusal = { status: 400, error: 'invalid_input', providerAttempts: 0 };
    else {
      const found = await connections.resolve({
        provider: tool.connection.provider,
        integration: tool.provider,
        scope: tool.connection.scope,
        name: parsed.connection,
      });
      if (!found.ok)
        refusal = {
          status: found.status,
          error: found.error,
          ...(found.connections ? { connections: found.connections } : {}),
          providerAttempts: 0,
        };
      else {
        connectionId = found.connectionId;
        accountRef = found.accountRef;
        connected = { accessToken: found.accessToken, input: parsed.input };
      }
    }
  }
  // A write members approve (#77) acts on a saved key, not an OAuth account: holding pins the key the call resolves to, and the approved run
  // must resolve to that same key. A key that cannot be resolved is refused the way an ordinary run would be.
  const byMembers = write && approverOf(tool) === 'members';
  if (byMembers && (needsApproval || approved) && !failure && !refusal) {
    const name =
      input && typeof input === 'object' && !Array.isArray(input)
        ? input.connection
        : undefined;
    const ref =
      name === undefined ||
      (typeof name === 'string' && name.trim() && name.length <= 100)
        ? await principal.credentials?.ref?.(tool.provider, name?.trim())
        : { invalid: true };
    if (ref?.invalid)
      refusal = { status: 400, error: 'invalid_input', providerAttempts: 0 };
    // An approved run whose pinned key is gone, renamed or no longer chosen runs nothing: the members approved that key only.
    else if (approved && (!ref || ref.error))
      refusal = {
        status: 409,
        error: 'connection_not_approvable',
        providerAttempts: 0,
      };
    else if (!ref)
      refusal = {
        ...(principal.credentials?.missing ?? {
          status: 403,
          error: 'provider_not_connected',
        }),
        providerAttempts: 0,
      };
    else if (ref.error === 'connection_not_found')
      refusal = {
        status: 404,
        error: 'connection_not_found',
        providerAttempts: 0,
      };
    else if (ref.error)
      refusal = {
        status: 409,
        error: ref.error,
        ...(ref.connections ? { connections: ref.connections } : {}),
        providerAttempts: 0,
      };
    else connectionId = ref.id;
  }
  // An approved write runs only on the account its owner signed in as, or on the saved key the members approved.
  const sameAccount = byMembers
    ? connectionId !== undefined && connectionId === approved?.connectionId
    : accountRef && accountRef === approved?.accountRef;
  if (approved && !failure && !refusal && !sameAccount)
    refusal = {
      status: 409,
      error: 'connection_not_approvable',
      providerAttempts: 0,
    };
  // A key already used answers from its row: a null row is a claim that vanished mid-race, so it is still in progress.
  const keyed = write && key !== undefined && !approved && !failure && !refusal;
  const fingerprint = keyed ? await fingerprintOf(toolId, input) : undefined;
  let replayOf; // the first call's execution id
  let replayed = false;
  const answerFrom = async (row) => {
    if (row?.fingerprint !== undefined && row.fingerprint !== fingerprint)
      return {
        status: 422,
        error: 'idempotency_key_reused',
        providerAttempts: 0,
      };
    if (!row || row.finishedAt == null)
      return {
        status: 409,
        error: 'idempotency_in_progress',
        providerAttempts: 0,
      };
    replayed = true;
    if (row.approvalId) {
      // A held write answers its approval's current state; its execution id exists once the approved run happened.
      const approval = await approvals?.get(row.approvalId);
      if (!approval)
        return {
          status: 404,
          error: 'approval_not_found',
          providerAttempts: 0,
        };
      replayOf = approval.executionId ?? undefined;
      return {
        status: approvalBody(approval).status === 'pending' ? 202 : 200,
        replayed: true,
        approval,
        providerAttempts: 0,
      };
    }
    replayOf = row.executionId;
    return {
      status: row.httpStatus,
      ...(row.errorCode ? { error: row.errorCode } : {}),
      replayed: true,
      providerAttempts: 0,
    };
  };
  if (keyed) {
    const row = await idempotency.get(key);
    if (row) refusal = await answerFrom(row);
  }
  const limit = rateLimit?.limits[tool?.provider];
  if (limit > 0 && !approved && !failure && known && !refusal) {
    const now = new Date();
    const { allowed } = await rateLimit.reserve(
      tool.provider,
      minuteOf(now),
      limit,
    );
    if (!allowed)
      refusal = {
        status: 429,
        error: 'rate_limited',
        retryAfter: retryAfterSeconds(now),
        providerAttempts: 0,
      };
  }
  if (quota && !failure && known && !refusal) {
    const reserved = await quota.reserve(period, quota.limit);
    usage = reserved.used;
    refused = !reserved.allowed;
  }
  let held = usage !== undefined && !refused; // a quota unit this call still holds
  const giveBack = async () => {
    held = false;
    try {
      await quota.release(period);
      usage -= 1;
    } catch {
      log(`quota_release_failed workspace=${principal.workspaceId}`);
    }
  };
  // Counts requests the built-in runners send, so a throw can be told apart: before a request (release) or after one (keep the claim).
  let attempts = 0;
  const counted = (...args) => {
    attempts += 1;
    return fetcher(...args);
  };
  let claimed = false;
  const releaseKey = async () => {
    try {
      await idempotency.release(key);
    } catch {
      log(`idempotency_release_failed tool=${recordedId}`);
    }
  };
  let outcome;
  let pending;
  try {
    if (keyed && !refusal && !refused) {
      const claim = await idempotency.claim({ key, fingerprint, toolId });
      if (claim.claimed) claimed = true;
      else {
        refusal = await answerFrom(claim.existing);
        if (held) await giveBack();
      }
    }
    // Held for approval: the approval is stored instead of calling the provider.
    // Never falls through to the provider: an unclaimed held write (no key) is refused too.
    if (needsApproval && !failure && !refusal && !refused) {
      const approver = byMembers ? 'members' : 'owner';
      const created = claimed
        ? await approvals.create({
            toolId,
            connectionId,
            input,
            idempotencyKey: key,
            fingerprint,
            approver,
          })
        : null;
      if (created)
        pending = {
          approvalId: created.id,
          token: created.token,
          expiresAt: created.expiresAt,
          approver,
        };
      else
        refusal = {
          status: 409,
          error: 'connection_not_approvable',
          providerAttempts: 0,
        };
    }
    outcome = failure
      ? { status: failure.status, error: failure.error }
      : refusal
        ? refusal
        : refused
          ? { status: 429, error: 'quota_exceeded' }
          : pending
            ? { status: 202, pending }
            : tool?.server
              ? await custom.call(
                  tool,
                  connected?.input ?? input,
                  connected?.accessToken,
                )
              : connected
                ? await runnerOf(toolId).run({
                    input: connected.input,
                    token: connected.accessToken,
                    fetch: counted,
                  })
                : await executeTool(
                    toolId,
                    input,
                    principal.credentials,
                    counted,
                  );
  } catch (error) {
    // A call that throws (for example a credential store outage) is a failed call: its unit goes back before the error propagates.
    if (held) await giveBack();
    // custom.call never throws after a request; a built-in that throws after one may have written, so its claim stays.
    if (claimed && (tool.server || attempts === 0)) await releaseKey();
    throw error;
  }
  const { status, providerAttempts = 0, ...result } = outcome;
  // A token the provider rejected on this call: the connection needs reconnecting (#35).
  // A replay copies an old outcome: the token now resolved was never sent, so it must not be marked.
  if (
    connected &&
    !replayed &&
    status === 409 &&
    result.error === 'connection_expired' &&
    connections.markRejected
  ) {
    try {
      await connections.markRejected(connectionId, connected.accessToken);
    } catch {
      log(`connection_mark_failed workspace=${principal.workspaceId}`);
    }
  }
  if (held && status !== 200) await giveBack();
  const executionId = crypto.randomUUID();
  const reached = providerAttempts > 0 || attempts > 0;
  if (claimed && !reached && !pending) await releaseKey();
  // A failed finish leaves the claim unfinished (409 until it expires): never a second run.
  if (claimed && (reached || pending)) {
    const finished = pending
      ? {
          executionId: null,
          httpStatus: status,
          errorCode: null,
          approvalId: pending.approvalId,
        }
      : { executionId, httpStatus: status, errorCode: result.error ?? null };
    try {
      await idempotency.finish(key, finished);
    } catch {
      log(`idempotency_finish_failed tool=${recordedId}`);
    }
  }
  if (pending && audit) {
    try {
      await audit({
        action: 'approval.requested',
        targetId: pending.approvalId,
        details: {
          approval_id: pending.approvalId,
          tool_id: toolId,
          connection_id: connectionId,
          api_key_id: principal.apiKeyId,
        },
      });
    } catch {
      log(`audit_record_failed tool=${recordedId}`);
    }
  }
  // Recording is best effort: a failure is logged without detail and never changes the result.
  // A fresh call's id goes back only once its record exists; a replay returns the first call's id, even if that record failed to save.
  let recorded = false;
  try {
    if (!pending)
      await recordExecution?.({
        id: executionId,
        principal: principal.kind,
        workspaceId: principal.workspaceId,
        apiKeyId: principal.apiKeyId,
        toolId: recordedId,
        outcome: status < 300 ? 'success' : 'error',
        errorCode: replayed ? 'idempotent_replay' : (result.error ?? null),
        httpStatus: status,
        providerAttempts,
        durationMs: Math.round(performance.now() - clock),
        startedAt,
        channel,
        client,
        ...(connectionId ? { connectionId } : {}),
      });
    recorded = !pending && Boolean(recordExecution);
  } catch {
    log(`usage_record_failed tool=${recordedId}`);
  }
  if (write && reached && audit) {
    try {
      await audit({
        action: 'tool.write',
        targetId: executionId,
        details: {
          tool_id: toolId,
          api_key_id: principal.apiKeyId,
          status,
          error_code: result.error ?? null,
          ...(connectionId ? { connection_id: connectionId } : {}),
        },
      });
    } catch {
      log(`audit_record_failed tool=${recordedId}`);
    }
  }
  const quotaInfo =
    usage === undefined
      ? {}
      : {
          quota: {
            limit: quota.limit,
            used: usage,
            remaining: Math.max(0, quota.limit - usage),
            resetsAt: nextPeriodStart().toISOString(),
          },
        };
  return {
    status,
    providerAttempts,
    ...(connectionId ? { connectionId } : {}),
    ...result,
    ...quotaInfo,
    ...(replayed
      ? replayOf
        ? { executionId: replayOf }
        : {}
      : recorded
        ? { executionId }
        : {}),
  };
}
