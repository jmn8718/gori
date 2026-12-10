import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPublicUrl } from '../src/config.js';

test('checkPublicUrl accepts an unset, empty or http(s) origin', () => {
  for (const value of [
    undefined,
    '',
    'https://gori.example',
    'https://gori.example/',
    'http://localhost:3000',
  ])
    assert.doesNotThrow(
      () => checkPublicUrl({ GORI_PUBLIC_URL: value }),
      String(value),
    );
});
test('checkPublicUrl rejects anything else, naming the variable but never the value', () => {
  for (const value of [
    'ftp://x',
    'https://x/path',
    'https://user:pw@x.example',
    'nonsense',
    'https://x/?q=1',
  ]) {
    assert.throws(
      () => checkPublicUrl({ GORI_PUBLIC_URL: value }),
      (error) => {
        assert.equal(
          error.message,
          'GORI_PUBLIC_URL must be an http(s) URL without a path',
        );
        assert.ok(!error.message.includes(value) || value === '');
        return true;
      },
    );
  }
});
