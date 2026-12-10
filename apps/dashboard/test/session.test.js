import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession } from '../public/js/session.js';

const memoryStorage = () => {
  const data = new Map();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    data,
  };
};

test('the key is stored under gori-admin-key and cleared on demand', () => {
  const storage = memoryStorage();
  const session = createSession(storage);
  assert.equal(session.getKey(), null);
  session.setKey('secret-key');
  assert.equal(session.getKey(), 'secret-key');
  assert.deepEqual([...storage.data.keys()], ['gori-admin-key']);
  session.clear();
  assert.equal(session.getKey(), null);
  assert.equal(storage.data.size, 0);
});

test('a storage that throws still works for the life of the page', () => {
  const broken = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  const session = createSession(broken);
  assert.equal(session.getKey(), null);
  session.setKey('k');
  assert.equal(session.getKey(), 'k');
  session.clear();
  assert.equal(session.getKey(), null);
});
