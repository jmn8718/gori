// The Node side of the background job (#37): calls `run` every `intervalMs` (60 s, like the Worker's every-minute cron).
// The timer is unref'd so it never keeps the process alive, and a run that is still going makes the next tick skip.
export function startBackgroundJob(
  run,
  { intervalMs = 60000, log = console.error } = {},
) {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch (error) {
      log(`background_failed error=${error?.name ?? 'Error'}`);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
