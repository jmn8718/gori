import test from 'node:test';
import assert from 'node:assert/strict';
import { AdminError } from '../src/admin/errors.js';
import { ADMIN_ACTIONS, authorize } from '../src/admin/authorize.js';
import { decodeCursor, encodeCursor } from '../src/admin/cursor.js';
import {
  parseExpiry,
  parseGroupBy,
  parseEmail,
  parseId,
  parseLimit,
  parseName,
  parseTime,
  parseUserName,
} from '../src/admin/input.js';

const owner = { kind: 'admin', actor: 'admin-key', role: 'owner' };
const invalid = { name: 'AdminError', code: 'invalid_input' };

test('authorize allows the owner for every action', () => {
  for (const action of ADMIN_ACTIONS)
    assert.doesNotThrow(() => authorize(owner, action), action);
});
test('authorize denies other roles and non-admin principals with forbidden', () => {
  for (const principal of [
    { ...owner, role: 'viewer' },
    { ...owner, kind: 'workspace' },
    null,
    undefined,
    {},
  ]) {
    assert.throws(() => authorize(principal, 'workspace.read'), {
      name: 'AdminError',
      code: 'forbidden',
    });
  }
});
test('authorize throws TypeError for an unknown action name', () => {
  assert.throws(() => authorize(owner, 'workspace.explode'), TypeError);
});
test('the action list covers every service method', () => {
  assert.deepEqual([...ADMIN_ACTIONS].sort(), [
    'api_key.create',
    'api_key.read',
    'api_key.revoke',
    'audit.read',
    'connection.approval_signin.set',
    'connection.delete',
    'connection.read',
    'connection.rename',
    'connection.scopes.set',
    'connection.start',
    'credential.delete',
    'credential.read',
    'credential.rotate',
    'credential.set',
    'execution.read',
    'integration.key.delete',
    'integration.key.set',
    'integration.read',
    'me.read',
    'member.add',
    'member.code.read',
    'member.invite',
    'member.read',
    'member.remove',
    'oauth_provider.delete',
    'oauth_provider.read',
    'oauth_provider.set',
    'provider.read',
    'quota.set',
    'trigger.read',
    'trigger.set',
    'usage.read',
    'webhook.delete',
    'webhook.read',
    'webhook.rotate',
    'webhook.set',
    'webhook.test',
    'workspace.approval.decide',
    'workspace.approval.read',
    'workspace.approval_policy.read',
    'workspace.approval_policy.set',
    'workspace.create',
    'workspace.integration.set',
    'workspace.mcp_server.delete',
    'workspace.mcp_server.read',
    'workspace.mcp_server.set',
    'workspace.oauth_app.delete',
    'workspace.oauth_app.read',
    'workspace.oauth_app.set',
    'workspace.read',
    'workspace.rename',
  ]);
});

test('AdminError carries a stable code', () => {
  const error = new AdminError('not_found', 'Workspace not found');
  assert.ok(error instanceof Error);
  assert.deepEqual(
    [error.name, error.code, error.message],
    ['AdminError', 'not_found', 'Workspace not found'],
  );
});

test('cursor round-trips and is url-safe', () => {
  const cursor = { t: '2026-11-01T10:00:00.000Z', id: 'a/b+c' };
  const text = encodeCursor(cursor, 'audit');
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeCursor(text, 'audit'), cursor);
  assert.equal(decodeCursor(undefined, 'audit'), null);
  assert.equal(decodeCursor('', 'audit'), null);
});
test('a cursor only works on the list that produced it', () => {
  const text = encodeCursor({ t: 'T', id: 'I' }, 'workspaces');
  for (const kind of ['audit', 'executions'])
    assert.throws(() => decodeCursor(text, kind), invalid, kind);
});
test('control characters in cursor fields, ids and names are invalid_input', () => {
  for (const bad of ['a\u0000b', 'a\nb', '\u007f', '\u0085']) {
    assert.throws(
      () => decodeCursor(encodeCursor({ t: 'T', id: bad }, 'audit'), 'audit'),
      invalid,
    );
    assert.throws(
      () => decodeCursor(encodeCursor({ t: bad, id: 'I' }, 'audit'), 'audit'),
      invalid,
    );
    assert.throws(() => parseId(bad), invalid);
    assert.throws(() => parseName(bad), invalid);
  }
});
test('decodeCursor rejects non-base64url, non-JSON and wrong field types', () => {
  const encode = (value) => btoa(JSON.stringify(value)).replace(/=+$/, '');
  for (const bad of [
    '!!!',
    'not base64url?',
    btoa('not json'),
    encode({ k: 'audit', t: 1, id: 'x' }),
    encode({ k: 'audit', t: 'x' }),
    encode({ t: 'x', id: 'y' }),
    encode([]),
    encode('x'),
    encode(null),
  ]) {
    assert.throws(() => decodeCursor(bad, 'audit'), invalid, bad);
  }
});

