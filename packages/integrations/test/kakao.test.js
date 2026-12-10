import test from 'node:test';
import assert from 'node:assert/strict';
import { parseKakaoInput, runKakao } from '../src/kakao/api.js';
import { tools } from '@gorihq/core/tools';
import {
  scriptedFetcher,
  jsonResponse,
  assertMatchesSchema,
} from './helpers.js';

const parse = (id, input) => parseKakaoInput(`kakao.${id}`, input);
const run = (id, input, fetcher) =>
  runKakao(`kakao.${id}`, input, 'kk-token', fetcher);
const schemaOf = (id) =>
  tools.find((tool) => tool.id === `kakao.${id}`).outputSchema;
const urlOf = (fetcher, index = 0) => new URL(fetcher.calls[index].url);

test("parse accepts each tool's input and rejects invalid values", () => {
  assert.deepEqual(parse('get_profile', {}), {
    input: {},
    connection: undefined,
  });
  assert.equal(parse('get_profile', { extra: 1 }), null);
  assert.equal(parse('list_calendars', { extra: 1 }), null);
  const range = { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' };
  assert.deepEqual(parse('list_calendar_events', range), {
    input: { ...range, max_results: 50 },
    connection: undefined,
  });
  assert.deepEqual(
    parse('list_calendar_events', {
      ...range,
      calendar_id: 'primary',
      max_results: 100,
      connection: ' me ',
    }),
    {
      input: { ...range, calendar_id: 'primary', max_results: 100 },
      connection: 'me',
    },
  );
  assert.ok(
    parse('list_calendar_events', {
      from: '2026-12-01T09:00:00+09:00',
      to: '2026-12-31T09:00:00.500+09:00',
    }),
  );
  for (const bad of [
    { from: range.to, to: range.from },
    { from: range.from, to: range.from },
    { from: '2026-12-01T00:00:00Z', to: '2027-01-02T00:00:01Z' },
    { from: '2026-12-01', to: '2026-12-02' },
    { from: '2026-12-01T00:00:00', to: range.to },
    { from: range.from },
    {},
    { ...range, max_results: 0 },
    { ...range, max_results: 101 },
    { ...range, calendar_id: '' },
    { ...range, unknown: 1 },
    { ...range, connection: '' },
  ])
    assert.equal(parse('list_calendar_events', bad), null, JSON.stringify(bad));
  assert.equal(parseKakaoInput('kakao.nope', {}), null);
  assert.equal(parse('get_profile', null), null);
});

test('get_profile reads the profile and the agreed scopes, keeping a large id exact', async () => {
  const fetcher = scriptedFetcher(
    () =>
      new Response(
        '{"id":9223372036854775807,"kakao_account":{"profile":{"nickname":"고리","profile_image_url":"https://img.example/p.jpg"}}}',
      ),
    () =>
      jsonResponse({
        id: 1,
        scopes: [
          { id: 'profile_nickname', agreed: true },
          { id: 'talk_calendar', agreed: false },
          { id: 'profile_image', agreed: true },
        ],
      }),
  );
  const result = await run('get_profile', {}, fetcher);
  assert.equal(urlOf(fetcher).href, 'https://kapi.kakao.com/v2/user/me');
  assert.equal(urlOf(fetcher, 1).href, 'https://kapi.kakao.com/v2/user/scopes');
  assert.equal(fetcher.calls[0].init.headers.Authorization, 'Bearer kk-token');
  assert.equal(fetcher.calls[0].init.redirect, 'error');
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: {
      id: '9223372036854775807',
      nickname: '고리',
      profile_image_url: 'https://img.example/p.jpg',
      scopes: ['profile_nickname', 'profile_image'],
    },
  });
  assertMatchesSchema(schemaOf('get_profile'), result.data);
});

test('get_profile gives no scopes when that call fails, and null for a missing profile', async () => {
  const result = await run(
    'get_profile',
    {},
    scriptedFetcher(
      () => jsonResponse({ id: 7 }),
      () => jsonResponse({ msg: 'SECRET' }, 500),
    ),
  );
  assert.deepEqual(result.data, {
    id: '7',
    nickname: null,
    profile_image_url: null,
    scopes: [],
  });
  assert.equal(
    (
      await run(
        'get_profile',
        {},
        scriptedFetcher(() => jsonResponse({ code: -401 }, 401)),
      )
    ).error,
    'connection_expired',
  );
});

