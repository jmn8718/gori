import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGmailInput, runGmail } from '../src/gmail/api.js';
import {
  scriptedFetcher,
  jsonResponse,
  assertMatchesSchema,
} from './helpers.js';

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64url');
const header = (name, value) => ({ name, value });

test('parseGmailInput validates and defaults', () => {
  assert.deepEqual(
    parseGmailInput('gmail.search_messages', {
      query: ' from:a ',
    }),
    { input: { query: 'from:a', max_results: 10 } },
  );
  assert.deepEqual(
    parseGmailInput('gmail.search_messages', { query: 'x', max_results: 25 }),
    { input: { query: 'x', max_results: 25 } },
  );
  assert.deepEqual(
    parseGmailInput('gmail.get_message', { id: 'abc_DEF-123' }),
    { input: { id: 'abc_DEF-123' } },
  );
  for (const bad of [
    null,
    {},
    { query: '' },
    { query: 'x'.repeat(201) },
    { query: 'x', max_results: 26 },
    { query: 'x', max_results: 0 },
    { query: 'x', max_results: 1.5 },
    { query: 'x', extra: 1 },
    { query: 'x', connection: 'work' },
  ]) {
    assert.equal(
      parseGmailInput('gmail.search_messages', bad),
      null,
      JSON.stringify(bad),
    );
  }
  for (const bad of [
    {},
    { id: '' },
    { id: 'a/b' },
    { id: '../x' },
    { id: 'a'.repeat(129) },
  ])
    assert.equal(
      parseGmailInput('gmail.get_message', bad),
      null,
      JSON.stringify(bad),
    );
});

test('search lists ids then reads the headers of each, authorised with the access token', async () => {
  const fetcher = scriptedFetcher(
    () =>
      jsonResponse({
        messages: [
          { id: 'm1', threadId: 't1' },
          { id: 'm2', threadId: 't2' },
        ],
      }),
    (url) =>
      jsonResponse({
        id: url.includes('m1') ? 'm1' : 'm2',
        threadId: url.includes('m1') ? 't1' : 't2',
        snippet: 'hello',
        labelIds: ['INBOX'],
        payload: {
          headers: [
            header('From', 'a@x.com'),
            header('subject', 'Hi'),
            header('Date', 'Mon, 1 Jan 2026'),
            header('X-Secret', 'nope'),
          ],
        },
      }),
  );
  const out = await runGmail(
    'gmail.search_messages',
    { query: 'is:unread', max_results: 2 },
    'tok',
    fetcher,
  );
  assert.deepEqual(out, {
    status: 200,
    providerAttempts: 1,
    data: {
      messages: [
        {
          id: 'm1',
          thread_id: 't1',
          snippet: 'hello',
          from: 'a@x.com',
          subject: 'Hi',
          date: 'Mon, 1 Jan 2026',
        },
        {
          id: 'm2',
          thread_id: 't2',
          snippet: 'hello',
          from: 'a@x.com',
          subject: 'Hi',
          date: 'Mon, 1 Jan 2026',
        },
      ],
    },
  });
  const [list, first] = fetcher.calls;
  assert.equal(
    new URL(list.url).origin + new URL(list.url).pathname,
    'https://gmail.googleapis.com/gmail/v1/users/me/messages',
  );
  assert.deepEqual(
    [
      new URL(list.url).searchParams.get('q'),
      new URL(list.url).searchParams.get('maxResults'),
    ],
    ['is:unread', '2'],
  );
  assert.equal(new URL(first.url).searchParams.get('format'), 'metadata');
  for (const call of fetcher.calls) {
    assert.equal(call.init.headers.Authorization, 'Bearer tok');
    assert.equal(call.init.redirect, 'error');
  }
});

