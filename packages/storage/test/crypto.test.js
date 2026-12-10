import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseKeyRing,
  generateKey,
  CredentialUnavailableError,
} from '../src/crypto.js';

const [a, b] = [generateKey(), generateKey()];
const aad = 'gori:provider_credentials:v1:w:naver';

test('round-trips with the primary key', async () => {
  const ring = await parseKeyRing(`k2:${a},k1:${b}`);
  const result = await ring.encrypt('x', aad);
  assert.equal(result.keyId, 'k2');
  assert.equal(ring.primaryKeyId, 'k2');
  assert.equal(await ring.decrypt(result, aad), 'x');
});

test('decrypts with a secondary key', async () => {
  const old = await parseKeyRing(`k1:${b}`);
  const result = await old.encrypt('x', aad);
  const ring = await parseKeyRing(`k2:${a},k1:${b}`);
  assert.equal(await ring.decrypt(result, aad), 'x');
});

test('wrong AAD fails', async () => {
  const ring = await parseKeyRing(`k1:${a}`);
  const result = await ring.encrypt('x', aad);
  await assert.rejects(ring.decrypt(result, 'other'), {
    name: 'CredentialUnavailableError',
  });
});

test('unknown key id fails', async () => {
  const ring = await parseKeyRing(`k1:${a}`);
  const result = await ring.encrypt('x', aad);
  await assert.rejects(
    ring.decrypt({ ...result, keyId: 'gone' }, aad),
    (error) => {
      assert.ok(error instanceof CredentialUnavailableError);
      assert.equal(error.keyId, 'gone');
      return true;
    },
  );
});

test('tampered ciphertext fails', async () => {
  const ring = await parseKeyRing(`k1:${a}`);
  const { keyId, ciphertext } = await ring.encrypt('x', aad);
  const index = 20;
  const flipped =
    ciphertext.slice(0, index) +
    (ciphertext[index] === 'A' ? 'B' : 'A') +
    ciphertext.slice(index + 1);
  await assert.rejects(ring.decrypt({ keyId, ciphertext: flipped }, aad), {
    name: 'CredentialUnavailableError',
  });
});

test('same plaintext yields different ciphertext', async () => {
  const ring = await parseKeyRing(`k1:${a}`);
  assert.notEqual(
    (await ring.encrypt('x', aad)).ciphertext,
    (await ring.encrypt('x', aad)).ciphertext,
  );
});

test('rejects malformed specs without echoing key material', async () => {
  for (const spec of [
    '',
    'k1',
    'k1:short',
    `bad id!:${a}`,
    `k1:${a},k1:${b}`,
    'k1:not base64!',
  ]) {
    await assert.rejects(parseKeyRing(spec), (error) => {
      assert.ok(error instanceof TypeError, spec);
      assert.ok(
        !error.message.includes(a) &&
          !error.message.includes(b) &&
          !error.message.includes('short'),
        error.message,
      );
      return true;
    });
  }
  await assert.rejects(parseKeyRing('k1:short'), /entry 1/);
  await assert.rejects(parseKeyRing(`k1:${a},k1:${b}`), /entry 2/);
});

test('tolerates whitespace and trailing commas', async () => {
  const ring = await parseKeyRing(` k2:${a} , k1:${b} ,`);
  assert.equal(ring.primaryKeyId, 'k2');
});

test('generateKey returns 32 bytes', () => {
  assert.equal(atob(generateKey()).length, 32);
});
