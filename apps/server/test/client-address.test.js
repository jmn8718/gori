import test from 'node:test';
import assert from 'node:assert/strict';
import { clientAddress } from '../src/client-address.js';

const req = (forwarded) => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  socket: { remoteAddress: '10.0.0.1' },
});

test('clientAddress ignores X-Forwarded-For unless GORI_TRUST_PROXY is true', () => {
  assert.equal(clientAddress(req('1.2.3.4'), {}), '10.0.0.1');
  assert.equal(
    clientAddress(req('1.2.3.4'), { GORI_TRUST_PROXY: 'false' }),
    '10.0.0.1',
  );
});

test('clientAddress uses the last X-Forwarded-For entry when trusted', () => {
  const env = { GORI_TRUST_PROXY: 'true' };
  assert.equal(clientAddress(req(' 9.9.9.9 '), env), '9.9.9.9');
  assert.equal(clientAddress(req('1.2.3.4, 10.0.0.9'), env), '10.0.0.9');
});

test('clientAddress falls back to the socket address without a usable header', () => {
  const env = { GORI_TRUST_PROXY: 'true' };
  assert.equal(clientAddress(req(undefined), env), '10.0.0.1');
  assert.equal(clientAddress(req(''), env), '10.0.0.1');
  assert.equal(clientAddress(req('1.2.3.4, '), env), '10.0.0.1');
});

test('clientAddress strips a port and accepts only an IP', () => {
  const env = { GORI_TRUST_PROXY: 'true' };
  assert.equal(
    clientAddress(req('1.1.1.1, 198.51.100.9:40001'), env),
    '198.51.100.9',
  );
  assert.equal(clientAddress(req('[2001:db8::1]:443'), env), '2001:db8::1');
  assert.equal(clientAddress(req('[2001:db8::1]'), env), '2001:db8::1');
  assert.equal(clientAddress(req('2001:db8::1'), env), '2001:db8::1');
  for (const bad of ['garbage', '1.2.3.4:abc', '999.1.1.1', '[nope]:1', 'a:b'])
    assert.equal(clientAddress(req(bad), env), '10.0.0.1');
});

test('clientAddress is never empty', () => {
  const none = { headers: {}, socket: {} };
  assert.equal(clientAddress(none, {}), 'unknown');
  assert.equal(clientAddress(none, { GORI_TRUST_PROXY: 'true' }), 'unknown');
});
