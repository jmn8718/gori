import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNaverInput, runNaver } from '../src/naver/api.js';
import { tools } from '@gorihq/core/tools';
import {
  scriptedFetcher,
  jsonResponse,
  assertMatchesSchema,
} from './helpers.js';

const run = (input, fetcher) =>
  runNaver('naver.get_profile', input, 'nv-token', fetcher);

test('parse accepts an empty input with an optional connection and rejects the rest', () => {
  assert.deepEqual(parseNaverInput('naver.get_profile', {}), {
    input: {},
    connection: undefined,
  });
  assert.deepEqual(
    parseNaverInput('naver.get_profile', { connection: ' me ' }),
    { input: {}, connection: 'me' },
  );
  assert.equal(parseNaverInput('naver.get_profile', { x: 1 }), null);
  assert.equal(parseNaverInput('naver.get_profile', { connection: '' }), null);
  assert.equal(parseNaverInput('naver.get_profile', null), null);
  assert.equal(parseNaverInput('naver.nope', {}), null);
});

test('get_profile reads /v1/nid/me and nulls absent fields', async () => {
  const fetcher = scriptedFetcher(() =>
    jsonResponse({
      resultcode: '00',
      message: 'success',
      response: {
        id: 'abc123',
        nickname: '고리',
        name: '홍길동',
        email: 'a@b.c',
        profile_image: 'https://img.example/p.jpg',
        age: '20-29',
        birthyear: '1990',
      },
    }),
  );
  const result = await run({}, fetcher);
  assert.equal(
    fetcher.calls[0].url.toString(),
    'https://openapi.naver.com/v1/nid/me',
  );
  assert.equal(fetcher.calls[0].init.headers.Authorization, 'Bearer nv-token');
  assert.equal(fetcher.calls[0].init.redirect, 'error');
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: {
      id: 'abc123',
      nickname: '고리',
      name: '홍길동',
      email: 'a@b.c',
      gender: null,
      age: '20-29',
      birthday: null,
      birthyear: '1990',
      profile_image: 'https://img.example/p.jpg',
      mobile: null,
    },
  });
  assertMatchesSchema(
    tools.find((tool) => tool.id === 'naver.get_profile').outputSchema,
    result.data,
  );
});

test('errors become stable codes and never carry the Naver body', async () => {
  const cases = [
    [
      () => jsonResponse({ resultcode: '024', message: 'SECRET-BODY' }),
      502,
      'provider_error',
    ],
    [() => jsonResponse({ resultcode: '00' }), 502, 'provider_error'],
    [
      () => jsonResponse({ message: 'SECRET-BODY' }, 401),
      409,
      'connection_expired',
    ],
    [() => jsonResponse({}, 429), 429, 'provider_rate_limited'],
    [
      () => jsonResponse({ message: 'SECRET-BODY' }, 500),
      502,
      'provider_error',
    ],
    [() => new Response('not json', { status: 200 }), 502, 'provider_error'],
    [() => new Error('network'), 502, 'provider_unavailable'],
  ];
  for (const [handler, status, error] of cases) {
    const result = await run({}, scriptedFetcher(handler));
    assert.deepEqual(
      result,
      { status, error, providerAttempts: 1 },
      `${status} ${error}`,
    );
    assert.ok(!JSON.stringify(result).includes('SECRET-BODY'));
  }
});

test('the catalog entry connects to naver with no scope and a Korean description', () => {
  const tool = tools.find((entry) => entry.id === 'naver.get_profile');
  assert.deepEqual(tool.connection, { provider: 'naver' });
  assert.equal(tool.provider, 'naver');
  assert.match(tool.description, /네이버/);
  assert.equal(tool.inputSchema.additionalProperties, false);
});

const create = (input, fetcher) =>
  runNaver('naver.create_calendar_event', input, 'nv-token', fetcher);
const when = {
  title: 'Lunch',
  start_at: '2026-12-01T12:00:00+09:00',
  end_at: '2026-12-01T13:00:00+09:00',
};
const ical = (fetcher) =>
  new URLSearchParams(String(fetcher.calls[0].init.body)).get(
    'scheduleIcalString',
  );

