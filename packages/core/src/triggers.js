// Polling triggers (#13): the background task that polls due trigger instances. Web APIs only.
// An instance is bound to a workspace, the end user it serves and one saved key or OAuth connection. Its first poll takes a
// baseline and sends nothing; later polls send each new item as a `trigger.fired` webhook event, with ids only. When the key or
// connection is gone or expired, the instance is disabled with a reason and a `trigger.disabled` event is sent.
// The only state kept is the trigger's cursor; no provider response body is stored, logged or sent.
import { triggerList, triggerOf } from './catalog.js';
import { createConnectionResolver } from './connections.js';
import { allowedIntegrations } from './plugins.js';
import { emitWebhook, webhookEvent } from './webhooks.js';

// Provider requests one background run may spend on triggers: the Workers free plan allows 50 per run, and webhook delivery uses up to 20.
export const TRIGGER_BUDGET = 25;
// Bounds of an instance's poll interval, in minutes (checked when an instance is created).
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 1440;
// A claim outlives one run's polls (25 requests, each with its own timeout) with room to spare.
const CLAIM_MS = 5 * 60 * 1000;
const MINUTE_MS = 60000;
export const DEFAULT_INTERVAL_MINUTES = 15;

// The triggers of the integrations in `allowed` (ids), as the API lists them: what each watches and its config schema.
export const availableTriggers = (allowed) =>
  triggerList()
    .filter((trigger) => allowed.includes(trigger.integration))
    .map(({ id, integration, config }) => ({ id, integration, config }));

// An instance as the APIs return it: never the cursor or the claim.
export const triggerView = (instance) =>
  instance && {
    id: instance.id,
    trigger_id: instance.trigger_id,
    user_id: instance.user_id,
    ...(instance.connection_id === null
      ? { credential_id: instance.credential_id }
      : { connection_id: instance.connection_id }),
    config: instance.config,
    interval_minutes: instance.interval_minutes,
    status: instance.status,
    status_reason: instance.status_reason,
    last_error_code: instance.last_error_code,
    last_polled_at: instance.last_polled_at,
    next_poll_at: instance.next_poll_at,
    created_at: instance.created_at,
    updated_at: instance.updated_at,
  };

// Checks a new instance and binds it to the end user's key or connection. Body: { trigger_id, config, interval_minutes?, connection? },
// where `connection` names a saved key or an OAuth connection by label or id, as a tool call's does. `allowed` is the integration ids
// the caller may use. Returns { instance input for store.createTriggerInstance } or { status, error, connections? }.
export async function prepareTrigger({
  store,
  workspaceId,
  userId,
  body,
  allowed,
  fetcher = fetch,
  log = console.error,
}) {
  const invalid = { status: 400, error: 'invalid_input' };
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    return invalid;
  const {
    trigger_id: triggerId,
    config,
    interval_minutes: intervalMinutes = DEFAULT_INTERVAL_MINUTES,
    connection,
    ...rest
  } = body;
  if (Object.keys(rest).length > 0) return invalid;
  const trigger = typeof triggerId === 'string' && triggerOf(triggerId);
  if (!trigger) return { status: 404, error: 'trigger_not_found' };
  if (!allowed.includes(trigger.integration))
    return { status: 403, error: 'integration_not_enabled' };
  const parsed = trigger.parse(config);
  if (
    !parsed ||
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < MIN_INTERVAL_MINUTES ||
    intervalMinutes > MAX_INTERVAL_MINUTES ||
    (connection !== undefined &&
      (typeof connection !== 'string' || !connection))
  )
    return invalid;
  const base = {
    workspaceId,
    userId,
    triggerId: trigger.id,
    config: parsed,
    intervalMinutes,
  };
  if (trigger.kind === 'oauth') {
    const found = await createConnectionResolver({
      store,
      workspaceId,
      userId,
      fetcher,
      log,
    }).resolve({
      provider: trigger.provider,
      integration: trigger.integration,
      name: connection,
    });
    if (!found.ok)
      return {
        status: found.status,
        error: found.error,
        ...(found.connections ? { connections: found.connections } : {}),
      };
    return { instance: { ...base, connectionId: found.connectionId } };
  }
  const picked = await store.credentialRef(
    workspaceId,
    trigger.integration,
    connection,
  );
  if (!picked) return { status: 503, error: 'provider_not_configured' };
  if (picked.error)
    return {
      status: picked.error === 'connection_not_found' ? 404 : 409,
      error: picked.error,
      ...(picked.connections ? { connections: picked.connections } : {}),
    };
  return { instance: { ...base, credentialId: picked.id } };
}

// The instance's secrets ({ secrets } or { token }), or { gone: reason } when its key or connection no longer works, or { error } for a
// failure worth retrying.
async function credentialsOf(store, instance, trigger, { fetcher, log }) {
  const workspaceId = instance.workspace_id;
  if (instance.connection_id !== null) {
    const found = await createConnectionResolver({
      store,
      workspaceId,
      userId: instance.user_id,
      fetcher,
      log,
    }).resolve({
      provider: trigger.provider,
      integration: trigger.integration,
      name: instance.connection_id,
    });
    if (found.ok) return { token: found.accessToken };
    return found.status < 500 ? { gone: found.error } : { error: found.error };
  }
  const platform = instance.credential_id === 'platform';
  const secrets = platform
    ? await store.getPlatformCredentials(trigger.integration)
    : await store.getProviderCredentials(workspaceId, instance.credential_id);
  if (secrets) return { secrets };
  return {
    gone: platform ? 'provider_not_configured' : 'connection_not_found',
  };
}

