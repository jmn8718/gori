import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkApprovalConfig,
  checkApiKeyConfig,
  checkQuotaConfig,
  checkRetentionConfig,
} from '../src/config.js';

test('checkQuotaConfig accepts an unset, empty or non-negative integer default', () => {
  for (const value of [undefined, '', '0', '1000'])
    assert.doesNotThrow(() =>
      checkQuotaConfig({ GORI_DEFAULT_MONTHLY_CALLS: value }),
    );
});
test('checkQuotaConfig rejects anything else, naming the variable but never the value', () => {
  for (const value of ['-1', 'abc', '1.5', '1e3', ' 5', '2147483648']) {
    assert.throws(
      () => checkQuotaConfig({ GORI_DEFAULT_MONTHLY_CALLS: value }),
      (error) => {
        assert.equal(
          error.message,
          'GORI_DEFAULT_MONTHLY_CALLS must be an integer from 0 to 2147483647',
        );
        return true;
      },
    );
  }
});

test('checkApiKeyConfig accepts an unset or 32+ character operator key and rejects a short one without echoing it', () => {
  for (const value of [undefined, '', 'k'.repeat(32)])
    assert.doesNotThrow(() => checkApiKeyConfig({ GORI_API_KEY: value }));
  assert.throws(
    () => checkApiKeyConfig({ GORI_API_KEY: 'short-op' }),
    (error) => {
      assert.ok(
        error.message.startsWith(
          'GORI_API_KEY must be at least 32 characters',
        ) && !error.message.includes('short-op'),
      );
      return true;
    },
  );
});
test('checkRetentionConfig accepts an unset, empty or 1 to 36500 day retention', () => {
  for (const value of [undefined, '', '1', '365', '36500'])
    assert.doesNotThrow(() =>
      checkRetentionConfig({ GORI_RETENTION_DAYS: value }),
    );
});
test('checkRetentionConfig rejects anything else, naming the variable but never the value', () => {
  for (const value of ['0', '-1', 'abc', '1.5', ' 5', '36501', '1e3']) {
    assert.throws(
      () => checkRetentionConfig({ GORI_RETENTION_DAYS: value }),
      (error) => {
        assert.equal(
          error.message,
          'GORI_RETENTION_DAYS must be a whole number of days from 1 to 36500',
        );
        return true;
      },
    );
  }
});

test('checkApprovalConfig rejects other values', () => {
  for (const value of ['required', 'none', undefined, ''])
    assert.doesNotThrow(() =>
      checkApprovalConfig({ GORI_APPROVAL_DEFAULT: value }),
    );
  assert.throws(
    () => checkApprovalConfig({ GORI_APPROVAL_DEFAULT: 'yes' }),
    /GORI_APPROVAL_DEFAULT must be required or none/,
  );
});
