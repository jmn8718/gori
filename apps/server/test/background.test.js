import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startBackgroundJob } from '../src/background.js';

test('the background job runs on its interval, never overlaps a run, and logs a failure by name only', async () => {
  let runs = 0;
  let release;
  const logs = [];
  const stop = startBackgroundJob(
    async () => {
      runs += 1;
      if (runs === 1)
        await new Promise((resolve) => {
          release = resolve;
        });
      if (runs === 2) throw new Error('secret detail');
    },
    { intervalMs: 5, log: (line) => logs.push(line) },
  );
  try {
    await sleep(40);
    assert.equal(runs, 1);
    release();
    await sleep(40);
    assert.ok(runs >= 3);
    assert.deepEqual(logs, ['background_failed error=Error']);
  } finally {
    stop();
  }
});
