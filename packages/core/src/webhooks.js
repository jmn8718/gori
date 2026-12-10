// Signed outgoing webhooks (#37, #78): event names, Standard Webhooks signing, payloads, the enqueue helper and delivery.
// Web APIs only. A payload carries ids and statuses only: never tokens, secrets, sealed approval input or provider bodies.

export const WEBHOOK_EVENTS = Object.freeze([
  'connection.activated',
  'connection.expired',
  'approval.requested',
  'approval.approved',
  'approval.failed',
  'approval.denied',
  'approval.expired',
  'trigger.fired',
  'trigger.disabled',
]);
export const TEST_EVENT = 'webhook.test';
// Minutes to wait after each failed attempt; after the 8th failed attempt the delivery is failed.
export const RETRY_MINUTES = Object.freeze([1, 5, 30, 120, 360, 720, 1440]);
export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
export const DELIVERY_TIMEOUT_MS = 10000;
// A claim outlives the slowest batch (20 sends, 10 s each, six at a time on the Worker) with room to spare.
export const CLAIM_MS = 5 * 60 * 1000;
export const BATCH_SIZE = 20;

const base64 = (bytes) => btoa(String.fromCharCode(...bytes));

// `whsec_` + base64 of 32 random bytes. Shown once, on create and rotate.
export const generateWebhookSecret = () =>
  `whsec_${base64(crypto.getRandomValues(new Uint8Array(32)))}`;

