import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPlatformName, platformName } from '../src/config.js';

test('the platform name defaults to Gori and is trimmed', () => {
  assert.equal(platformName({}), 'Gori');
  assert.equal(platformName({ GORI_PLATFORM_NAME: '   ' }), 'Gori');
  assert.equal(platformName({ GORI_PLATFORM_NAME: ' Acme ' }), 'Acme');
});

test('a name over 40 characters or with control characters fails startup, naming the variable but not the value', () => {
  assert.doesNotThrow(() =>
    checkPlatformName({ GORI_PLATFORM_NAME: '에이크미 Cloud' }),
  );
  for (const value of ['x'.repeat(41), 'Ac\nme', 'Ac\u0007me']) {
    assert.throws(
      () => checkPlatformName({ GORI_PLATFORM_NAME: value }),
      (error) =>
        /GORI_PLATFORM_NAME/.test(error.message) &&
        !error.message.includes(value),
    );
  }
});