const eventData = (instance) => ({
  trigger_instance_id: instance.id,
  trigger_id: instance.trigger_id,
  user_id: instance.user_id,
});

// Disables the instance and sends trigger.disabled, once: the store's compare-and-set reports only the call that changed it.
async function disable(store, instance, reason, log) {
  if (
    await store.setTriggerInstanceStatus(
      instance.workspace_id,
      instance.id,
      'disabled',
      reason,
    )
  )
    await emitWebhook(
      store,
      instance.workspace_id,
      'trigger.disabled',
      { ...eventData(instance), status: 'disabled', status_reason: reason },
      log,
    );
}

// Polls the due instances, oldest due first, within `budget` provider requests. Returns counts for the background report.
export async function runTriggers({
  store,
  fetch: fetcher = fetch,
  now = Date.now(),
  log = console.error,
  budget = TRIGGER_BUDGET,
}) {
  const report = { polled: 0, fired: 0, disabled: 0, deferred: 0, failed: 0 };
  const untilIso = new Date(now + CLAIM_MS).toISOString();
  const claimed = await store.claimDueTriggerInstances({
    nowIso: new Date(now).toISOString(),
    untilIso,
    limit: budget,
  });
  // Written only while this run's claim still holds (see the store).
  const record = (instanceId, outcome) =>
    store.recordTriggerPoll(instanceId, { ...outcome, claimedUntil: untilIso });
  let spent = 0;
  const poll = async (instance) => {
    const trigger = triggerOf(instance.trigger_id);
    const allowed =
      trigger &&
      (await allowedIntegrations(store, instance.workspace_id)).includes(
        trigger.integration,
      );
    if (!allowed) {
      await disable(store, instance, 'trigger_unavailable', log);
      report.disabled += 1;
      return;
    }
    // Checked again at each poll: the stored config was valid for the trigger as it was when the instance was made.
    const config = trigger.parse(instance.config);
    if (!config) {
      await disable(store, instance, 'config_invalid', log);
      report.disabled += 1;
      return;
    }
    const cost = trigger.cost(config);
    if (spent + cost > budget) {
      // shortcut: the claim is left to lapse, so a deferred instance waits up to CLAIM_MS; release it explicitly if that delay matters.
      report.deferred += 1;
      return;
    }
    spent += cost;
    const nextPollAt = new Date(
      now + instance.interval_minutes * MINUTE_MS,
    ).toISOString();
    const auth = await credentialsOf(store, instance, trigger, {
      fetcher,
      log,
    });
    if (auth.gone) {
      await disable(store, instance, auth.gone, log);
      report.disabled += 1;
      return;
    }
    let result = auth.error ? { error: auth.error } : null;
    if (!result) {
      try {
        result = await trigger.poll({
          config,
          cursor: instance.cursor,
          ...auth,
          fetch: fetcher,
          now,
        });
      } catch (error) {
        log(
          `trigger_poll_failed trigger=${instance.trigger_id} error=${error?.name ?? 'Error'}`,
        );
        result = { error: 'trigger_failed' };
      }
    }
    report.polled += 1;
    if (result.error) {
      report.failed += 1;
      await record(instance.id, {
        errorCode: result.error,
        nextPollAt,
      });
      return;
    }
    // The first poll is the baseline: it sends no backlog. Events are sent before the cursor moves, so a crash in between repeats
    // them on the next poll rather than losing them (at least once; each event carries the provider's own id to dedupe on).
    // Queued straight on the store, not through emitWebhook, which hides a failure: an event that was not queued must keep the cursor.
    if (instance.cursor !== null)
      try {
        for (const event of result.events ?? []) {
          await store.enqueueWebhookEvent(
            webhookEvent(instance.workspace_id, 'trigger.fired', {
              ...eventData(instance),
              event,
            }),
          );
          report.fired += 1;
        }
      } catch (error) {
        log(
          `webhook_enqueue_failed type=trigger.fired error=${error?.name ?? 'Error'}`,
        );
        report.failed += 1;
        await record(instance.id, {
          errorCode: 'webhook_enqueue_failed',
          nextPollAt,
        });
        return;
      }
    await record(instance.id, {
      cursor: result.cursor ?? instance.cursor,
      nextPollAt,
    });
  };
  // One instance that throws (its key cannot be decrypted, a store call fails) is a failed poll, logged by error name only, and waits
  // for its next interval: it must not stop the instances claimed with it, which would then never be polled again.
  for (const instance of claimed) {
    try {
      await poll(instance);
    } catch (error) {
      log(
        `trigger_instance_failed trigger=${instance.trigger_id} error=${error?.name ?? 'Error'}`,
      );
      report.failed += 1;
      try {
        await record(instance.id, {
          errorCode: 'internal_error',
          nextPollAt: new Date(
            now + instance.interval_minutes * MINUTE_MS,
          ).toISOString(),
        });
      } catch {
        /* the store is failing: the claim lapses and the instance is tried again */
      }
    }
  }
  return report;
}
