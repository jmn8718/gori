// Pure aggregation for the Overview, so the arithmetic is testable without a DOM.
//   byDay, byTool  admin usage rows { key, count, success, error, avg_duration_ms }
//   executions     the newest-first executions items
//   workspaces     { items, next_cursor }
export function summarizeOverview({
  byDay = [],
  byTool = [],
  workspaces = { items: [], next_cursor: null },
}) {
  const total = byDay.reduce((sum, row) => sum + row.count, 0);
  const errors = byDay.reduce((sum, row) => sum + row.error, 0);
  const weighted = byDay.reduce(
    (sum, row) => sum + row.avg_duration_ms * row.count,
    0,
  );
  return {
    tiles: {
      executions: total,
      errors,
      errorRate: total ? errors / total : null,
      avgLatencyMs: total ? Math.round(weighted / total) : null,
      workspaces: {
        count: workspaces.items.length,
        more: Boolean(workspaces.next_cursor),
      },
    },
    byDay,
    byTool,
  };
}

const DAY = 86400000;

// A year of calls for the activity heatmap: 53 weeks of 7 days (UTC, as calls are stored), the last cell being today.
// A day's level (0–4) is its share of the busiest day, so the darkest square is always the busiest day.
export function heatmapWeeks(byDay, today = new Date()) {
  const counts = new Map(byDay.map((row) => [row.key, row.count]));
  const max = Math.max(0, ...counts.values());
  const end = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate(),
  );
  const start = end - (53 * 7 - 1) * DAY;
  return Array.from({ length: 53 }, (_, week) =>
    Array.from({ length: 7 }, (__, day) => {
      const date = new Date(start + (week * 7 + day) * DAY)
        .toISOString()
        .slice(0, 10);
      const count = counts.get(date) ?? 0;
      return { date, count, level: count ? Math.ceil((4 * count) / max) : 0 };
    }),
  );
}

// The provider with the most calls across its tools (`kakao_search` from kakao_search.search_places, `mcp` for custom servers), or null.
export function mostUsedProvider(byTool) {
  const totals = new Map();
  for (const { key, count } of byTool) {
    if (!key.includes('.')) continue;
    const provider = key.split('.')[0];
    totals.set(provider, (totals.get(provider) ?? 0) + count);
  }
  return [...totals].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