test('list_calendars asks for ALL and maps both lists', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      calendars: [
        { id: 'primary', name: '내 캘린더', color: 'RED', reminder: 10 },
        { id: 'c2' },
      ],
      subscribe_calendars: [{ id: 's1', name: '공휴일' }],
    }),
  );
  const result = await run('list_calendars', {}, fetcher);
  assert.equal(
    urlOf(fetcher).origin + urlOf(fetcher).pathname,
    'https://kapi.kakao.com/v2/api/calendar/calendars',
  );
  assert.equal(urlOf(fetcher).searchParams.get('filter'), 'ALL');
  assert.deepEqual(result.data, {
    calendars: [
      { id: 'primary', name: '내 캘린더', color: 'RED' },
      { id: 'c2', name: null, color: null },
    ],
    subscribed: [{ id: 's1', name: '공휴일', color: null }],
  });
  assertMatchesSchema(schemaOf('list_calendars'), result.data);
  assert.deepEqual(
    (
      await run(
        'list_calendars',
        {},
        scriptedFetcher(() => jsonResponse({})),
      )
    ).data,
    { calendars: [], subscribed: [] },
  );
});

test('list_calendar_events sends from, to and limit, and calendar_id only when given', async () => {
  const body = {
    events: [
      {
        id: 'e1',
        title: '회의',
        type: 'USER',
        calendar_id: 'primary',
        time: {
          start_at: '2026-12-02T01:00:00Z',
          end_at: '2026-12-02T02:00:00Z',
          all_day: false,
        },
      },
      { id: 'e2' },
    ],
    has_next: false,
  };
  const fetcher = scriptedFetcher(() => jsonResponse(body));
  const result = await run(
    'list_calendar_events',
    {
      from: '2026-12-01T09:00:00+09:00',
      to: '2026-12-08T00:00:00Z',
      max_results: 20,
    },
    fetcher,
  );
  const url = urlOf(fetcher);
  assert.equal(
    url.origin + url.pathname,
    'https://kapi.kakao.com/v2/api/calendar/events',
  );
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    from: '2026-12-01T00:00:00Z',
    to: '2026-12-08T00:00:00Z',
    limit: '20',
  });
  assert.deepEqual(result.data, {
    events: [
      {
        id: 'e1',
        calendar_id: 'primary',
        title: '회의',
        start: '2026-12-02T01:00:00Z',
        end: '2026-12-02T02:00:00Z',
        all_day: false,
        location: null,
        description: null,
      },
      {
        id: 'e2',
        calendar_id: null,
        title: null,
        start: null,
        end: null,
        all_day: null,
        location: null,
        description: null,
      },
    ],
  });
  assertMatchesSchema(schemaOf('list_calendar_events'), result.data);
  const own = scriptedFetcher(() => jsonResponse({}));
  await run(
    'list_calendar_events',
    {
      calendar_id: 'c2',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      max_results: 50,
    },
    own,
  );
  assert.equal(urlOf(own).searchParams.get('calendar_id'), 'c2');
});

test('errors become stable codes and never carry the Kakao body', async () => {
  const kakao =
    (code, status = 400) =>
    () =>
      jsonResponse({ msg: 'SECRET-BODY', code }, status);
  const cases = [
    [kakao(-401), 409, 'connection_expired'],
    [() => jsonResponse({}, 401), 409, 'connection_expired'],
    [kakao(-402), 409, 'connection_scope_missing'],
    [
      () => jsonResponse({ msg: 'SECRET-BODY' }, 403),
      409,
      'connection_scope_missing',
    ],
    [kakao(-10), 429, 'provider_rate_limited'],
    [() => jsonResponse({}, 429), 429, 'provider_rate_limited'],
    [kakao(-501), 404, 'no_data'],
    [() => jsonResponse({ msg: 'SECRET-BODY' }, 500), 502, 'provider_error'],
    [() => new Response('not json', { status: 200 }), 502, 'provider_error'],
    [() => new Error('network'), 502, 'provider_unavailable'],
  ];
  for (const [handler, status, error] of cases) {
    const result = await run('list_calendars', {}, scriptedFetcher(handler));
    assert.deepEqual(
      result,
      { status, error, providerAttempts: 1 },
      `${status} ${error}`,
    );
    assert.ok(!JSON.stringify(result).includes('SECRET-BODY'));
  }
});

