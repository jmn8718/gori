// Read-only OpenDART (전자공시) tools on the workspace's own API key. The key goes only into the request URL, which is
// never logged or returned. Provider bodies and messages are never forwarded: failures become stable error codes.
const API = 'https://opendart.fss.or.kr/api/';
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const MARKETS = { kospi: 'Y', kosdaq: 'K', konex: 'N', other: 'E' };
const TYPES = 'ABCDEFGHIJ';
const LIST_FIELDS = [
  'corp_code',
  'start_date',
  'end_date',
  'type',
  'market',
  'final_only',
  'page',
  'page_size',
];
const isCorpCode = (value) =>
  typeof value === 'string' && /^\d{8}$/.test(value);
const isInt = (value, min, max) =>
  Number.isInteger(value) && value >= min && value <= max;
const REPORTS = { annual: '11011', half: '11012', q1: '11013', q3: '11014' };
// Tools that read one periodic report (corp_code, year, report). `extra` is one more input mapped to an OpenDART code;
// without a `fallback` it is required.
const PERIODIC = {
  'dart.get_financial_accounts': { path: 'fnlttSinglAcnt.json' },
  'dart.get_financial_statements': {
    path: 'fnlttSinglAcntAll.json',
    extra: {
      input: 'statement',
      param: 'fs_div',
      codes: { consolidated: 'CFS', separate: 'OFS' },
      fallback: 'consolidated',
    },
  },
  'dart.get_financial_ratios': {
    path: 'fnlttSinglIndx.json',
    extra: {
      input: 'category',
      param: 'idx_cl_code',
      codes: {
        profitability: 'M210000',
        stability: 'M220000',
        growth: 'M230000',
        activity: 'M240000',
      },
    },
  },
  'dart.get_dividends': { path: 'alotMatter.json' },
  'dart.get_executives': { path: 'exctvSttus.json' },
  'dart.get_employees': { path: 'empSttus.json' },
  'dart.get_largest_shareholders': { path: 'hyslrSttus.json' },
  'dart.get_capital_changes': { path: 'irdsSttus.json' },
  'dart.get_treasury_stock': { path: 'tesstkAcqsDspsSttus.json' },
};
// Tools that take only corp_code.
const BY_COMPANY = {
  'dart.get_company': 'company.json',
  'dart.get_major_holdings': 'majorstock.json',
  'dart.get_insider_holdings': 'elestock.json',
};
const PATHS = {
  'dart.list_disclosures': 'list.json',
  ...BY_COMPANY,
  ...Object.fromEntries(
    Object.entries(PERIODIC).map(([id, tool]) => [id, tool.path]),
  ),
};

// A real calendar date as 'YYYY-MM-DD', or false.
function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

// `date` minus three calendar months, clamped to the month's last day (2026-05-31 -> 2026-02-28).
function threeMonthsBefore(date) {
  const [year, month, day] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month - 3, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 4, Math.min(day, lastDay)))
    .toISOString()
    .slice(0, 10);
}

const todayInKorea = () =>
  new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