test('search with no matches is an empty list after one call', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ resultSizeEstimate: 0 }),
  );
  assert.deepEqual(
    (
      await runGmail(
        'gmail.search_messages',
        { query: 'zzz', max_results: 10 },
        'tok',
        fetcher,
      )
    ).data,
    { messages: [] },
  );
  assert.equal(fetcher.calls.length, 1);
});

test('get decodes the first text/plain part and truncates it at 20,000 characters', async () => {
  const long = '가'.repeat(25_000);
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      id: 'm1',
      threadId: 't1',
      snippet: 's',
      payload: {
        mimeType: 'multipart/alternative',
        headers: [
          header('From', 'a@x'),
          header('To', 'b@x'),
          header('Subject', 'S'),
          header('Date', 'D'),
        ],
        parts: [
          { mimeType: 'text/html', body: { data: b64('<p>html</p>') } },
          { mimeType: 'text/plain', body: { data: b64(long) } },
        ],
      },
    }),
  );
  const { data } = await runGmail(
    'gmail.get_message',
    { id: 'm1' },
    'tok',
    fetcher,
  );
  assert.equal(data.body.length, 20_000);
  assert.equal(data.body, long.slice(0, 20_000));
  assert.deepEqual(
    [data.id, data.thread_id, data.from, data.to, data.subject, data.date],
    ['m1', 't1', 'a@x', 'b@x', 'S', 'D'],
  );
  assert.equal(
    new URL(fetcher.calls[0].url).searchParams.get('format'),
    'full',
  );
  const single = scriptedFetcher(() =>
    jsonResponse({
      id: 'm',
      threadId: 't',
      snippet: '',
      payload: {
        mimeType: 'text/plain',
        headers: [],
        body: { data: b64('plain') },
      },
    }),
  );
  assert.equal(
    (await runGmail('gmail.get_message', { id: 'm' }, 'tok', single)).data.body,
    'plain',
  );
  const none = scriptedFetcher(() =>
    jsonResponse({
      id: 'm',
      threadId: 't',
      snippet: '',
      payload: { mimeType: 'image/png', headers: [] },
    }),
  );
  assert.equal(
    (await runGmail('gmail.get_message', { id: 'm' }, 'tok', none)).data.body,
    '',
  );
});

test('provider failures map to stable errors and never carry the provider body', async () => {
  const expect = async (response, status, error) => {
    const out = await runGmail(
      'gmail.get_message',
      { id: 'm1' },
      'tok',
      scriptedFetcher(() => response),
    );
    assert.deepEqual([out.status, out.error], [status, error]);
    assert.ok(!JSON.stringify(out).includes('SECRET-BODY'));
  };
  await expect(
    new Response('SECRET-BODY', { status: 401 }),
    409,
    'connection_expired',
  );
  await expect(
    new Response('SECRET-BODY', { status: 429 }),
    429,
    'provider_rate_limited',
  );
  await expect(
    new Response('SECRET-BODY', { status: 500 }),
    502,
    'provider_error',
  );
  await expect(
    new Response('SECRET-BODY', { status: 403 }),
    502,
    'provider_error',
  );
  const down = await runGmail(
    'gmail.get_message',
    { id: 'm1' },
    'tok',
    scriptedFetcher(() => new DOMException('SECRET-BODY', 'TimeoutError')),
  );
  assert.deepEqual(
    [down.status, down.error, down.providerAttempts],
    [502, 'provider_unavailable', 1],
  );
  const partial = scriptedFetcher(
    () => jsonResponse({ messages: [{ id: 'm1' }] }),
    () => new Response('SECRET-BODY', { status: 500 }),
  );
  assert.deepEqual(
    (
      await runGmail(
        'gmail.search_messages',
        { query: 'x', max_results: 5 },
        'tok',
        partial,
      )
    ).error,
    'provider_error',
  );
});