test('the Kakao tools are in the catalog with their scopes, Korean descriptions and output schemas', () => {
  const kakao = tools.filter((tool) => tool.provider === 'kakao');
  assert.deepEqual(
    Object.fromEntries(kakao.map((tool) => [tool.id, tool.connection.scope])),
    {
      'kakao.get_profile': 'profile_nickname',
      'kakao.list_calendars': 'talk_calendar',
      'kakao.list_calendar_events': 'talk_calendar',
      'kakao.send_to_me': 'talk_message',
      'kakao.list_friends': 'friends',
      'kakao.send_to_friends': ['talk_message', 'friends'],
      'kakao.create_calendar_event': 'talk_calendar',
      'kakao.update_calendar_event': 'talk_calendar',
      'kakao.delete_calendar_event': 'talk_calendar',
    },
  );
  for (const tool of kakao) {
    assert.equal(tool.connection.provider, 'kakao');
    assert.match(tool.description, /카카오/);
    assert.equal(tool.outputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.properties.connection, {
      type: 'string',
      minLength: 1,
      maxLength: 100,
    });
  }
  assert.deepEqual(
    tools.find((tool) => tool.id === 'kakao.list_calendar_events').inputSchema
      .required,
    ['from', 'to'],
  );
});

const form = (fetcher, index = 0) =>
  Object.fromEntries(
    new URLSearchParams(String(fetcher.calls[index].init.body)),
  );
const sent = (fetcher, index = 0) => ({
  method: fetcher.calls[index].init.method,
  url: fetcher.calls[index].url,
  auth: fetcher.calls[index].init.headers.Authorization,
  form: form(fetcher, index),
});

test('write tools are catalogued as writes with their scopes', () => {
  const by = (id) => tools.find((tool) => tool.id === `kakao.${id}`);
  for (const id of [
    'send_to_me',
    'send_to_friends',
    'create_calendar_event',
    'update_calendar_event',
    'delete_calendar_event',
  ]) {
    assert.equal(by(id).access, 'write', id);
    assert.equal(by(id).approval, 'none', id);
    assert.ok(by(id).outputSchema, id);
  }
  assert.equal(by('list_friends').access, 'read');
  assert.equal(by('send_to_me').connection.scope, 'talk_message');
  assert.deepEqual(by('send_to_friends').connection.scope, [
    'talk_message',
    'friends',
  ]);
  assert.equal(by('list_friends').connection.scope, 'friends');
  assert.equal(by('create_calendar_event').connection.scope, 'talk_calendar');
  assert.deepEqual(
    ['send_to_me', 'send_to_friends', 'create_calendar_event'].map(
      (id) => by(id).destructive,
    ),
    [false, false, false],
  );
  assert.equal(by('update_calendar_event').destructive, undefined);
  assert.equal(by('delete_calendar_event').destructive, undefined);
});