// Validates a dart tool call's input. Returns OpenDART query parameters (without the key), or null when invalid.
// Without corp_code OpenDART only searches three months; that is checked here so the call fails clearly and costs nothing.
export function parseDartInput(toolId, input, today = todayInKorea()) {
  if (!isObject(input)) return null;
  if (Object.hasOwn(BY_COMPANY, toolId)) {
    const { corp_code, ...extra } = input;
    return Object.keys(extra).length || !isCorpCode(corp_code)
      ? null
      : { corp_code };
  }
  if (Object.hasOwn(PERIODIC, toolId)) {
    const { extra } = PERIODIC[toolId];
    const fields = [
      'corp_code',
      'year',
      'report',
      ...(extra ? [extra.input] : []),
    ];
    if (Object.keys(input).some((key) => !fields.includes(key))) return null;
    const { corp_code, year, report = 'annual' } = input;
    const choice = extra ? (input[extra.input] ?? extra.fallback) : undefined;
    if (!isCorpCode(corp_code) || !Object.hasOwn(REPORTS, report)) return null;
    // OpenDART has data from 2015; a year after this one cannot have a report yet.
    if (!isInt(year, 2015, Number(today.slice(0, 4)))) return null;
    if (extra && !Object.hasOwn(extra.codes, choice)) return null;
    return {
      corp_code,
      bsns_year: String(year),
      reprt_code: REPORTS[report],
      ...(extra ? { [extra.param]: extra.codes[choice] } : {}),
    };
  }
  if (toolId !== 'dart.list_disclosures') return null;
  if (Object.keys(input).some((key) => !LIST_FIELDS.includes(key))) return null;
  const {
    corp_code,
    start_date,
    end_date,
    type,
    market,
    final_only,
    page = 1,
    page_size = 10,
  } = input;
  if (corp_code !== undefined && !isCorpCode(corp_code)) return null;
  if (
    (start_date !== undefined && !isDate(start_date)) ||
    (end_date !== undefined && !isDate(end_date))
  )
    return null;
  // OpenDART's end defaults to today, so a start in the future is as invalid as a start after end_date.
  if (start_date !== undefined && start_date > (end_date ?? today)) return null;
  if (corp_code === undefined) {
    const end = end_date ?? today;
    if ((start_date ?? end) < threeMonthsBefore(end)) return null;
  }
  if (
    type !== undefined &&
    !(typeof type === 'string' && type.length === 1 && TYPES.includes(type))
  )
    return null;
  if (market !== undefined && !Object.hasOwn(MARKETS, market)) return null;
  if (final_only !== undefined && typeof final_only !== 'boolean') return null;
  if (!isInt(page, 1, 99999) || !isInt(page_size, 1, 100)) return null;
  const params = {};
  if (corp_code !== undefined) params.corp_code = corp_code;
  if (start_date !== undefined) params.bgn_de = start_date.replaceAll('-', '');
  if (end_date !== undefined) params.end_de = end_date.replaceAll('-', '');
  if (type !== undefined) params.pblntf_ty = type;
  if (market !== undefined) params.corp_cls = MARKETS[market];
  if (final_only !== undefined) params.last_reprt_at = final_only ? 'Y' : 'N';
  return { ...params, page_no: page, page_count: page_size };
}

// One provider request. Returns { body } or { failure } where failure is a finished tool result.
async function call(url, fetcher) {
  let response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return {
      failure: {
        status: 502,
        error: 'provider_unavailable',
        providerAttempts: 1,
      },
    };
  }
  if (!response.ok)
    return {
      failure: {
        status: response.status === 429 ? 429 : 502,
        error:
          response.status === 429 ? 'provider_rate_limited' : 'provider_error',
        providerAttempts: 1,
      },
    };
  try {
    const body = await response.json();
    if (isObject(body) && typeof body.status === 'string') return { body };
  } catch {
    /* not JSON: a provider error below */
  }
  return {
    failure: { status: 502, error: 'provider_error', providerAttempts: 1 },
  };
}

// `params` come from parseDartInput. OpenDART reports errors in the body's `status`, also on HTTP 200.
export async function runDart(toolId, params, secrets, fetcher = fetch) {
  const url = new URL(PATHS[toolId], API);
  url.searchParams.set('crtfc_key', secrets.apiKey);
  for (const [name, value] of Object.entries(params))
    url.searchParams.set(name, String(value));
  const { body, failure } = await call(url, fetcher);
  if (failure) return failure;
  if (body.status === '000')
    return { status: 200, data: body, providerAttempts: 1 };
  // 013 is "no data": one company is not found, while a list is just empty.
  if (body.status === '013') {
    if (toolId === 'dart.get_company')
      return { status: 404, error: 'no_data', providerAttempts: 1 };
    if (toolId === 'dart.list_disclosures')
      return {
        status: 200,
        data: {
          status: '013',
          page_no: params.page_no,
          page_count: params.page_count,
          total_count: 0,
          total_page: 0,
          list: [],
        },
        providerAttempts: 1,
      };
    return {
      status: 200,
      data: { status: '013', list: [] },
      providerAttempts: 1,
    };
  }
  return body.status === '020'
    ? { status: 429, error: 'provider_rate_limited', providerAttempts: 1 }
    : { status: 502, error: 'provider_error', providerAttempts: 1 };
}
