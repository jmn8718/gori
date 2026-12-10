import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDartInput, runDart } from '../src/dart/api.js';

const LIST = 'dart.list_disclosures';
const COMPANY = 'dart.get_company';
const TODAY = '2026-11-30';

test('parses list_disclosures input into OpenDART parameters', () => {
  assert.deepEqual(
    parseDartInput(
      LIST,
      {
        corp_code: '00126380',
        start_date: '2026-01-01',
        end_date: '2026-11-30',
        type: 'A',
        market: 'kospi',
        final_only: true,
        page: 2,
        page_size: 50,
      },
      TODAY,
    ),
    {
      corp_code: '00126380',
      bgn_de: '20260101',
      end_de: '20261130',
      pblntf_ty: 'A',
      corp_cls: 'Y',
      last_reprt_at: 'Y',
      page_no: 2,
      page_count: 50,
    },
  );
  assert.deepEqual(parseDartInput(LIST, {}, TODAY), {
    page_no: 1,
    page_count: 10,
  });
  assert.deepEqual(
    parseDartInput(LIST, { market: 'other', final_only: false }, TODAY),
    { corp_cls: 'E', last_reprt_at: 'N', page_no: 1, page_count: 10 },
  );
});

test('rejects invalid list_disclosures input', () => {
  for (const bad of [
    null,
    [],
    { extra: 1 },
    { corp_code: 126380 },
    { corp_code: '0012638' },
    { start_date: '2026-02-30' },
    { end_date: '2026-13-01' },
    { start_date: '20260101' },
    { start_date: '2026-03-02', end_date: '2026-03-01' },
    { type: 'K' },
    { market: 'Y' },
    { final_only: 'Y' },
    { page: 0 },
    { page_size: 101 },
    { page: 1.5 },
  ]) {
    assert.equal(parseDartInput(LIST, bad, TODAY), null, JSON.stringify(bad));
  }
});

test('limits the window to three months without corp_code', () => {
  assert.notEqual(
    parseDartInput(LIST, { start_date: '2026-02-28' }, '2026-05-31'),
    null,
  );
  assert.equal(
    parseDartInput(LIST, { start_date: '2026-02-27' }, '2026-05-31'),
    null,
  );
  assert.notEqual(
    parseDartInput(
      LIST,
      { start_date: '2026-08-30', end_date: '2026-11-30' },
      TODAY,
    ),
    null,
  );
  assert.equal(
    parseDartInput(
      LIST,
      { start_date: '2026-08-29', end_date: '2026-11-30' },
      TODAY,
    ),
    null,
  );
  assert.notEqual(
    parseDartInput(
      LIST,
      {
        corp_code: '00126380',
        start_date: '2020-01-01',
        end_date: '2026-05-31',
      },
      TODAY,
    ),
    null,
  );
});

test('parses get_company input', () => {
  assert.deepEqual(parseDartInput(COMPANY, { corp_code: '00126380' }), {
    corp_code: '00126380',
  });
  assert.equal(parseDartInput(COMPANY, {}), null);
  assert.equal(parseDartInput(COMPANY, { corp_code: '00126380', x: 1 }), null);
  assert.equal(parseDartInput('dart.unknown', { corp_code: '00126380' }), null);
});

test('list_disclosures calls list.json with the key and parameters', async () => {
  const body = { status: '000', list: [{ corp_code: '00126380' }] };
  const result = await runDart(
    LIST,
    { bgn_de: '20261101', page_no: 1, page_count: 10 },
    { apiKey: 'K' },
    async (url, options) => {
      const parsed = new URL(url);
      assert.equal(
        parsed.origin + parsed.pathname,
        'https://opendart.fss.or.kr/api/list.json',
      );
      assert.equal(parsed.searchParams.get('crtfc_key'), 'K');
      assert.equal(parsed.searchParams.get('bgn_de'), '20261101');
      assert.equal(parsed.searchParams.get('page_count'), '10');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal);
      return Response.json(body);
    },
  );
  assert.deepEqual(result, { status: 200, data: body, providerAttempts: 1 });
});

test('get_company calls company.json', async () => {
  const body = { status: '000', corp_name: '삼성전자' };
  const result = await runDart(
    COMPANY,
    { corp_code: '00126380' },
    { apiKey: 'K' },
    async (url) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, '/api/company.json');
      assert.equal(parsed.searchParams.get('corp_code'), '00126380');
      return Response.json(body);
    },
  );
  assert.deepEqual(result, { status: 200, data: body, providerAttempts: 1 });
});

const answer = (response) => async () =>
  response instanceof Error ? Promise.reject(response) : response.clone();