test('parse validates the write tools', () => {
  assert.deepEqual(parse('send_to_me', { text: 'hi' }), {
    input: { text: 'hi' },
    connection: undefined,
  });
  assert.ok(
    parse('send_to_me', {
      text: 'x'.repeat(200),
      link_url: 'https://e.com/a',
      button_title: 'x'.repeat(14),
    }),
  );
  for (const bad of [
    {},
    { text: '' },
    { text: 'x'.repeat(201) },
    { text: 'a', link_url: 'http://e.com' },
    { text: 'a', link_url: `https://e.com/${'x'.repeat(500)}` },
    { text: 'a', button_title: '' },
    { text: 'a', button_title: 'x'.repeat(15) },
    { text: 'a', unknown: 1 },
  ])
    assert.equal(parse('send_to_me', bad), null, JSON.stringify(bad));
  assert.ok(
    parse('send_to_friends', {
      receiver_uuids: ['a', 'b', 'c', 'd', 'e'],
      text: 'hi',
    }),
  );
  for (const bad of [
    { text: 'hi' },
    { receiver_uuids: [], text: 'hi' },
    { receiver_uuids: ['a', 'b', 'c', 'd', 'e', 'f'], text: 'hi' },
    { receiver_uuids: [1], text: 'hi' },
    { receiver_uuids: ['a'] },
  ])
    assert.equal(parse('send_to_friends', bad), null, JSON.stringify(bad));
  assert.deepEqual(parse('list_friends', {}).input, {
    max_results: 100,
    offset: 0,
  });
  for (const bad of [
    { max_results: 0 },
    { max_results: 101 },
    { offset: -1 },
    { x: 1 },
  ])
    assert.equal(parse('list_friends', bad), null, JSON.stringify(bad));
  const when = {
    title: 'T',
    start_at: '2026-12-01T09:00:00+09:00',
    end_at: '2026-12-01T10:00:00+09:00',
  };
  assert.deepEqual(parse('create_calendar_event', when).input, {
    calendar_id: 'primary',
    ...when,
    all_day: false,
  });
  for (const bad of [
    { ...when, end_at: when.start_at },
    { ...when, end_at: '2026-12-01T08:00:00+09:00' },
    { ...when, title: '' },
    { ...when, title: 'x'.repeat(51) },
    { ...when, description: 'x'.repeat(5001) },
    { ...when, location: 'x'.repeat(101) },
    { ...when, start_at: '2026-12-01' },
    { ...when, unknown: 1 },
  ])
    assert.equal(
      parse('create_calendar_event', bad),
      null,
      JSON.stringify(bad),
    );
  assert.ok(
    parse('update_calendar_event', {
      event_id: 'e1',
      title: 'New',
      recur_update_type: 'THIS',
    }),
  );
  for (const bad of [
    { event_id: 'e1' },
    { title: 'x' },
    { event_id: 'e1', title: 'x', recur_update_type: 'NOPE' },
    { event_id: 'e1', start_at: when.start_at },
    { event_id: 'e1', start_at: when.end_at, end_at: when.start_at },
  ])
    assert.equal(
      parse('update_calendar_event', bad),
      null,
      JSON.stringify(bad),
    );
  assert.ok(
    parse('delete_calendar_event', {
      event_id: 'e1',
      recur_update_type: 'ALL',
    }),
  );
  assert.equal(parse('delete_calendar_event', {}), null);
});

test('send_to_me posts the template as a form', async () => {
  const fetcher = scriptedFetcher(() => jsonResponse({ result_code: 0 }));
  const result = await run(
    'send_to_me',
    { text: 'hi', link_url: 'https://e.com/a', button_title: 'Open' },
    fetcher,
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { sent: true },
  });
  const call = sent(fetcher);
  assert.deepEqual(
    [call.method, call.url, call.auth],
    [
      'POST',
      'https://kapi.kakao.com/v2/api/talk/memo/default/send',
      'Bearer kk-token',
    ],
  );
  assert.deepEqual(JSON.parse(call.form.template_object), {
    object_type: 'text',
    text: 'hi',
    link: { web_url: 'https://e.com/a', mobile_web_url: 'https://e.com/a' },
    button_title: 'Open',
  });
  const plain = scriptedFetcher(() => jsonResponse({ result_code: 0 }));
  await run('send_to_me', { text: 'hi' }, plain);
  assert.deepEqual(JSON.parse(form(plain).template_object), {
    object_type: 'text',
    text: 'hi',
    link: {},
  });
  assertMatchesSchema(schemaOf('send_to_me'), result.data);
});

test('list_friends reads one page', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      total_count: 2,
      elements: [
        {
          uuid: 'u1',
          profile_nickname: 'A',
          profile_thumbnail_image: 'https://i/a.jpg',
          id: 1,
        },
        { uuid: 'u2' },
      ],
    }),
  );
  const result = await run(
    'list_friends',
    { max_results: 100, offset: 0 },
    fetcher,
  );
  assert.equal(
    urlOf(fetcher).href,
    'https://kapi.kakao.com/v1/api/talk/friends?limit=100&offset=0',
  );
  assert.equal(fetcher.calls[0].init.method, 'GET');
  assert.deepEqual(result.data, {
    total_count: 2,
    friends: [
      { uuid: 'u1', nickname: 'A', profile_image_url: 'https://i/a.jpg' },
      { uuid: 'u2', nickname: null, profile_image_url: null },
    ],
  });
  assertMatchesSchema(schemaOf('list_friends'), result.data);
});