test('parseLimit clamps and rejects', () => {
  assert.equal(parseLimit(undefined), 50);
  assert.equal(parseLimit('25'), 25);
  assert.equal(parseLimit(7), 7);
  assert.equal(parseLimit('100000'), 200);
  assert.equal(parseLimit('1000', { max: 1000 }), 1000);
  for (const bad of ['0', '-1', 'abc', '1.5', '', '1e3x'])
    assert.throws(() => parseLimit(bad), invalid, bad);
});

test('parseTime accepts ISO and relative forms and rejects others', () => {
  const now = new Date('2026-11-10T12:00:00.000Z');
  assert.equal(parseTime(undefined, now), undefined);
  assert.equal(parseTime('2026-11-08', now), '2026-11-08T00:00:00.000Z');
  assert.equal(
    parseTime('2026-11-08T10:00:00+09:00', now),
    '2026-11-08T01:00:00.000Z',
  );
  assert.equal(parseTime('7d', now), '2026-11-03T12:00:00.000Z');
  assert.equal(parseTime('12h', now), '2026-11-10T00:00:00.000Z');
  for (const bad of [
    'Nov 8',
    '1',
    '2026-02-30',
    '2026-11-08T10:00',
    '7w',
    '200000000d',
    '',
    5,
  ])
    assert.throws(() => parseTime(bad, now), invalid, String(bad));
});

test('parseGroupBy defaults to day and rejects unknown values', () => {
  assert.equal(parseGroupBy(undefined), 'day');
  for (const ok of ['day', 'tool', 'outcome', 'workspace', 'client'])
    assert.equal(parseGroupBy(ok), ok);
  assert.throws(() => parseGroupBy('hour'), invalid);
});

test('parseName trims and enforces 1–100 characters', () => {
  assert.equal(parseName('  Acme  '), 'Acme');
  assert.equal(parseName('x'.repeat(100)), 'x'.repeat(100));
  for (const bad of ['', '   ', 'x'.repeat(101), 5, null, undefined])
    assert.throws(() => parseName(bad), invalid);
});

test('parseId requires a short non-empty string and never echoes it', () => {
  assert.equal(parseId('abc'), 'abc');
  for (const bad of ['', 'x'.repeat(129), 5, undefined])
    assert.throws(() => parseId(bad), invalid);
  try {
    parseId('x'.repeat(129));
  } catch (error) {
    assert.ok(!error.message.includes('xxxxxxxxxx'));
  }
});

test('expires_at must be a future timestamp', () => {
  const now = new Date('2026-12-02T00:00:00Z');
  assert.equal(parseExpiry(undefined, now), null);
  assert.equal(parseExpiry(null, now), null);
  assert.equal(parseExpiry('2027-01-01', now), '2027-01-01T00:00:00.000Z');
  assert.equal(
    parseExpiry('2027-01-01T09:00:00+09:00', now),
    '2027-01-01T00:00:00.000Z',
  );
  assert.equal(
    parseExpiry('2027-01-01T09:00Z', now),
    '2027-01-01T09:00:00.000Z',
  );
  assert.equal(
    parseExpiry('9999-12-31T23:59:59.999Z', now),
    '9999-12-31T23:59:59.999Z',
  );
  // No offset would mean server-local time, which differs between Node and the Worker; past year 9999 the
  // stored string sorts before every real timestamp, so the key would never work.
  for (const bad of [
    '2026-12-01T23:59:59Z',
    '2026-12-02T00:00:00Z',
    'tomorrow',
    42,
    '',
    '2027-01-01T09:00',
    'Jan 1 2030',
    '+010000-01-01T00:00:00Z',
    '9999-12-31T23:00:00-05:00',
  ]) {
    assert.throws(
      () => parseExpiry(bad, now),
      (error) => error.name === 'AdminError' && error.code === 'invalid_input',
      String(bad),
    );
  }
});
test('names count code points, not UTF-16 units, and emails and names refuse C1 controls', () => {
  assert.equal(parseName('😀'.repeat(100)), '😀'.repeat(100));
  assert.throws(() => parseName('😀'.repeat(101)), invalid);
  assert.equal(parseUserName('😀'.repeat(100)), '😀'.repeat(100));
  assert.throws(() => parseUserName('😀'.repeat(101)), invalid);
  assert.throws(() => parseEmail('a\u0085@b.test'), invalid);
  assert.throws(() => parseName('a\u0085b'), invalid);
  assert.throws(() => parseUserName('a\u0085b'), invalid);
});
