import test from 'node:test';
import assert from 'node:assert/strict';
import {
  approvalOf,
  approvable,
  approverOf,
  approvalBody,
  APPROVAL_TTL_MS,
} from '../src/approvals.js';
import { oauthProviders } from '../src/oauth/providers.js';

const write = (provider, approval = 'required') => ({
  id: `${provider}.do`,
  access: 'write',
  approval,
  connection: { provider },
});

test('approvalOf uses the policy, then the catalog default; reads and custom tools never need approval', () => {
  assert.equal(approvalOf(write('kakao'), {}), 'required');
  assert.equal(approvalOf(write('kakao'), { 'kakao.do': 'none' }), 'none');
  assert.equal(
    approvalOf(
      { id: 'kakao.get', access: 'read', connection: { provider: 'kakao' } },
      { 'kakao.get': 'required' },
    ),
    'none',
  );
  assert.equal(
    approvalOf(
      { id: 'x.y', server: 's', annotations: {} },
      { 'x.y': 'required' },
    ),
    'none',
  );
});

test('approvable is true for gmail, youtube, instagram, kakao and naver tools and false for custom tools', () => {
  for (const provider of ['kakao', 'naver', 'google', 'instagram'])
    assert.equal(approvable(write(provider)), true, provider);
  assert.equal(approvable(write('dart')), false);
  assert.equal(approvable({ id: 'x.y', access: 'write' }), false);
  assert.equal(approvable({ ...write('kakao'), server: 's' }), false);
});

test('provider re-login parameters', () => {
  assert.deepEqual(oauthProviders.kakao.reauthParams, { prompt: 'login' });
  assert.deepEqual(oauthProviders.naver.reauthParams, {
    auth_type: 'reauthenticate',
  });
  assert.deepEqual(oauthProviders.instagram.reauthParams, {
    force_reauth: 'true',
  });
  assert.deepEqual(oauthProviders.google.approvalParams, {
    prompt: 'select_account',
  });
});

test('approvalBody maps the row and shows expired for a stale pending row', () => {
  const row = {
    id: 'a1',
    toolId: 'kakao.do',
    status: 'pending',
    expiresAt: '1970-01-01T00:00:01.000Z',
    executionId: null,
    errorCode: null,
  };
  assert.deepEqual(approvalBody(row, 500), {
    approval_id: 'a1',
    status: 'pending',
    tool_id: 'kakao.do',
    approver: 'owner',
    expires_at: '1970-01-01T00:00:01.000Z',
  });
  assert.equal(approvalBody(row, 2000).status, 'expired');
  assert.deepEqual(
    approvalBody(
      {
        ...row,
        status: 'approved',
        executionId: 'e1',
        errorCode: 'provider_error',
      },
      2000,
    ),
    {
      approval_id: 'a1',
      status: 'approved',
      tool_id: 'kakao.do',
      approver: 'owner',
      expires_at: '1970-01-01T00:00:01.000Z',
      execution_id: 'e1',
      error: 'provider_error',
    },
  );
  assert.equal(APPROVAL_TTL_MS, 900000);
});

test('a write with neither a policy nor a catalog default needs approval (fails closed)', () => {
  assert.equal(
    approvalOf(
      { id: 'kakao.do', access: 'write', connection: { provider: 'kakao' } },
      {},
    ),
    'required',
  );
});

test('approvalOf uses tool policy, then workspace default, then instance default, then catalog', () => {
  const tool = { id: 'x.w', access: 'write', approval: 'none' };
  assert.equal(
    approvalOf(tool, { 'x.w': 'none', '*': 'required' }, 'required'),
    'none',
  );
  assert.equal(approvalOf(tool, { '*': 'required' }, 'none'), 'required');
  assert.equal(approvalOf(tool, {}, 'required'), 'required');
  assert.equal(approvalOf(tool, {}, undefined), 'none');
  assert.equal(
    approvalOf({ id: 'x.r', access: 'read' }, { '*': 'required' }),
    'none',
  );
  assert.equal(
    approvalOf({ ...tool, server: 's' }, { '*': 'required' }),
    'none',
  );
});

test('approverOf: the account owner for OAuth tools with a forced sign-in, members for key-based tools, else nobody', () => {
  const keyed = (provider) => ({
    id: `${provider}.do`,
    provider,
    access: 'write',
    approval: 'required',
  });
  assert.equal(approverOf(write('kakao')), 'owner');
  assert.equal(approverOf(keyed('dart')), 'members');
  assert.equal(approverOf(keyed('kakao_search')), 'members');
  assert.equal(approvable(keyed('dart')), true);
  assert.equal(
    approverOf(write('dart')),
    null,
    'a dart tool that asks for an OAuth connection has no approver',
  );
  assert.equal(
    approverOf(keyed('gmail')),
    null,
    'an OAuth integration without a connection has no approver',
  );
  assert.equal(approverOf({ ...keyed('dart'), server: 's' }), null);
  assert.equal(approverOf({ id: 'x.y', access: 'write' }), null);
});

test('approvalBody says who approves; rows from before #77 read as the owner', () => {
  const row = {
    id: 'apr_1',
    status: 'pending',
    toolId: 't',
    expiresAt: '2999-01-01T00:00:00.000Z',
  };
  assert.equal(approvalBody(row).approver, 'owner');
  assert.equal(
    approvalBody({ ...row, approver: 'members' }).approver,
    'members',
  );
});
