import test from 'node:test';
import assert from 'node:assert/strict';
import { legacyCredentialVariables } from '../src/config.js';

test('legacyCredentialVariables names the old provider key variables that are still set, never their values', () => {
  assert.deepEqual(
    legacyCredentialVariables({ KAKAO_REST_API_KEY: 'x', NAVER_CLIENT_ID: '' }),
    ['KAKAO_REST_API_KEY'],
  );
  assert.deepEqual(
    legacyCredentialVariables({
      NAVER_CLIENT_ID: 'a',
      NAVER_CLIENT_SECRET: 'b',
      KAKAO_REST_API_KEY: 'c',
      OPENDART_API_KEY: 'd',
    }),
    [
      'NAVER_CLIENT_ID',
      'NAVER_CLIENT_SECRET',
      'KAKAO_REST_API_KEY',
      'OPENDART_API_KEY',
    ],
  );
  assert.deepEqual(legacyCredentialVariables({}), []);
});