test('create_calendar_event is a write tool', () => {
  const tool = tools.find(
    (entry) => entry.id === 'naver.create_calendar_event',
  );
  assert.deepEqual(
    [tool.access, tool.approval, tool.destructive, tool.provider],
    ['write', 'none', false, 'naver'],
  );
  assert.ok(tool.outputSchema);
});

test('create_calendar_event validates input', () => {
  assert.deepEqual(parseNaverInput('naver.create_calendar_event', when), {
    input: when,
    connection: undefined,
  });
  for (const bad of [
    {},
    { ...when, title: '' },
    { ...when, title: 'x'.repeat(101) },
    { ...when, end_at: when.start_at },
    { ...when, end_at: '2026-12-01T11:00:00+09:00' },
    { ...when, start_at: '2026-12-01' },
    { ...when, unknown: 1 },
    { ...when, description: 1 },
  ])
    assert.equal(
      parseNaverInput('naver.create_calendar_event', bad),
      null,
      JSON.stringify(bad),
    );
});

test('create_calendar_event posts an escaped UTC iCal event', async () => {
  const fetcher = scriptedFetcher(() => jsonResponse({ result: 'success' }));
  const result = await create(
    {
      ...when,
      title: 'A;B,C\\D\nE',
      description: 'x,y',
      location: 'Seoul; KR',
    },
    fetcher,
  );
  assert.deepEqual(result, {
    status: 200,
    providerAttempts: 1,
    data: { created: true },
  });
  const call = fetcher.calls[0];
  assert.deepEqual(
    [call.url, call.init.method, call.init.headers.Authorization],
    [
      'https://openapi.naver.com/calendar/createSchedule.json',
      'POST',
      'Bearer nv-token',
    ],
  );
  assert.equal(
    new URLSearchParams(String(call.init.body)).get('calendarId'),
    'defaultCalendarId',
  );
  const text = ical(fetcher);
  assert.match(text, /^BEGIN:VCALENDAR\r\n/);
  assert.match(text, /DTSTART:20261201T030000Z\r\n/);
  assert.match(text, /DTEND:20261201T040000Z\r\n/);
  assert.ok(text.includes('SUMMARY:A\\;B\\,C\\\\D\\nE\r\n'));
  assert.ok(text.includes('DESCRIPTION:x\\,y\r\n'));
  assert.ok(text.includes('LOCATION:Seoul\\; KR\r\n'));
  assert.match(text, /UID:[0-9a-f-]{36}\r\n/);
  assertMatchesSchema(
    tools.find((tool) => tool.id === 'naver.create_calendar_event')
      .outputSchema,
    result.data,
  );
});

test('create_calendar_event failures are stable codes', async () => {
  const cases = [
    [
      () => jsonResponse({ result: 'fail', message: 'SECRET' }),
      502,
      'provider_error',
    ],
    [() => jsonResponse({ message: 'SECRET' }, 401), 409, 'connection_expired'],
    [() => jsonResponse({ message: 'SECRET' }, 500), 502, 'provider_error'],
    [() => new Error('network'), 502, 'provider_unavailable'],
  ];
  for (const [handler, status, error] of cases) {
    const result = await create(when, scriptedFetcher(handler));
    assert.deepEqual(result, { status, error, providerAttempts: 1 });
  }
});

test('create_calendar_event keeps user text on one iCal line, including a lone CR', async () => {
  const fetcher = scriptedFetcher(() => jsonResponse({ result: 'success' }));
  await create(
    {
      ...when,
      title: 'a\rEND:VEVENT',
      description: 'b\r\nc\nd',
      location: 'e\rf',
    },
    fetcher,
  );
  const lines = ical(fetcher).split('\r\n');
  assert.ok(lines.includes('SUMMARY:a\\nEND:VEVENT'));
  assert.ok(lines.includes('DESCRIPTION:b\\nc\\nd'));
  assert.ok(lines.includes('LOCATION:e\\nf'));
  assert.equal(lines.filter((line) => line === 'END:VEVENT').length, 1);
  assert.ok(!/[\r\n]/.test(lines.join('')));
});
