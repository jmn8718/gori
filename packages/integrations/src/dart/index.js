// OpenDART (전자공시) reads on the workspace's own API key: one key per OpenDART member, and its terms forbid letting third parties
// use it, so each workspace enters its own.
import { int, list, object, output, str } from '../schema.js';
import { parseDartInput, runDart } from './api.js';
import { newDisclosures } from './trigger.js';

const corp = {
  type: 'string',
  pattern: '^\\d{8}$',
  description: '8-digit DART company code.',
};
const period = {
  corp_code: corp,
  year: {
    type: 'integer',
    minimum: 2015,
    maximum: 9999,
    description:
      'Business year (사업연도), not after the current year. OpenDART has data from 2015.',
  },
  report: {
    type: 'string',
    enum: ['annual', 'half', 'q1', 'q3'],
    default: 'annual',
    description:
      'Which report: annual 사업보고서, half 반기보고서, q1 1분기보고서, q3 3분기보고서.',
  },
};
const reportOutput = output({ status: str, list });
const tool = (
  name,
  title,
  summary,
  description,
  input,
  out = reportOutput,
) => ({
  access: 'read',
  id: `dart.${name}`,
  title,
  summary,
  description,
  input,
  output: out,
  parse: (value) => parseDartInput(`dart.${name}`, value),
  run: ({ input: params, secrets, fetch }) =>
    runDart(`dart.${name}`, params, secrets, fetch),
});
// Periodic-report data (corp_code, year, report): an extra property without a default is required.
const periodic = (name, title, summary, description, properties = {}) =>
  tool(
    name,
    title,
    summary,
    description,
    object({ ...period, ...properties }, [
      'corp_code',
      'year',
      ...Object.keys(properties).filter(
        (key) => !('default' in properties[key]),
      ),
    ]),
  );
// Holdings filings (corp_code only).
const holdings = (name, title, summary, description) =>
  tool(
    name,
    title,
    summary,
    description,
    object({ corp_code: corp }, ['corp_code']),
  );
const date = (description) => ({
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description,
});