test('a deleted message is 404 no_data on get and is left out of a search', async () => {
  const gone = () => new Response('SECRET-BODY', { status: 404 });
  assert.deepEqual(
    await runGmail(
      'gmail.get_message',
      { id: 'm1' },
      'tok',
      scriptedFetcher(gone),
    ),
    { status: 404, error: 'no_data', providerAttempts: 1 },
  );
  const result = await runGmail(
    'gmail.search_messages',
    { query: 'x', max_results: 5 },
    'tok',
    scriptedFetcher(
      () => jsonResponse({ messages: [{ id: 'm1' }, { id: 'm2' }] }),
      gone,
      () => jsonResponse({ id: 'm2', threadId: 't2' }),
    ),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(
    result.data.messages.map((message) => message.id),
    ['m2'],
  );
});

test('a message without headers still matches the declared output schema (MCP clients validate it)', async () => {
  const { tools } = await import('@gorihq/core/tools');
  const bare = {
    id: 'm',
    threadId: 't',
    snippet: '',
    payload: { mimeType: 'image/png', headers: [] },
  };
  const get = await runGmail(
    'gmail.get_message',
    { id: 'm' },
    'tok',
    scriptedFetcher(() => jsonResponse(bare)),
  );
  assertMatchesSchema(
    tools.find((tool) => tool.id === 'gmail.get_message').outputSchema,
    get.data,
    'get',
  );
  const search = await runGmail(
    'gmail.search_messages',
    { query: 'q', max_results: 1 },
    'tok',
    scriptedFetcher((url) =>
      jsonResponse(
        new URL(url).pathname.endsWith('/messages')
          ? { messages: [{ id: 'm' }] }
          : bare,
      ),
    ),
  );
  assert.equal(search.data.messages.length, 1);
  assertMatchesSchema(
    tools.find((tool) => tool.id === 'gmail.search_messages').outputSchema,
    search.data,
    'search',
  );
});

// Write tools.
const decodeRaw = (call) => {
  const raw = Buffer.from(
    JSON.parse(call.init.body).raw ?? JSON.parse(call.init.body).message.raw,
    'base64url',
  ).toString('utf8');
  const [head, ...rest] = raw.split('\r\n\r\n');
  return {
    head,
    headers: Object.fromEntries(
      head
        .split('\r\n')
        .map((line) => [
          line.slice(0, line.indexOf(':')),
          line.slice(line.indexOf(':') + 2),
        ]),
    ),
    body: Buffer.from(
      rest.join('\r\n\r\n').replaceAll('\r\n', ''),
      'base64',
    ).toString('utf8'),
  };
};
const URLS = 'https://gmail.googleapis.com/gmail/v1/users/me';

test('send_email posts a base64url MIME message with the headers and a UTF-8 body', async () => {
  const parsed = parseGmailInput('gmail.send_email', {
    to: ['a@x.com', 'Bob <b@x.com>'],
    cc: ['c@x.com'],
    subject: '안녕 hello',
    body: '본문 line',
    thread_id: 't1',
    in_reply_to: '<m1@x.com>',
  });
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ id: 'm9', threadId: 't1', labelIds: ['SENT'] }),
  );
  const out = await runGmail('gmail.send_email', parsed.input, 'tok', fetcher);
  assert.deepEqual(out, {
    status: 200,
    providerAttempts: 1,
    data: { id: 'm9', thread_id: 't1' },
  });
  const [call] = fetcher.calls;
  assert.equal(call.url, `${URLS}/messages/send`);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer tok');
  assert.equal(JSON.parse(call.init.body).threadId, 't1');
  const { headers, body } = decodeRaw(call);
  assert.equal(headers.To, 'a@x.com, Bob <b@x.com>');
  assert.equal(headers.Cc, 'c@x.com');
  assert.equal(
    headers.Subject,
    `=?UTF-8?B?${Buffer.from('안녕 hello').toString('base64')}?=`,
  );
  assert.equal(headers['MIME-Version'], '1.0');
  assert.equal(headers['Content-Type'], 'text/plain; charset=UTF-8');
  assert.equal(headers['Content-Transfer-Encoding'], 'base64');
  assert.equal(headers['In-Reply-To'], '<m1@x.com>');
  assert.equal(headers.References, '<m1@x.com>');
  assert.ok(!('From' in headers) && !('Bcc' in headers));
  assert.equal(body, '본문 line');
  const ascii = decodeRaw(
    await (async () => {
      const f = scriptedFetcher(() => jsonResponse({ id: 'm', threadId: 't' }));
      await runGmail(
        'gmail.send_email',
        { to: ['a@x.com'], bcc: ['h@x.com'], subject: 'Plain', body: 'x' },
        'tok',
        f,
      );
      return f.calls[0];
    })(),
  );
  assert.deepEqual(
    [ascii.headers.Subject, ascii.headers.Bcc],
    ['Plain', 'h@x.com'],
  );
});

