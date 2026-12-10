export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export const shortId = (id) => String(id).slice(0, 8);

export const percent = (part, total) =>
  total ? `${((part / total) * 100).toFixed(1)}%` : '—';

const UNITS = [
  ['year', 31536000],
  ['month', 2592000],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
];

export function relativeTime(iso, now, lang) {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const seconds = (then - now.getTime()) / 1000;
  const [unit, size] = UNITS.find(([, size]) => Math.abs(seconds) >= size) ?? [
    'second',
    1,
  ];
  return new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(
    Math.round(seconds / size),
    unit,
  );
}
