import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accessOf,
  annotationsOf,
  requiresKey,
  parseIdempotencyKey,
  fingerprintOf,
} from '../src/idempotency.js';

test('a built-in read tool is read, keyless, with read-only hints', () => {
  const tool = { access: 'read' };
  assert.equal(accessOf(tool), 'read');
  assert.equal(requiresKey(tool), false);
  assert.deepEqual(annotationsOf(tool), {
    readOnlyHint: true,
    openWorldHint: true,
  });
});
test('a built-in write tool requires a key and is destructive unless marked otherwise', () => {
  const soft = { access: 'write', destructive: false };
  assert.equal(accessOf(soft), 'write');
  assert.equal(requiresKey(soft), true);
  assert.deepEqual(annotationsOf(soft), {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.equal(annotationsOf({ access: 'write' }).destructiveHint, true);
});
test('a custom tool is read only when its server says readOnlyHint true; it never requires a key', () => {
  const server = { id: 's1', name: 'S' };
  const read = { server, annotations: { readOnlyHint: true } };
  assert.equal(accessOf(read), 'read');
  assert.deepEqual(annotationsOf(read), { readOnlyHint: true });
  for (const tool of [
    { server },
    { server, annotations: { readOnlyHint: 'true' } },
  ]) {
    assert.equal(accessOf(tool), 'write');
    assert.equal(requiresKey(tool), false);
  }
  assert.deepEqual(annotationsOf({ server }), {});
});
test('parseIdempotencyKey accepts visible ASCII up to 255 characters', () => {
  assert.deepEqual(parseIdempotencyKey('a'.repeat(255)), {
    key: 'a'.repeat(255),
  });
  assert.deepEqual(parseIdempotencyKey('k-1~!'), { key: 'k-1~!' });
  assert.deepEqual(parseIdempotencyKey(undefined), {});
  assert.deepEqual(parseIdempotencyKey(null), {});
  for (const bad of ['', 'a'.repeat(256), 'has space', '키', 42, {}]) {
    assert.deepEqual(parseIdempotencyKey(bad), { error: 'invalid_input' });
  }
});
test('the fingerprint ignores key order and the idempotency_key itself', async () => {
  const a = await fingerprintOf('t', { b: 1, a: { d: 2, c: 3 } });
  const b = await fingerprintOf('t', {
    a: { c: 3, d: 2 },
    b: 1,
    idempotency_key: 'k',
  });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, await fingerprintOf('u', { b: 1, a: { d: 2, c: 3 } }));
  assert.notEqual(a, await fingerprintOf('t', { b: 2, a: { d: 2, c: 3 } }));
});
test('the connection label is part of the fingerprint', async () => {
  assert.notEqual(
    await fingerprintOf('t', { query: 'x', connection: 'work' }),
    await fingerprintOf('t', { query: 'x', connection: 'home' }),
  );
});