test('write inputs are validated before any request', () => {
  const ok = { to: ['a@x.com'], subject: 's', body: 'b' };
  assert.ok(parseGmailInput('gmail.send_email', ok));
  assert.ok(parseGmailInput('gmail.create_draft', ok));
  const many = (n) => Array.from({ length: n }, (_, i) => `a${i}@x.com`);
  for (const bad of [
    { ...ok, subject: 'hi\r\nBcc: x@y.z' },
    { ...ok, subject: 'a'.repeat(251) },
    { ...ok, to: many(51) },
    { ...ok, to: [] },
    { ...ok, cc: many(51) },
    { ...ok, to: ['a@x.com\r\nBcc: z@y.z'] },
    { ...ok, to: ['not an address'] },
    { ...ok, to: ['a@x.com>, <evil@y.z'] },
    { ...ok, body: 'x'.repeat(50_001) },
    { ...ok, body: 5 },
    { ...ok, in_reply_to: 'bad\r\nX: y' },
    { ...ok, thread_id: 'a/b' },
    { ...ok, extra: 1 },
    { to: ['a@x.com'], body: 'b' },
  ]) {
    assert.equal(
      parseGmailInput('gmail.send_email', bad),
      null,
      JSON.stringify(bad),
    );
  }
  assert.ok(parseGmailInput('gmail.send_email', { ...ok, to: many(50) }));
  assert.equal(
    parseGmailInput('gmail.forward_message', {
      id: 'm1',
      to: ['a@x.com'],
      note: 'n'.repeat(10_001),
    }),
    null,
  );
  assert.ok(
    parseGmailInput('gmail.forward_message', { id: 'm1', to: ['a@x.com'] }),
  );
  assert.equal(parseGmailInput('gmail.forward_message', { id: 'm1' }), null);
  assert.equal(parseGmailInput('gmail.modify_labels', { id: 'm1' }), null);
  assert.equal(
    parseGmailInput('gmail.modify_labels', {
      id: 'm1',
      add_label_ids: [],
      remove_label_ids: [],
    }),
    null,
  );
  assert.equal(
    parseGmailInput('gmail.modify_labels', {
      id: 'm1',
      add_label_ids: Array.from({ length: 21 }, (_, i) => `L${i}`),
    }),
    null,
  );
  assert.equal(
    parseGmailInput('gmail.modify_labels', {
      id: 'm1',
      add_label_ids: ['a b'],
    }),
    null,
  );
  assert.deepEqual(
    parseGmailInput('gmail.modify_labels', {
      id: 'm1',
      add_label_ids: ['STARRED'],
    }).input,
    { id: 'm1', add_label_ids: ['STARRED'], remove_label_ids: [] },
  );
  for (const id of ['gmail.send_draft', 'gmail.delete_draft']) {
    assert.deepEqual(parseGmailInput(id, { draft_id: 'r-1' }).input, {
      draft_id: 'r-1',
    });
    assert.equal(parseGmailInput(id, { draft_id: '../x' }), null);
    assert.equal(parseGmailInput(id, {}), null);
  }
  assert.deepEqual(parseGmailInput('gmail.trash_message', { id: 'm1' }).input, {
    id: 'm1',
  });
  assert.deepEqual(parseGmailInput('gmail.list_labels', {}).input, {});
  assert.equal(parseGmailInput('gmail.list_labels', { x: 1 }), null);
});

