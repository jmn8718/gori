// Kakao Local keyword and address search on a platform key (the admin's) or the workspace's own Kakao REST API key.
// Live calls only: Local API results are never stored.
import { list, object, output } from '../schema.js';

const input = object(
  { query: { type: 'string', minLength: 1, maxLength: 200 } },
  ['query'],
);
const result = output({ meta: { type: 'object' }, documents: list });
const parse = (input) =>
  !input ||
  typeof input.query !== 'string' ||
  !input.query.trim() ||
  input.query.length > 200 ||
  Object.keys(input).some((key) => key !== 'query')
    ? null
    : { query: input.query.trim() };

// Kakao's body is never forwarded: failures become stable codes.
const search =
  (endpoint) =>
  async ({ input, secrets, fetch }) => {
    const url = new URL(
      `https://dapi.kakao.com/v2/local/search/${endpoint}.json`,
    );
    url.searchParams.set('query', input.query);
    try {
      const response = await fetch(url, {
        headers: { Authorization: `KakaoAK ${secrets.restApiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const failed = {
        status: 502,
        error: 'provider_error',
        providerAttempts: 1,
      };
      if (response.status === 429)
        return {
          status: 429,
          error: 'provider_rate_limited',
          providerAttempts: 1,
        };
      if (!response.ok) return failed;
      let data;
      try {
        data = await response.json();
      } catch {
        return failed;
      }
      return data && typeof data === 'object' && !Array.isArray(data)
        ? { status: 200, data, providerAttempts: 1 }
        : failed;
    } catch {
      return {
        status: 502,
        error: 'provider_unavailable',
        providerAttempts: 1,
      };
    }
  };

export default {
  id: 'kakao_search',
  contract: 1,
  kind: 'platform_key',
  name: { en: 'Kakao Search', ko: '카카오 검색' },
  description: {
    en: 'Search places across Korea by keyword, and addresses for their coordinates, with Kakao Local.',
    ko: '카카오 로컬로 전국의 장소를 키워드로 검색하고 주소의 좌표를 찾습니다.',
  },
  credentials: [
    {
      name: 'restApiKey',
      label: { en: 'REST API key', ko: 'REST API 키' },
      hint: {
        en: 'Kakao Developers (developers.kakao.com): My Application → App Keys → REST API key.',
        ko: '카카오 디벨로퍼스(developers.kakao.com): 내 애플리케이션 → 앱 키 → REST API 키.',
      },
    },
  ],
  tools: [
    {
      access: 'read',
      id: 'kakao_search.search_places',
      title: 'Kakao place search',
      summary: 'Search places in Korea by keyword on Kakao.',
      description: '카카오 장소 검색',
      input,
      output: result,
      parse,
      run: search('keyword'),
    },
    {
      access: 'read',
      id: 'kakao_search.search_address',
      title: 'Kakao address search',
      summary:
        'Look up a Korean address on Kakao and get its coordinates (x is longitude, y is latitude).',
      description: '카카오 주소 검색 (주소 → 좌표)',
      input,
      output: result,
      parse,
      run: search('address'),
    },
  ],
};
