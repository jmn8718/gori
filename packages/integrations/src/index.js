// Gori's built-in integrations, in the order the dashboard and the tool listings show them. Each follows core's integration
// contract (docs/development.md, "Adding an integration"); pass the list to createHandler as `integrations`.
import kakaoSearch from './kakao_search/index.js';
import dart from './dart/index.js';
import gmail from './gmail/index.js';
import youtube from './youtube/index.js';
import instagram from './instagram/index.js';
import kakao from './kakao/index.js';
import naver from './naver/index.js';

const all = [kakaoSearch, dart, gmail, youtube, instagram, kakao, naver];
// Core's BUILT_IN mark (catalog.js): lets these declare internal features such as triggers.
for (const integration of all) integration[Symbol.for('gori.built_in')] = true;

export { kakaoSearch, dart, gmail, youtube, instagram, kakao, naver };
export default all;