test('forward reads the original then sends Fwd: with the note and the quoted text', async () => {
  const fetcher = scriptedFetcher(
    () =>
      jsonResponse({
        id: 'm1',
        threadId: 't1',
        payload: {
          mimeType: 'text/plain',
          headers: [
            header('From', 'a@x.com'),
            header('To', 'me@x.com'),
            header('Subject', 'Report'),
            header('Date', 'D'),
          ],
          body: { data: b64('line one\nline two') },
        },
      }),
    () => jsonResponse({ id: 'm2', threadId: 't2' }),
  );
  const out = await runGmail(
    'gmail.forward_message',
    { id: 'm1', to: ['z@x.com'], note: 'FYI' },
    'tok',
    fetcher,
  );
  assert.deepEqual(
    [out.status, out.data],
    [200, { id: 'm2', thread_id: 't2' }],
  );
  assert.equal(
    new URL(fetcher.calls[0].url).searchParams.get('format'),
    'full',
  );
  assert.equal(fetcher.calls[1].url, `${URLS}/messages/send`);
  const { headers, body } = decodeRaw(fetcher.calls[1]);
  assert.deepEqual([headers.To, headers.Subject], ['z@x.com', 'Fwd: Report']);
  assert.match(body, /^FYI\n\n/);
  assert.match(body, /From: a@x\.com/);
  assert.match(body, /> line one\n> line two$/);
  const failed = await runGmail(
    'gmail.forward_message',
    { id: 'm1', to: ['z@x.com'] },
    'tok',
    scriptedFetcher(() => new Response('x', { status: 404 })),
  );
  assert.deepEqual([failed.status, failed.error], [404, 'no_data']);
});

test('drafts: create, send and delete', async () => {
  const create = scriptedFetcher(() =>
    jsonResponse({ id: 'r1', message: { id: 'm1', threadId: 't1' } }),
  );
  const created = await runGmail(
    'gmail.create_draft',
    { to: ['a@x.com'], subject: 'S', body: 'B' },
    'tok',
    create,
  );
  assert.deepEqual(created.data, { draft_id: 'r1', message_id: 'm1' });
  assert.equal(create.calls[0].url, `${URLS}/drafts`);
  assert.equal(decodeRaw(create.calls[0]).headers.Subject, 'S');
  const send = scriptedFetcher(() =>
    jsonResponse({ id: 'm2', threadId: 't2' }),
  );
  assert.deepEqual(
    (await runGmail('gmail.send_draft', { draft_id: 'r1' }, 'tok', send)).data,
    { id: 'm2', thread_id: 't2' },
  );
  assert.equal(send.calls[0].url, `${URLS}/drafts/send`);
  assert.deepEqual(JSON.parse(send.calls[0].init.body), { id: 'r1' });
  const del = scriptedFetcher(() => new Response(null, { status: 204 }));
  assert.deepEqual(
    (await runGmail('gmail.delete_draft', { draft_id: 'r1' }, 'tok', del)).data,
    { deleted: true },
  );
  assert.deepEqual(
    [del.calls[0].url, del.calls[0].init.method],
    [`${URLS}/drafts/r1`, 'DELETE'],
  );
});

