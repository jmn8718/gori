import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAdminConfig, resolveAdminPrincipal } from '../src/admin/auth.js';

const KEY = 'a'.repeat(40);
const env = { GORI_ADMIN_KEY: KEY };
const request = (header) =>
  new Request('https://gori.test/v1/admin/me', {
    headers: header === undefined ? {} : { authorization: header },
  });

test('the resolver accepts the admin key and nothing else', async () => {
  assert.deepEqual(await resolveAdminPrincipal(request(`Bearer ${KEY}`), env), {
    kind: 'admin',
    actor: 'admin-key',
    role: 'owner',
  });
  assert.equal(
    await resolveAdminPrincipal(request(`Bearer ${'b'.repeat(40)}`), env),
    null,
  );
  assert.equal(
    await resolveAdminPrincipal(request(`Bearer ${KEY}x`), env),
    null,
  );
  assert.equal(
    await resolveAdminPrincipal(request(`Bearer ${KEY.slice(0, -1)}`), env),
    null,
  );
});

test('the resolver rejects missing and malformed headers', async () => {
  for (const header of [
    undefined,
    '',
    'Bearer',
    'Bearer ',
    `Bearer  ${KEY}`,
    `bearer ${KEY}`,
    `Basic ${KEY}`,
    KEY,
    `Bearer ${KEY} extra`,
  ]) {
    assert.equal(
      await resolveAdminPrincipal(request(header), env),
      null,
      String(header),
    );
  }
});

test('the resolver returns null when GORI_ADMIN_KEY is unset or empty', async () => {
  assert.equal(await resolveAdminPrincipal(request('Bearer '), {}), null);
  assert.equal(
    await resolveAdminPrincipal(request('Bearer x'), { GORI_ADMIN_KEY: '' }),
    null,
  );
});

test('checkAdminConfig accepts an unset key and a good key', () => {
  assert.doesNotThrow(() => checkAdminConfig({}));
  assert.doesNotThrow(() => checkAdminConfig({ GORI_ADMIN_KEY: '' }));
  assert.doesNotThrow(() =>
    checkAdminConfig({ GORI_ADMIN_KEY: KEY, GORI_API_KEY: 'different' }),
  );
});

test('checkAdminConfig rejects whitespace, which could never match a bearer token', () => {
  for (const key of [
    `${'a'.repeat(40)} `,
    `${'a'.repeat(20)} ${'b'.repeat(20)}`,
    `${'a'.repeat(40)}\n`,
  ]) {
    assert.throws(
      () => checkAdminConfig({ GORI_ADMIN_KEY: key }),
      /GORI_ADMIN_KEY must not contain whitespace/,
    );
  }
});

test('checkAdminConfig rejects short, equal-to-tool-key and workspace-key-shaped values without echoing them', () => {
  const secret = 'S3CRET-short-key';
  const workspaceShaped = `gori_${'a'.repeat(64)}`;
  for (const config of [
    { GORI_ADMIN_KEY: secret },
    { GORI_ADMIN_KEY: KEY, GORI_API_KEY: KEY },
    { GORI_ADMIN_KEY: workspaceShaped },
  ]) {
    assert.throws(
      () => checkAdminConfig(config),
      (error) => {
        assert.match(error.message, /GORI_ADMIN_KEY/);
        assert.ok(
          !error.message.includes(secret) &&
            !error.message.includes(KEY) &&
            !error.message.includes(workspaceShaped),
          error.message,
        );
        return true;
      },
    );
  }
});