// Standard Webhooks: `v1,` + base64 HMAC-SHA256 over "<id>.<timestamp>.<body>", keyed with the base64-decoded part after `whsec_`.
export async function signWebhook(secret, id, timestamp, body) {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(atob(secret.slice('whsec_'.length)), (char) =>
      char.charCodeAt(0),
    ),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return `v1,${base64(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`))))}`;
}

// An IPv4 literal's four numbers, or null.
const ipv4 = (host) =>
  /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host.split('.').map(Number) : null;
// Unspecified, private, loopback, link-local, carrier-grade NAT (100.64/10), and everything from 224 up (multicast, reserved, broadcast).
function privateIpv4([a, b]) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}
// URL gives IPv6 in brackets, compressed, lowercased and all hex (an embedded IPv4 comes back as two groups: ::ffff:7f00:1).
function privateIpv6(host) {
  const [head, tail] = host.slice(1, -1).split('::');
  const left = head ? head.split(':') : [],
    right = tail ? tail.split(':') : [];
  const groups = [
    ...left,
    ...Array(8 - left.length - right.length).fill('0'),
    ...right,
  ].map((group) => parseInt(group, 16));
  const prefix = groups.slice(0, 6).join(':');
  // IPv4-compatible (::/96, which holds :: and ::1), IPv4-mapped (::ffff:0:0/96), SIIT (::ffff:0:0:0/96) and NAT64 (64:ff9b::/96) carry an IPv4 address.
  if (
    [
      '0:0:0:0:0:0',
      '0:0:0:0:0:65535',
      '0:0:0:0:65535:0',
      '100:65435:0:0:0:0',
    ].includes(prefix)
  ) {
    return privateIpv4([
      groups[6] >> 8,
      groups[6] & 255,
      groups[7] >> 8,
      groups[7] & 255,
    ]);
  }
  // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8.
  return (
    (groups[0] & 0xfe00) === 0xfc00 ||
    (groups[0] & 0xffc0) === 0xfe80 ||
    groups[0] >= 0xff00
  );
}

// A name only a private network resolves: a single label, or one under a local-only suffix. `host` is lower case, no trailing dot.
export const isLocalName = (host) =>
  !host.includes('.') ||
  /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/.test(host);

// True when a webhook may not be sent to this URL's host. A trailing dot names the same host (localhost. is localhost).
function refusedHost(url) {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const four = ipv4(host);
  if (four) return privateIpv4(four);
  return host.startsWith('[') ? privateIpv6(host) : isLocalName(host);
}

// Returns { url, events, enabled } or throws RangeError with a message that never repeats the value.
// `url`: https, at most 2048 characters, no user info, and not a local name or a non-public IP literal (loopback, private, link-local, unspecified,
// carrier-grade NAT, multicast, reserved, broadcast, or an IPv6 address carrying one of those IPv4 addresses).
// shortcut: names are not resolved, so a public name pointing at a private address passes (DNS rebinding is a stated non-goal).
export function parseWebhookInput(input, existing = null) {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new RangeError('Body must be a JSON object');
  const extra = Object.keys(input).find(
    (key) => !['url', 'events', 'enabled'].includes(key),
  );
  if (extra)
    throw new RangeError('Unknown field; expected: url, events, enabled');
  if (
    typeof input.url !== 'string' ||
    !input.url.trim() ||
    input.url.length > 2048
  )
    throw new RangeError('url must be an https URL of at most 2048 characters');
  let url;
  try {
    url = new URL(input.url.trim());
  } catch {
    throw new RangeError('url must be an https URL');
  }
  if (url.protocol !== 'https:')
    throw new RangeError('url must be an https URL');
  if (url.username || url.password)
    throw new RangeError('url must not contain user info');
  if (refusedHost(url)) {
    throw new RangeError(
      'url must not point at a local name or a loopback, private, link-local or unspecified address',
    );
  }
  const events = input.events;
  if (
    !Array.isArray(events) ||
    !events.length ||
    events.some((event) => !WEBHOOK_EVENTS.includes(event))
  ) {
    throw new RangeError(
      `events must be a non-empty list of: ${WEBHOOK_EVENTS.join(', ')}`,
    );
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
    throw new RangeError('enabled must be true or false');
  url.hash = '';
  return {
    url: url.href,
    events: [...new Set(events)],
    enabled: input.enabled ?? existing?.enabled ?? true,
  };
}

// An event as `store.enqueueWebhookEvent` takes it.
export const webhookEvent = (workspaceId, type, data) => ({
  workspaceId,
  type,
  payload: {
    type,
    timestamp: new Date().toISOString(),
    data: { workspace_id: workspaceId, ...data },
  },
});

// Adds an event to the workspace's outbox. Never throws: the request that produced the event must not fail or slow because of webhooks,
// so a failure is logged by error name only.
export async function emitWebhook(
  store,
  workspaceId,
  type,
  data,
  log = console.error,
) {
  try {
    return await store.enqueueWebhookEvent(
      webhookEvent(workspaceId, type, data),
    );
  } catch (error) {
    log(`webhook_enqueue_failed type=${type} error=${error?.name ?? 'Error'}`);
    return null;
  }
}

// connection.activated / connection.expired, from the connection's current row. Never account_ref or tokens.
export async function emitConnectionEvent(
  store,
  workspaceId,
  connectionId,
  type,
  log = console.error,
) {
  let row;
  try {
    row = await store.getConnectionSummary(workspaceId, connectionId);
  } catch (error) {
    log(`webhook_enqueue_failed type=${type} error=${error?.name ?? 'Error'}`);
    return;
  }
  if (!row) return;
  await emitWebhook(
    store,
    workspaceId,
    type,
    {
      connection_id: row.id,
      provider: row.provider,
      integration: row.integration,
      user_id: row.user_id,
      label: row.label ?? null,
      status: row.status,
      ...(row.status_reason ? { status_reason: row.status_reason } : {}),
    },
    log,
  );
}

// approval.<status> once an approval has settled, with the facts GET /v1/approvals/{id} returns. (approval.requested is sent when the
// write is held, by app.js.)
export async function emitApprovalEvent(
  store,
  workspaceId,
  approvalId,
  log = console.error,
) {
  let row;
  try {
    row = await store.getApproval(workspaceId, approvalId);
  } catch (error) {
    log(`webhook_enqueue_failed type=approval error=${error?.name ?? 'Error'}`);
    return;
  }
  if (!row || !WEBHOOK_EVENTS.includes(`approval.${row.status}`)) return;
  await emitWebhook(
    store,
    workspaceId,
    `approval.${row.status}`,
    {
      approval_id: row.id,
      tool_id: row.toolId,
      user_id: row.userId,
      status: row.status,
      ...(row.executionId ? { execution_id: row.executionId } : {}),
      ...(row.httpStatus != null
        ? { http_status: Number(row.httpStatus) }
        : {}),
      ...(row.errorCode ? { error: row.errorCode } : {}),
    },
    log,
  );
}

// What one attempt's outcome means for the row: delivered, retried on the schedule, or failed once the attempts run out.
function outcomeOf(row, now, lastStatus, lastError) {
  const attempts = row.attempts + 1;
  return !lastError
    ? { status: 'delivered', lastStatus, lastError }
    : attempts >= MAX_ATTEMPTS
      ? { status: 'failed', lastStatus, lastError }
      : {
          status: 'pending',
          lastStatus,
          lastError,
          nextAttemptAt: new Date(
            now + RETRY_MINUTES[attempts - 1] * 60000,
          ).toISOString(),
        };
}

// Sends one claimed delivery and records the outcome. Only a 2xx delivers; the response body is never read. Returns what was recorded.
// Anything that throws before an outcome (the secret cannot be decrypted or decoded, a store read fails) is a failed attempt coded
// internal_error, logged by error name only, so the row follows the retry schedule to failed instead of heading every batch.
// A throw while recording propagates: the claim then lapses and the delivery is tried again.
export async function attemptDelivery({
  store,
  row,
  fetcher = fetch,
  now = Date.now(),
  log = console.error,
}) {
  let outcome;
  try {
    outcome = await send({ store, row, fetcher, now });
  } catch (error) {
    log(`webhook_delivery_failed error=${error?.name ?? 'Error'}`);
    outcome = outcomeOf(row, now, null, 'internal_error');
  }
  await store.recordWebhookAttempt(row.id, outcome);
  return outcome;
}

async function send({ store, row, fetcher, now }) {
  const subscription = await store.getWebhookSecret(row.workspace_id);
  if (!subscription?.enabled)
    return {
      status: 'failed',
      lastStatus: null,
      lastError: 'subscription_disabled',
    };
  // A URL saved before local names were refused is never sent to.
  if (refusedHost(new URL(subscription.url)))
    return { status: 'failed', lastStatus: null, lastError: 'url_not_allowed' };
  const timestamp = Math.floor(now / 1000);
  const signature = await signWebhook(
    subscription.secret,
    row.id,
    timestamp,
    row.payload,
  );
  let lastStatus = null,
    lastError = null;
  try {
    const response = await fetcher(subscription.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      body: row.payload,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Gori-Webhooks',
        'webhook-id': row.id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signature,
      },
    });
    lastStatus = response.status;
    try {
      await response.body?.cancel();
    } catch {
      /* nothing to release */
    }
    if (response.status < 200 || response.status > 299)
      lastError = `http_${response.status}`;
  } catch (error) {
    lastError =
      error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'timeout'
        : 'network_error';
  }
  return outcomeOf(row, now, lastStatus, lastError);
}

// Claims up to BATCH_SIZE due deliveries and sends them side by side. Returns how many were sent and delivered.
// One delivery's failure (a store error) is logged by name and never stops the others.
export async function drainWebhooks({
  store,
  fetcher = fetch,
  now = Date.now(),
  log = console.error,
}) {
  const rows = await store.claimWebhookDeliveries({
    nowIso: new Date(now).toISOString(),
    untilIso: new Date(now + CLAIM_MS).toISOString(),
    limit: BATCH_SIZE,
  });
  const results = await Promise.all(
    rows.map((row) =>
      attemptDelivery({ store, row, fetcher, now, log }).catch((error) => {
        log(`webhook_delivery_failed error=${error?.name ?? 'Error'}`);
        return null;
      }),
    ),
  );
  return {
    sent: rows.length,
    delivered: results.filter((result) => result?.status === 'delivered')
      .length,
  };
}
