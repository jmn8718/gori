// Core's connection resolver against the built-in tools' scopes (moved from the Gmail and YouTube tests with the integrations).
import test from 'node:test';
import assert from 'node:assert/strict';
import { tools } from '../src/tools.js';
import { scriptedFetcher, jsonResponse } from './oauth-helpers.js';

// What run.js asks the resolver for: the tool's connection, within the tool's own integration.
const want = (id) => {
  const tool = tools.find((entry) => entry.id === id);
  return { ...tool.connection, integration: tool.provider };
};

const FORCE_SSL = 'https://www.googleapis.com/auth/youtube.force-ssl';

test('a Gmail write tool on a connection without its scope is connection_scope_missing', async () => {
  const { createConnectionResolver } = await import('../src/connections.js');
  const { GMAIL, fakeStore } = await import('./oauth-helpers.js');
  const store = fakeStore();
  await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'w@x',
    scopes: ['openid', 'email', GMAIL],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  const resolve = (id) =>
    createConnectionResolver({
      store,
      env: {},
      workspaceId: 'w1',
      fetcher: scriptedFetcher(() => jsonResponse({})),
      log: () => {},
    }).resolve(want(id));
  for (const id of [
    'gmail.send_email',
    'gmail.forward_message',
    'gmail.trash_message',
  ])
    assert.deepEqual(
      await resolve(id),
      { ok: false, status: 409, error: 'connection_scope_missing' },
      id,
    );
});

test('forward on a connection with gmail.send but not gmail.readonly is connection_scope_missing and calls nothing', async () => {
  const { createConnectionResolver } = await import('../src/connections.js');
  const { fakeStore } = await import('./oauth-helpers.js');
  const store = fakeStore();
  await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'gmail',
    label: 'work',
    accountRef: 'w@x',
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.send'],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  const fetcher = scriptedFetcher(() => jsonResponse({}));
  const out = await createConnectionResolver({
    store,
    env: {},
    workspaceId: 'w1',
    fetcher,
    log: () => {},
  }).resolve(want('gmail.forward_message'));
  assert.deepEqual(out, {
    ok: false,
    status: 409,
    error: 'connection_scope_missing',
  });
  assert.equal(fetcher.calls.length, 0);
});

test('the YouTube write tools need force-ssl, are write with approval none, and carry the annotation ruling', async () => {
  const soft = [
    'youtube.create_playlist',
    'youtube.add_playlist_item',
    'youtube.rate_video',
    'youtube.post_comment',
    'youtube.reply_to_comment',
  ];
  const hard = [
    'youtube.update_playlist',
    'youtube.delete_playlist',
    'youtube.delete_playlist_item',
    'youtube.update_video',
    'youtube.delete_video',
    'youtube.delete_comment',
    'youtube.moderate_comment',
  ];
  for (const id of [...soft, ...hard]) {
    const tool = tools.find((entry) => entry.id === id);
    assert.deepEqual(
      [tool.access, tool.approval, tool.destructive, tool.connection],
      [
        'write',
        'none',
        soft.includes(id) ? false : undefined,
        { provider: 'google', scope: FORCE_SSL },
      ],
      id,
    );
    assert.ok(tool.outputSchema && /유튜브/.test(tool.description), id);
  }
  const read = tools.find(
    (entry) => entry.id === 'youtube.list_comment_threads',
  );
  assert.deepEqual([read.access, read.connection.scope], ['read', FORCE_SSL]);
  const { createConnectionResolver } = await import('../src/connections.js');
  const { fakeStore } = await import('./oauth-helpers.js');
  const store = fakeStore();
  await store.upsertConnection({
    workspaceId: 'w1',
    provider: 'google',
    integration: 'youtube',
    label: 'work',
    accountRef: 'w@x',
    scopes: [
      'openid',
      'email',
      'https://www.googleapis.com/auth/youtube.readonly',
    ],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  const resolver = createConnectionResolver({
    store,
    env: {},
    workspaceId: 'w1',
    fetcher: scriptedFetcher(() => jsonResponse({})),
    log: () => {},
  });
  assert.deepEqual(await resolver.resolve(want('youtube.post_comment')), {
    ok: false,
    status: 409,
    error: 'connection_scope_missing',
  });
});

const G = 'https://www.googleapis.com/auth/';

test("integrationScopes derives an integration's permissions from its tools, or a sole provider's allowed list", async () => {
  const { integrationScopes } = await import('../src/integrations.js');
  assert.deepEqual(
    integrationScopes('gmail'),
    ['compose', 'labels', 'modify', 'readonly', 'send'].map(
      (name) => `${G}gmail.${name}`,
    ),
  );
  assert.deepEqual(integrationScopes('youtube'), [
    `${G}youtube.force-ssl`,
    `${G}youtube.readonly`,
  ]);
  // Kakao serves one integration: its whole allowed list minus the base scope, so profile_image (no tool needs it) stays.
  assert.deepEqual(integrationScopes('kakao'), [
    'friends',
    'profile_image',
    'talk_calendar',
    'talk_message',
  ]);
  assert.deepEqual(
    [
      integrationScopes('mcp'),
      integrationScopes('kakao_search'),
      integrationScopes('nope'),
    ],
    [[], [], []],
  );
});

test("connectableScopes and clipScopes keep an integration's own permissions", async () => {
  const { connectableScopes, clipScopes } =
    await import('../src/integrations.js');
  assert.deepEqual(
    connectableScopes('gmail', [`${G}gmail.readonly`, `${G}youtube.readonly`]),
    [`${G}gmail.readonly`],
  );
  assert.deepEqual(
    clipScopes('youtube', [
      'openid',
      'email',
      `${G}gmail.readonly`,
      `${G}youtube.readonly`,
    ]),
    ['openid', 'email', `${G}youtube.readonly`],
  );
  assert.deepEqual(clipScopes('mcp', ['anything']), ['anything']);
});

test('connectionTarget names the integration and provider a connection belongs to', async () => {
  const { connectionTarget } = await import('../src/integrations.js');
  assert.deepEqual(connectionTarget('gmail'), {
    integration: 'gmail',
    provider: 'google',
  });
  assert.deepEqual(connectionTarget('kakao'), {
    integration: 'kakao',
    provider: 'kakao',
  });
  assert.deepEqual(connectionTarget('mcp:srv1'), {
    integration: 'mcp',
    provider: 'mcp:srv1',
  });
  assert.equal(connectionTarget('google'), null);
  assert.equal(connectionTarget('unknown'), null);
});