const cases = [
  [
    '013 on list is an empty page',
    LIST,
    Response.json({ status: '013', message: 'boom' }),
    {
      status: 200,
      data: {
        status: '013',
        page_no: 3,
        page_count: 20,
        total_count: 0,
        total_page: 0,
        list: [],
      },
    },
  ],
  [
    '013 on company is no_data',
    COMPANY,
    Response.json({ status: '013', message: 'boom' }),
    { status: 404, error: 'no_data' },
  ],
  [
    '020 is the daily limit',
    LIST,
    Response.json({ status: '020', message: 'boom' }),
    { status: 429, error: 'provider_rate_limited' },
  ],
  [
    '010 on HTTP 200 is an error',
    LIST,
    Response.json({ status: '010', message: 'boom' }),
    { status: 502, error: 'provider_error' },
  ],
  [
    '800 is an error',
    COMPANY,
    Response.json({ status: '800', message: 'boom' }),
    { status: 502, error: 'provider_error' },
  ],
  [
    'HTTP 500',
    LIST,
    new Response('boom', { status: 500 }),
    { status: 502, error: 'provider_error' },
  ],
  [
    'HTTP 429',
    LIST,
    new Response('boom', { status: 429 }),
    { status: 429, error: 'provider_rate_limited' },
  ],
  [
    'a body that is not JSON',
    LIST,
    new Response('<html>boom</html>', { status: 200 }),
    { status: 502, error: 'provider_error' },
  ],
  [
    'a JSON body without a status',
    LIST,
    Response.json({ message: 'boom' }),
    { status: 502, error: 'provider_error' },
  ],
  [
    'a fetcher that throws',
    COMPANY,
    new Error('boom SECRETKEY'),
    { status: 502, error: 'provider_unavailable' },
  ],
];

test('maps OpenDART statuses', async () => {
  for (const [label, toolId, response, expected] of cases) {
    const params =
      toolId === LIST
        ? { page_no: 3, page_count: 20 }
        : { corp_code: '00126380' };
    const result = await runDart(
      toolId,
      params,
      { apiKey: 'SECRETKEY' },
      answer(response),
    );
    assert.deepEqual(result, { ...expected, providerAttempts: 1 }, label);
  }
});

test("never exposes the key or OpenDART's message", async () => {
  for (const [label, toolId, response] of cases) {
    const params =
      toolId === LIST
        ? { page_no: 1, page_count: 10 }
        : { corp_code: '00126380' };
    const text = JSON.stringify(
      await runDart(toolId, params, { apiKey: 'SECRETKEY' }, answer(response)),
    );
    assert.ok(!text.includes('SECRETKEY'), label);
    assert.ok(!text.includes('boom'), label);
  }
});

test('a start_date after today is refused when end_date is omitted, with or without corp_code', () => {
  assert.equal(
    parseDartInput(LIST, { start_date: '2026-12-10' }, '2026-12-03'),
    null,
  );
  assert.equal(
    parseDartInput(
      LIST,
      { corp_code: '00126380', start_date: '2026-12-10' },
      '2026-12-03',
    ),
    null,
  );
  assert.notEqual(
    parseDartInput(
      LIST,
      { corp_code: '00126380', start_date: '2026-12-03' },
      '2026-12-03',
    ),
    null,
  );
});

const PERIODIC = [
  ['dart.get_financial_accounts', 'fnlttSinglAcnt.json'],
  ['dart.get_financial_statements', 'fnlttSinglAcntAll.json'],
  ['dart.get_financial_ratios', 'fnlttSinglIndx.json'],
  ['dart.get_dividends', 'alotMatter.json'],
  ['dart.get_executives', 'exctvSttus.json'],
  ['dart.get_employees', 'empSttus.json'],
  ['dart.get_largest_shareholders', 'hyslrSttus.json'],
  ['dart.get_capital_changes', 'irdsSttus.json'],
  ['dart.get_treasury_stock', 'tesstkAcqsDspsSttus.json'],
];
const HOLDINGS = [
  ['dart.get_major_holdings', 'majorstock.json'],
  ['dart.get_insider_holdings', 'elestock.json'],
];
const PERIOD = { corp_code: '00126380', year: 2024 };
const extraFor = (toolId) =>
  toolId === 'dart.get_financial_ratios' ? { category: 'profitability' } : {};

test('parses periodic-report input: year and report, annual by default', () => {
  assert.deepEqual(parseDartInput('dart.get_dividends', PERIOD, TODAY), {
    corp_code: '00126380',
    bsns_year: '2024',
    reprt_code: '11011',
  });
  for (const [report, code] of [
    ['annual', '11011'],
    ['half', '11012'],
    ['q1', '11013'],
    ['q3', '11014'],
  ]) {
    assert.equal(
      parseDartInput('dart.get_employees', { ...PERIOD, report }, TODAY)
        .reprt_code,
      code,
    );
  }
  assert.equal(
    parseDartInput('dart.get_dividends', { ...PERIOD, year: 2026 }, TODAY)
      .bsns_year,
    '2026',
  );
});

