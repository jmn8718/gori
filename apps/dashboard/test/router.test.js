import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHash, parseHash } from '../public/js/router.js';

test('parseHash recognises every route', () => {
  for (const hash of ['', '#', '#/', '/'])
    assert.deepEqual(
      parseHash(hash),
      { name: 'overview', params: {}, query: {} },
      JSON.stringify(hash),
    );
  assert.deepEqual(parseHash('#/workspaces'), {
    name: 'workspaces',
    params: {},
    query: {},
  });
  assert.deepEqual(parseHash('#/workspaces/'), {
    name: 'workspaces',
    params: {},
    query: {},
  });
  assert.deepEqual(parseHash('#/workspaces/w1'), {
    name: 'workspace',
    params: { id: 'w1' },
    query: { tab: 'overview' },
  });
  assert.equal(
    parseHash('#/workspaces/w1?tab=integrations').query.tab,
    'integrations',
  );
  for (const gone of ['credentials', 'connections'])
    assert.equal(
      parseHash(`#/workspaces/w1?tab=${gone}`).query.tab,
      'overview',
      gone,
    );
  assert.deepEqual(parseHash('#/executions?workspace=operator&since=7d'), {
    name: 'executions',
    params: {},
    query: { workspace: 'operator', since: '7d' },
  });
  assert.deepEqual(parseHash('#/audit'), {
    name: 'audit',
    params: {},
    query: {},
  });
  assert.equal(parseHash('#/workspaces/w1?tab=members').query.tab, 'members');
  assert.equal(parseHash('#/workspaces/w1?tab=agents').query.tab, 'agents');
  assert.deepEqual(parseHash('#/invite/tok%2Dx'), {
    name: 'invite',
    params: { token: 'tok-x' },
    query: {},
  });
});

test('an unknown tab falls back to overview and unknown routes are notfound', () => {
  assert.equal(parseHash('#/workspaces/w1?tab=evil').query.tab, 'overview');
  // Plans and organizations are a plugin's screens, not core routes.
  for (const hash of [
    '#/nope',
    '#/workspaces/w1/extra',
    '#/executions/1',
    '#/workspaces//keys',
    '#/plans',
    '#/organizations',
    '#/subscriptions',
    '#/organization-invite/tok',
  ])
    assert.equal(parseHash(hash).name, 'notfound', hash);
});

test('ids are decoded, and empty, broken or slash-containing ids are notfound', () => {
  assert.equal(parseHash('#/workspaces/a%20b').params.id, 'a b');
  for (const hash of [
    '#/workspaces/%2F',
    '#/workspaces/a%2Fb',
    '#/workspaces/%E0%A4%A',
  ])
    assert.equal(parseHash(hash).name, 'notfound', hash);
});

test('buildHash encodes ids, omits empty query values and round-trips', () => {
  assert.equal(buildHash('overview'), '#/');
  assert.equal(buildHash('workspaces'), '#/workspaces');
  assert.equal(
    buildHash('workspace', { id: 'a b' }, { tab: 'keys' }),
    '#/workspaces/a%20b?tab=keys',
  );
  assert.equal(
    buildHash(
      'executions',
      {},
      { workspace: '', since: '7d', tool: undefined, outcome: null },
    ),
    '#/executions?since=7d',
  );
  for (const route of [
    { name: 'overview', params: {}, query: {} },
    { name: 'workspaces', params: {}, query: {} },
    { name: 'audit', params: {}, query: { since: '24h' } },
    { name: 'workspace', params: { id: 'a b?c' }, query: { tab: 'keys' } },
    { name: 'executions', params: {}, query: { workspace: 'w', since: '30d' } },
  ]) {
    assert.deepEqual(
      parseHash(buildHash(route.name, route.params, route.query)),
      route,
    );
  }
});

test('the integrations routes are recognised, the connections tab is gone, and the old providers route moves to integrations', () => {
  assert.deepEqual(parseHash('#/integrations'), {
    name: 'integrations',
    params: {},
    query: {},
  });
  assert.deepEqual(parseHash('#/integrations/kakao_search'), {
    name: 'integration',
    params: { id: 'kakao_search' },
    query: {},
  });
  assert.deepEqual(parseHash('#/providers'), {
    name: 'integrations',
    params: {},
    query: {},
    moved: true,
  });
  assert.deepEqual(
    parseHash('#/workspaces/w1/integrations/google?oauth=connected'),
    {
      name: 'workspace-integration',
      params: { id: 'w1', provider: 'google' },
      query: { oauth: 'connected' },
    },
  );
  for (const hash of [
    '#/providers/google',
    '#/integrations/a%2Fb',
    '#/integrations/kakao_search/key',
  ])
    assert.equal(parseHash(hash).name, 'notfound', hash);
  assert.deepEqual(
    [buildHash('integrations'), buildHash('integration', { id: 'a b' })],
    ['#/integrations', '#/integrations/a%20b'],
  );
});
