// dart.new_disclosures (#13): new OpenDART disclosures by a list of companies, on the workspace's own key. A trigger is internal to
// built-in integrations (core's catalog.js); core's triggers.js polls it and sends each new filing as a trigger.fired event.
import { runDart } from './api.js';

// Each company is one request per poll, and one background run spends at most 25 (core's TRIGGER_BUDGET).
const MAX_COMPANIES = 10;
const isCorpCode = (value) =>
  typeof value === 'string' && /^\d{8}$/.test(value);
// OpenDART dates are Korean (UTC+9) calendar days, as YYYYMMDD.
const kstDay = (ms) =>
  new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replaceAll('-', '');

export const newDisclosures = {
  id: 'dart.new_disclosures',
  config: {
    type: 'object',
    properties: {
      corp_codes: {
        type: 'array',
        items: {
          type: 'string',
          pattern: '^\\d{8}$',
          description: '8-digit DART company code.',
        },
        minItems: 1,
        maxItems: MAX_COMPANIES,
        uniqueItems: true,
        description: 'The companies to watch.',
      },
    },
    required: ['corp_codes'],
    additionalProperties: false,
  },
  parse(config) {
    if (config === null || typeof config !== 'object') return null;
    const { corp_codes, ...rest } = config;
    if (Object.keys(rest).length > 0 || !Array.isArray(corp_codes)) return null;
    if (corp_codes.length < 1 || corp_codes.length > MAX_COMPANIES) return null;
    if (!corp_codes.every(isCorpCode)) return null;
    if (new Set(corp_codes).size !== corp_codes.length) return null;
    return { corp_codes: [...corp_codes] };
  },
  cost: (config) => config.corp_codes.length,
  // rcept_no is the filing day (YYYYMMDD) and a sequence number, so it orders filings; the cursor is the newest one seen, and the
  // first poll's cursor is the newest filing today or, with none, the start of today. Events carry ids only: the agent reads the
  // filing with dart.list_disclosures.
  // shortcut: one request per company asks for at most 100 filings since the cursor's day, and a filing OpenDART publishes after a
  // newer one is already seen is missed; page through the results or keep per-company cursors if either shows up in practice.
  async poll({ config, cursor, secrets, fetch, now }) {
    const today = kstDay(now);
    let newest = cursor ?? `${today}000000`;
    const events = [];
    for (const corp_code of config.corp_codes) {
      const result = await runDart(
        'dart.list_disclosures',
        {
          corp_code,
          bgn_de: cursor ? cursor.slice(0, 8) : today,
          end_de: today,
          page_no: 1,
          page_count: 100,
        },
        secrets,
        fetch,
      );
      if (result.error) return { error: result.error };
      for (const { rcept_no } of result.data.list ?? []) {
        if (typeof rcept_no !== 'string' || !/^\d{14}$/.test(rcept_no))
          continue;
        if (cursor && rcept_no > cursor) events.push({ rcept_no, corp_code });
        if (rcept_no > newest) newest = rcept_no;
      }
    }
    events.sort((a, b) => (a.rcept_no < b.rcept_no ? -1 : 1));
    return { cursor: newest, events };
  },
};