test('full statements default to consolidated, and ratios need a category', () => {
  assert.equal(
    parseDartInput('dart.get_financial_statements', PERIOD, TODAY).fs_div,
    'CFS',
  );
  assert.equal(
    parseDartInput(
      'dart.get_financial_statements',
      { ...PERIOD, statement: 'separate' },
      TODAY,
    ).fs_div,
    'OFS',
  );
  assert.equal(
    parseDartInput('dart.get_financial_ratios', PERIOD, TODAY),
    null,
  );
  for (const [category, code] of [
    ['profitability', 'M210000'],
    ['stability', 'M220000'],
    ['growth', 'M230000'],
    ['activity', 'M240000'],
  ]) {
    assert.equal(
      parseDartInput(
        'dart.get_financial_ratios',
        { ...PERIOD, category },
        TODAY,
      ).idx_cl_code,
      code,
    );
  }
});

test('rejects invalid periodic-report input', () => {
  for (const [toolId] of PERIODIC) {
    assert.equal(parseDartInput(toolId, null, TODAY), null, toolId);
    for (const bad of [
      { year: 2024 },
      { corp_code: '00126380' },
      { ...PERIOD, year: '2024' },
      { ...PERIOD, year: 2014 },
      { ...PERIOD, year: 2027 },
      { ...PERIOD, year: 2024.5 },
      { ...PERIOD, report: '11011' },
      { ...PERIOD, report: 'q2' },
      { ...PERIOD, extra: 1 },
      { ...PERIOD, corp_code: '126380' },
    ]) {
      assert.equal(
        parseDartInput(toolId, { ...bad, ...extraFor(toolId) }, TODAY),
        null,
        `${toolId} ${JSON.stringify(bad)}`,
      );
    }
  }
  assert.equal(
    parseDartInput(
      'dart.get_financial_statements',
      { ...PERIOD, statement: 'CFS' },
      TODAY,
    ),
    null,
  );
  assert.equal(
    parseDartInput(
      'dart.get_financial_ratios',
      { ...PERIOD, category: 'M210000' },
      TODAY,
    ),
    null,
  );
  assert.equal(
    parseDartInput(
      'dart.get_dividends',
      { ...PERIOD, statement: 'separate' },
      TODAY,
    ),
    null,
  );
});

test('parses holdings input: corp_code only', () => {
  for (const [toolId] of HOLDINGS) {
    assert.deepEqual(parseDartInput(toolId, { corp_code: '00126380' }), {
      corp_code: '00126380',
    });
    assert.equal(
      parseDartInput(toolId, { corp_code: '00126380', year: 2024 }),
      null,
    );
    assert.equal(parseDartInput(toolId, {}), null);
  }
});

test('each new tool calls its OpenDART endpoint with the key and parameters', async () => {
  for (const [toolId, path] of [...PERIODIC, ...HOLDINGS]) {
    const input = HOLDINGS.some(([id]) => id === toolId)
      ? { corp_code: '00126380' }
      : { ...PERIOD, ...extraFor(toolId) };
    const params = parseDartInput(toolId, input, TODAY);
    const body = {
      status: '000',
      message: '정상',
      list: [{ corp_code: '00126380' }],
    };
    const result = await runDart(
      toolId,
      params,
      { apiKey: 'K' },
      async (url, options) => {
        const parsed = new URL(url);
        assert.equal(
          parsed.origin + parsed.pathname,
          `https://opendart.fss.or.kr/api/${path}`,
          toolId,
        );
        assert.equal(parsed.searchParams.get('crtfc_key'), 'K');
        for (const [name, value] of Object.entries(params))
          assert.equal(
            parsed.searchParams.get(name),
            value,
            `${toolId} ${name}`,
          );
        assert.equal(options.redirect, 'error');
        return Response.json(body);
      },
    );
    assert.deepEqual(
      result,
      { status: 200, data: body, providerAttempts: 1 },
      toolId,
    );
  }
});

test('no data on a new tool is an empty list, and errors map as before', async () => {
  for (const [toolId] of [...PERIODIC, ...HOLDINGS]) {
    const run = (response) =>
      runDart(
        toolId,
        { corp_code: '00126380' },
        { apiKey: 'SECRETKEY' },
        answer(response),
      );
    assert.deepEqual(
      await run(Response.json({ status: '013', message: 'boom' })),
      { status: 200, data: { status: '013', list: [] }, providerAttempts: 1 },
      toolId,
    );
    assert.deepEqual(
      await run(Response.json({ status: '020', message: 'boom' })),
      { status: 429, error: 'provider_rate_limited', providerAttempts: 1 },
      toolId,
    );
    const failed = JSON.stringify(
      await run(Response.json({ status: '100', message: 'boom' })),
    );
    assert.ok(
      !failed.includes('boom') &&
        !failed.includes('SECRETKEY') &&
        failed.includes('provider_error'),
      toolId,
    );
  }
});