test('labels: modify, trash and list', async () => {
  const modify = scriptedFetcher(() =>
    jsonResponse({ id: 'm1', threadId: 't', labelIds: ['INBOX', 'STARRED'] }),
  );
  const out = await runGmail(
    'gmail.modify_labels',
    { id: 'm1', add_label_ids: ['STARRED'], remove_label_ids: ['UNREAD'] },
    'tok',
    modify,
  );
  assert.deepEqual(out.data, { id: 'm1', label_ids: ['INBOX', 'STARRED'] });
  assert.equal(modify.calls[0].url, `${URLS}/messages/m1/modify`);
  assert.deepEqual(JSON.parse(modify.calls[0].init.body), {
    addLabelIds: ['STARRED'],
    removeLabelIds: ['UNREAD'],
  });
  const trash = scriptedFetcher(() =>
    jsonResponse({ id: 'm1', labelIds: ['TRASH'] }),
  );
  assert.deepEqual(
    (await runGmail('gmail.trash_message', { id: 'm1' }, 'tok', trash)).data,
    { id: 'm1' },
  );
  assert.equal(trash.calls[0].url, `${URLS}/messages/m1/trash`);
  const labels = scriptedFetcher(() =>
    jsonResponse({
      labels: [
        {
          id: 'INBOX',
          name: 'INBOX',
          type: 'system',
          messageListVisibility: 'show',
        },
        { id: 'Label_1', name: 'Work', type: 'user' },
      ],
    }),
  );
  assert.deepEqual(
    (await runGmail('gmail.list_labels', {}, 'tok', labels)).data,
    {
      labels: [
        { id: 'INBOX', name: 'INBOX', type: 'system' },
        { id: 'Label_1', name: 'Work', type: 'user' },
      ],
    },
  );
  assert.equal(labels.calls[0].url, `${URLS}/labels`);
});

test('write failures: rate limits, expiry, not found; no provider body leaks', async () => {
  const run = async (response) =>
    runGmail(
      'gmail.trash_message',
      { id: 'm1' },
      'tok',
      scriptedFetcher(() => response),
    );
  const quota = new Response(
    JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }),
    { status: 403 },
  );
  assert.deepEqual(
    [
      (await run(quota)).status,
      (await run(new Response('x', { status: 429 }))).error,
    ],
    [429, 'provider_rate_limited'],
  );
  const user = new Response(
    JSON.stringify({
      error: { errors: [{ reason: 'userRateLimitExceeded' }] },
    }),
    { status: 403 },
  );
  assert.equal((await run(user)).error, 'provider_rate_limited');
  assert.equal(
    (await run(new Response('SECRET-BODY', { status: 401 }))).error,
    'connection_expired',
  );
  const missing = await run(new Response('SECRET-BODY', { status: 404 }));
  assert.deepEqual([missing.status, missing.error], [404, 'no_data']);
  assert.ok(!JSON.stringify(missing).includes('SECRET-BODY'));
  assert.equal(
    (await run(new Response('SECRET-BODY', { status: 500 }))).error,
    'provider_error',
  );
});

test('the catalog lists the Gmail write tools: scopes, annotations and output schemas', async () => {
  const { tools } = await import('@gorihq/core/tools');
  const G = 'https://www.googleapis.com/auth/gmail.';
  const want = {
    'gmail.send_email': [G + 'send', false],
    'gmail.forward_message': [[G + 'send', G + 'readonly'], false],
    'gmail.create_draft': [G + 'compose', false],
    'gmail.send_draft': [G + 'compose', false],
    'gmail.delete_draft': [G + 'compose', undefined],
    'gmail.modify_labels': [G + 'modify', undefined],
    'gmail.trash_message': [G + 'modify', undefined],
  };
  for (const [id, [scope, destructive]] of Object.entries(want)) {
    const tool = tools.find((entry) => entry.id === id);
    assert.deepEqual(
      [tool.access, tool.approval, tool.destructive, tool.connection],
      ['write', 'none', destructive, { provider: 'google', scope }],
      id,
    );
    assert.ok(tool.outputSchema && tool.description, id);
  }
  const labels = tools.find((entry) => entry.id === 'gmail.list_labels');
  assert.deepEqual(
    [labels.access, labels.connection.scope],
    ['read', G + 'labels'],
  );
});