test('send_to_friends posts receivers and the template', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({ successful_receiver_uuids: ['u1'] }),
  );
  const result = await run(
    'send_to_friends',
    { receiver_uuids: ['u1', 'u2'], text: 'hi' },
    fetcher,
  );
  assert.deepEqual(result.data, { successful_receiver_uuids: ['u1'] });
  const call = sent(fetcher);
  assert.deepEqual(
    [call.method, call.url],
    ['POST', 'https://kapi.kakao.com/v1/api/talk/friends/message/default/send'],
  );
  assert.deepEqual(JSON.parse(call.form.receiver_uuids), ['u1', 'u2']);
  assert.equal(JSON.parse(call.form.template_object).text, 'hi');
  assertMatchesSchema(schemaOf('send_to_friends'), result.data);
});

test('calendar writes post, update and delete events', async () => {
  const when = {
    start_at: '2026-12-01T09:00:00+09:00',
    end_at: '2026-12-01T10:00:00+09:00',
  };
  const create = scriptedFetcher(() => jsonResponse({ event_id: 'ev1' }));
  const created = await run(
    'create_calendar_event',
    parse('create_calendar_event', {
      title: 'T',
      ...when,
      description: 'D',
      location: 'L',
    }).input,
    create,
  );
  assert.deepEqual(created, {
    status: 200,
    providerAttempts: 1,
    data: { event_id: 'ev1' },
  });
  const c = sent(create);
  assert.deepEqual(
    [c.method, c.url, c.auth],
    [
      'POST',
      'https://kapi.kakao.com/v2/api/calendar/create/event',
      'Bearer kk-token',
    ],
  );
  assert.equal(c.form.calendar_id, 'primary');
  assert.deepEqual(JSON.parse(c.form.event), {
    title: 'T',
    time: {
      start_at: '2026-12-01T00:00:00Z',
      end_at: '2026-12-01T01:00:00Z',
      time_zone: 'Asia/Seoul',
      all_day: false,
    },
    description: 'D',
    location: { name: 'L' },
  });
  assertMatchesSchema(schemaOf('create_calendar_event'), created.data);

  const update = scriptedFetcher(() => jsonResponse({ event_id: 'ev1' }));
  const updated = await run(
    'update_calendar_event',
    parse('update_calendar_event', {
      event_id: 'ev1',
      title: 'N',
      recur_update_type: 'THIS',
    }).input,
    update,
  );
  assert.deepEqual(updated.data, { event_id: 'ev1' });
  const u = sent(update);
  assert.deepEqual(
    [u.method, u.url],
    ['POST', 'https://kapi.kakao.com/v2/api/calendar/update/event/host'],
  );
  assert.equal(u.form.event_id, 'ev1');
  assert.equal(u.form.recur_update_type, 'THIS');
  assert.deepEqual(JSON.parse(u.form.event), { title: 'N' });

  const del = scriptedFetcher(() => jsonResponse({ event_id: 'ev1' }));
  const deleted = await run(
    'delete_calendar_event',
    { event_id: 'ev1', recur_update_type: 'ALL' },
    del,
  );
  assert.deepEqual(deleted.data, { deleted: true });
  const d = new URL(del.calls[0].url);
  assert.equal(del.calls[0].init.method, 'DELETE');
  assert.equal(
    d.origin + d.pathname,
    'https://kapi.kakao.com/v2/api/calendar/delete/event',
  );
  assert.deepEqual(
    [d.searchParams.get('event_id'), d.searchParams.get('recur_update_type')],
    ['ev1', 'ALL'],
  );
  assertMatchesSchema(schemaOf('delete_calendar_event'), deleted.data);
});

test('write failures become stable codes without the Kakao body', async () => {
  const cases = [
    [
      () => jsonResponse({ code: -532, msg: 'SECRET' }, 400),
      429,
      'provider_rate_limited',
    ],
    [
      () => jsonResponse({ code: -532, msg: 'SECRET' }, 200),
      429,
      'provider_rate_limited',
    ],
    [
      () => jsonResponse({ code: -401, msg: 'SECRET' }, 401),
      409,
      'connection_expired',
    ],
    [
      () => jsonResponse({ code: -402, msg: 'SECRET' }, 403),
      409,
      'connection_scope_missing',
    ],
    [() => new Response('SECRET', { status: 500 }), 502, 'provider_error'],
    [() => new Error('network'), 502, 'provider_unavailable'],
  ];
  for (const [handler, status, error] of cases) {
    const result = await run(
      'send_to_me',
      { text: 'hi' },
      scriptedFetcher(handler),
    );
    assert.deepEqual(result, { status, error, providerAttempts: 1 });
    assert.ok(!JSON.stringify(result).includes('SECRET'));
  }
});