export default {
  id: 'dart',
  contract: 1,
  kind: 'own_key_only',
  name: { en: 'OpenDART', ko: 'OpenDART (전자공시)' },
  description: {
    en: "Search corporate disclosures filed with Korea's Financial Supervisory Service (DART) and read company profiles.",
    ko: '금융감독원 전자공시(DART)에 제출된 공시를 검색하고 기업개황을 조회합니다.',
  },
  hint: {
    en: "OpenDART's terms do not allow sharing one key, so each workspace enters its own on the OpenDART page of its Integrations tab.",
    ko: 'OpenDART 약관은 키 공유를 허용하지 않으므로 각 워크스페이스가 연동 탭의 OpenDART 페이지에서 자체 키를 입력합니다.',
  },
  credentials: [
    {
      name: 'apiKey',
      label: { en: 'API key', ko: 'API 키' },
      hint: {
        en: 'Request one at OpenDART (opendart.fss.or.kr): 인증키 신청/관리.',
        ko: 'OpenDART(opendart.fss.or.kr)의 인증키 신청/관리에서 발급받으세요.',
      },
    },
  ],
  tools: [
    tool(
      'list_disclosures',
      'OpenDART disclosure search',
      'Search Korean corporate disclosures filed with the FSS (DART). Without corp_code, the date range is at most 3 months.',
      '전자공시 검색',
      object({
        corp_code: {
          type: 'string',
          pattern: '^\\d{8}$',
          description:
            '8-digit DART company code; omit to search every company (then at most 3 months).',
        },
        start_date: date(
          'First filing date, YYYY-MM-DD. Defaults to end_date.',
        ),
        end_date: date(
          'Last filing date, YYYY-MM-DD. Defaults to today (KST).',
        ),
        type: {
          type: 'string',
          enum: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'],
          description:
            'Disclosure type: A 정기공시, B 주요사항보고, C 발행공시, D 지분공시, E 기타공시, F 외부감사관련, G 펀드공시, H 자산유동화, I 거래소공시, J 공정위공시.',
        },
        market: {
          type: 'string',
          enum: ['kospi', 'kosdaq', 'konex', 'other'],
          description: 'Market of the filing company.',
        },
        final_only: {
          type: 'boolean',
          description: 'Only final reports (drops superseded versions).',
        },
        page: {
          type: 'integer',
          minimum: 1,
          maximum: 99999,
          default: 1,
          description: 'Result page.',
        },
        page_size: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 10,
          description: 'Results per page.',
        },
      }),
      output({
        status: str,
        page_no: int,
        page_count: int,
        total_count: int,
        total_page: int,
        list,
      }),
    ),
    tool(
      'get_company',
      'OpenDART company overview',
      'Company profile from DART by its 8-digit corp_code (found in disclosure search results).',
      '기업개황',
      object(
        {
          corp_code: {
            type: 'string',
            pattern: '^\\d{8}$',
            description: '8-digit DART company code.',
          },
        },
        ['corp_code'],
      ),
      output({
        status: str,
        corp_code: str,
        corp_name: str,
        stock_code: str,
        ceo_nm: str,
      }),
    ),
    periodic(
      'get_financial_accounts',
      'OpenDART key financial accounts',
      'Key accounts (revenue, operating profit, net income, assets, liabilities, equity) from a periodic report, consolidated and separate, with prior-period figures.',
      '단일회사 주요계정',
    ),
    periodic(
      'get_financial_statements',
      'OpenDART full financial statements',
      'Every account of the financial statements (balance sheet, income, comprehensive income, cash flow, equity changes) from a periodic report.',
      '단일회사 전체 재무제표',
      {
        statement: {
          type: 'string',
          enum: ['consolidated', 'separate'],
          default: 'consolidated',
          description:
            'consolidated 연결재무제표 or separate 재무제표. A company without subsidiaries files only separate statements.',
        },
      },
    ),
    periodic(
      'get_financial_ratios',
      'OpenDART financial ratios',
      'Key financial ratios in one category (for example ROE, debt ratio) from a periodic report. Available from the Q3 2023 report.',
      '단일회사 주요 재무지표',
      {
        category: {
          type: 'string',
          enum: ['profitability', 'stability', 'growth', 'activity'],
          description:
            'Ratio category: profitability 수익성 (ROE, margins), stability 안정성 (debt ratio), growth 성장성, activity 활동성 (turnover).',
        },
      },
    ),
    periodic(
      'get_dividends',
      'OpenDART dividends',
      'Dividend details (per-share dividend, payout ratio, yield) from a periodic report.',
      '배당에 관한 사항',
    ),
    periodic(
      'get_executives',
      'OpenDART executives',
      'Executives (name, position, career, tenure) listed in a periodic report.',
      '임원 현황',
    ),
    periodic(
      'get_employees',
      'OpenDART employees',
      'Employee headcount, average tenure and average pay, by division, from a periodic report.',
      '직원 현황',
    ),
    periodic(
      'get_largest_shareholders',
      'OpenDART largest shareholders',
      'The largest shareholder and related parties, with shares held and stakes, from a periodic report.',
      '최대주주 현황',
    ),
    periodic(
      'get_capital_changes',
      'OpenDART capital changes',
      'Share issues and capital reductions recorded in a periodic report.',
      '증자(감자) 현황',
    ),
    periodic(
      'get_treasury_stock',
      'OpenDART treasury stock',
      'Treasury stock acquired, disposed of and held, from a periodic report.',
      '자기주식 취득 및 처분 현황',
    ),
    holdings(
      'get_major_holdings',
      'OpenDART large holdings',
      "Large-holding reports (5% rule) filed on the company's shares, with holders and stakes.",
      '대량보유 상황보고',
    ),
    holdings(
      'get_insider_holdings',
      'OpenDART insider holdings',
      "Ownership reports by the company's executives and major shareholders.",
      '임원·주요주주 소유보고',
    ),
  ],
  triggers: [newDisclosures],
};
