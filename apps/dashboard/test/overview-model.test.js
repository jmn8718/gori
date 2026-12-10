import test from 'node:test';
import assert from 'node:assert/strict';
import {
  heatmapWeeks,
  mostUsedProvider,
  summarizeOverview,
} from '../public/js/overview-model.js';

const day = (key, count, error, avg) => ({
  key,
  count,
  success: count - error,
  error,
  avg_duration_ms: avg,
});
const base = {
  byDay: [],
  byTool: [],
  executions: [],
  workspaces: { items: [], next_cursor: null },
};

test('totals, error rate and latency weighted by count', () => {
  const { tiles } = summarizeOverview({
    ...base,
    byDay: [day('2026-11-20', 1, 0, 100), day('2026-11-21', 3, 1, 200)],
  });
  assert.equal(tiles.executions, 4);
  assert.equal(tiles.errors, 1);
  assert.equal(tiles.errorRate, 0.25);
  assert.equal(tiles.avgLatencyMs, 175);
});

test('zero executions give null rate and latency instead of NaN', () => {
  const { tiles } = summarizeOverview(base);
  assert.deepEqual(
    [tiles.executions, tiles.errors, tiles.errorRate, tiles.avgLatencyMs],
    [0, 0, null, null],
  );
});

test('the latency average is rounded', () => {
  assert.equal(
    summarizeOverview({
      ...base,
      byDay: [day('a', 1, 0, 100), day('b', 2, 0, 101)],
    }).tiles.avgLatencyMs,
    101,
  );
});

test('the workspace count flags more pages', () => {
  assert.deepEqual(
    summarizeOverview({
      ...base,
      workspaces: { items: [{}, {}], next_cursor: null },
    }).tiles.workspaces,
    { count: 2, more: false },
  );
  assert.deepEqual(
    summarizeOverview({
      ...base,
      workspaces: { items: new Array(200).fill({}), next_cursor: 'c' },
    }).tiles.workspaces,
    { count: 200, more: true },
  );
});

test('the day and tool rows pass through unchanged', () => {
  const byDay = [day('2026-11-20', 1, 0, 1)];
  const byTool = [
    {
      key: 'kakao_search.search_places',
      count: 1,
      success: 1,
      error: 0,
      avg_duration_ms: 1,
    },
  ];
  const summary = summarizeOverview({ ...base, byDay, byTool });
  assert.deepEqual([summary.byDay, summary.byTool], [byDay, byTool]);
});

test('heatmapWeeks lays a year out as 53 weeks of 7 UTC days ending today, shaded by share of the busiest day', () => {
  const today = new Date('2026-12-07T15:00:00.000Z');
  const weeks = heatmapWeeks(
    [
      { key: '2026-12-07', count: 8 },
      { key: '2026-12-06', count: 6 },
      { key: '2026-12-05', count: 4 },
      { key: '2026-12-04', count: 1 },
    ],
    today,
  );
  assert.equal(weeks.length, 53);
  assert.ok(weeks.every((week) => week.length === 7));
  const cells = weeks.flat();
  assert.equal(cells.at(-1).date, '2026-12-07');
  assert.equal(cells[0].date, '2025-12-02');
  const level = (date) => cells.find((cell) => cell.date === date).level;
  assert.deepEqual(
    ['2026-12-07', '2026-12-06', '2026-12-05', '2026-12-04', '2026-12-03'].map(
      level,
    ),
    [4, 3, 2, 1, 0],
  );
  assert.equal(cells.find((cell) => cell.date === '2026-12-06').count, 6);
});

test('heatmapWeeks with no calls is an empty grid (Review Focus 4)', () => {
  const cells = heatmapWeeks([], new Date('2026-12-07T00:00:00.000Z')).flat();
  assert.equal(cells.length, 371);
  assert.ok(cells.every((cell) => cell.count === 0 && cell.level === 0));
});

test("mostUsedProvider adds up each provider's tools; none without calls", () => {
  assert.equal(
    mostUsedProvider([
      { key: 'kakao_search.search_places', count: 3 },
      { key: 'gmail.search_messages', count: 2 },
      { key: 'gmail.get_message', count: 2 },
      { key: 'unknown', count: 9 },
    ]),
    'gmail',
  );
  assert.equal(mostUsedProvider([{ key: 'mcp.acme.echo', count: 1 }]), 'mcp');
  assert.equal(mostUsedProvider([]), null);
});
