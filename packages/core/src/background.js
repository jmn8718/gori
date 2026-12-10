// The one background job (#37): every minute on the Worker's cron and on a Node interval, both calling runBackgroundTasks.
// Web APIs only. Each task is independent: one failing is logged by error name and never stops the next.
import { parseRetentionDays } from './config.js';
import { expireIfDue } from './approvals.js';
import { STALE_CONNECTION_MS } from './oauth/flow.js';
import { BATCH_SIZE, drainWebhooks } from './webhooks.js';
import { runTriggers } from './triggers.js';

const DAY_MS = 86400000;
const DELIVERY_KEEP_MS = 7 * DAY_MS;
const EXPIRE_BATCH = 50;
// The daily tasks run at the first run at or after 03:17 UTC (the old daily cron time).
const DAILY_HOUR = 3;
const DAILY_MINUTE = 17;

// The latest 03:17 UTC at or before `now`.
export function dailyDue(now) {
  const day = new Date(now);
  const due = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    DAILY_HOUR,
    DAILY_MINUTE,
  );
  return new Date(due <= now ? due : due - DAY_MS).toISOString();
}

// Runs every task once. `now` is milliseconds (the Worker passes its scheduledTime). Returns what each task did, for logs and tests.
// `webhookBudgetMs`: how long to keep draining webhook batches after a full one (Node passes 45 s); 0, the default, is one batch,
// which is all the Worker's request limits allow. `log` takes failures (error names only), `info` the retention counts. Each plugin's `background` (plugins.js) runs after core's; core passes none.
export async function runBackgroundTasks({
  store,
  env = {},
  fetch: fetcher = fetch,
  now = Date.now(),
  log = console.error,
  info = log,
  plugins = [],
  webhookBudgetMs = 0,
}) {
  const report = {};
  const attempt = async (into, key, label, work) => {
    try {
      into[key] = await work();
    } catch (error) {
      log(
        `background_task_failed task=${label} error=${error?.name ?? 'Error'}`,
      );
    }
  };
  const task = (name, work) => attempt(report, name, name, work);
  // The daily tasks go first, so a long webhook drain never holds them back. The claim is a compare-and-set taken before the work,
  // so two instances sharing a database run them at most once a day. Each daily task is isolated: one that throws is logged and
  // skipped until the next day's claim, and the others still run. A throw from the claim itself leaves the day unclaimed for the next run.
  await task('daily', async () => {
    if (
      !(await store.claimDailyRun(
        'daily',
        dailyDue(now),
        new Date(now).toISOString(),
      ))
    )
      return null;
    const daily = {};
    const part = (key, work) => attempt(daily, key, `daily.${key}`, work);
    await part('connections', () =>
      store.pruneAllStaleConnections(
        new Date(now - STALE_CONNECTION_MS).toISOString(),
      ),
    );
    await part('deliveries', () =>
      store.pruneWebhookDeliveries(
        new Date(now - DELIVERY_KEEP_MS).toISOString(),
      ),
    );
    // Retention deletes nothing unless GORI_RETENTION_DAYS is set (validated at startup).
    const days = parseRetentionDays(env.GORI_RETENTION_DAYS);
    if (days) {
      const before = new Date(now - days * DAY_MS).toISOString();
      await part('executions', () => store.pruneExecutions(before));
      await part('auditEvents', () => store.pruneAuditEvents(before));
      info(
        `retention_pruned executions=${daily.executions ?? 'failed'} audit_events=${daily.auditEvents ?? 'failed'}`,
      );
    }
    return daily;
  });
  await task('webhooks', async () => {
    // `now` stays fixed, so a delivery that failed (retry due later) is not claimed again in the same run.
    const stopAt = Date.now() + webhookBudgetMs;
    const total = { sent: 0, delivered: 0 };
    let batch;
    do {
      batch = await drainWebhooks({ store, fetcher, now, log });
      total.sent += batch.sent;
      total.delivered += batch.delivered;
    } while (batch.sent === BATCH_SIZE && Date.now() < stopAt);
    return total;
  });
  await task('approvals', async () => {
    let expired = 0;
    for (const row of await store.listExpiredApprovals(
      new Date(now).toISOString(),
      EXPIRE_BATCH,
    )) {
      if ((await expireIfDue(store, row, { now, log })) === 'expired')
        expired += 1;
    }
    return { expired };
  });
  // After the drain, so the events a poll adds go out on the next run and the two together stay within the Workers free plan's requests.
  await task('triggers', () =>
    runTriggers({ store, fetch: fetcher, now, log }),
  );
  for (const plugin of plugins)
    if (plugin.background)
      await task(`plugin.${plugin.name}`, () =>
        plugin.background({ store, env, fetch: fetcher, now, log }),
      );
  return report;
}
