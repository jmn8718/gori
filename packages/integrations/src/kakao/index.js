// Kakao account tools on a connected Kakao Login account (#33): reads, plus message and calendar writes.
// A tool's `scope` is one consent item or an array of them (a connection needs all).
import {
  accessOf,
  connected,
  int,
  nullable,
  object,
  output,
  str,
} from '../schema.js';
import { parseKakaoInput, runKakao } from './api.js';

const calendar = output({ id: str, name: nullable, color: nullable });
const eventId = output({ event_id: str });
const tool = (
  id,
  scope,
  title,
  summary,
  description,
  properties,
  required,
  out,
  write = false,
) => ({
  ...accessOf(write),
  id,
  title,
  summary,
  description,
  scope,
  input: object(properties, required),
  output: out,
  ...connected(id, parseKakaoInput, runKakao),
});
const time = (description) => ({ type: 'string', description });
const message = {
  text: { type: 'string', minLength: 1, maxLength: 200 },
  link_url: {
    type: 'string',
    maxLength: 500,
    pattern: '^https://',
    description: 'https URL the message links to.',
  },
  button_title: { type: 'string', minLength: 1, maxLength: 14 },
};
const eventFields = {
  title: { type: 'string', minLength: 1, maxLength: 50 },
  start_at: time('Start, RFC 3339 such as 2026-12-01T09:00:00+09:00.'),
  end_at: time('End, RFC 3339, after start_at.'),
  description: { type: 'string', minLength: 1, maxLength: 5000 },
  location: { type: 'string', minLength: 1, maxLength: 100 },
};
const recur = {
  type: 'string',
  enum: ['ALL', 'THIS', 'THIS_AND_FOLLOWING'],
  description: 'Which occurrences of a recurring event.',
};

export default {
  id: 'kakao',
  contract: 1,
  kind: 'oauth',
  name: { en: 'Kakao', ko: '카카오' },
  description: {
    en: "Read the profile and KakaoTalk calendar of the Kakao accounts people connect, send KakaoTalk messages, and add, change or delete calendar events. Messages and the calendar need Kakao's restricted consent items.",
    ko: '연결한 카카오 계정의 프로필과 카카오톡 캘린더를 보고, 카카오톡 메시지를 보내며, 캘린더 일정을 추가·변경·삭제합니다. 메시지와 캘린더는 카카오의 제한 동의항목이 필요합니다.',
  },
  // client_secret as a form field, the account from /v2/user/me, unlink on disconnect (core's `kakao` style). PKCE is not documented.
  oauth: {
    title: 'Kakao',
    authUrl: 'https://kauth.kakao.com/oauth/authorize',
    tokenUrl: 'https://kauth.kakao.com/oauth/token',
    userinfoUrl: 'https://kapi.kakao.com/v2/user/me',
    revokeUrl: 'https://kapi.kakao.com/v1/user/unlink',
    allowedScopes: [
      'profile_nickname',
      'profile_image',
      'talk_calendar',
      'talk_message',
      'friends',
    ],
    baseScopes: ['profile_nickname'],
    scopeSeparator: ',',
    pkce: false,
    style: 'kakao',
    // Extra authorize parameters that force the user to sign in again (write approvals).
    reauthParams: { prompt: 'login' },
  },
  tools: [
    tool(
      'kakao.get_profile',
      'profile_nickname',
      'Kakao profile',
      "The connected Kakao account's nickname, profile image and the consent items it agreed to.",
      '카카오 프로필',
      {},
      [],
      output({
        id: str,
        nickname: nullable,
        profile_image_url: nullable,
        scopes: { type: 'array', items: str },
      }),
    ),
    tool(
      'kakao.list_calendars',
      'talk_calendar',
      'KakaoTalk calendars',
      "The connected account's KakaoTalk calendars and subscribed calendars.",
      '카카오톡 캘린더 목록',
      {},
      [],
      output({
        calendars: { type: 'array', items: calendar },
        subscribed: { type: 'array', items: calendar },
      }),
    ),
    tool(
      'kakao.list_calendar_events',
      'talk_calendar',
      'KakaoTalk calendar events',
      'Events in a KakaoTalk calendar between two times, at most 31 days apart (one page). Descriptions and locations are not included.',
      '카카오톡 캘린더 일정',
      {
        calendar_id: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          description:
            'Calendar id from kakao.list_calendars; omit for every calendar.',
        },
        from: time('Start, RFC 3339 such as 2026-12-01T00:00:00Z.'),
        to: time('End, RFC 3339, after from and at most 31 days later.'),
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 50,
          description: 'Events, 1–100.',
        },
      },
      ['from', 'to'],
      output({
        events: {
          type: 'array',
          items: output({
            id: str,
            calendar_id: nullable,
            title: nullable,
            start: nullable,
            end: nullable,
            all_day: { type: ['boolean', 'null'] },
            location: nullable,
            description: nullable,
          }),
        },
      }),
    ),
    tool(
      'kakao.send_to_me',
      'talk_message',
      'KakaoTalk message to me',
      'Send a text message to the connected account\'s own KakaoTalk "memo" chat.',
      '카카오톡 나에게 보내기',
      message,
      ['text'],
      output({ sent: { type: 'boolean' } }),
      'soft',
    ),
    tool(
      'kakao.list_friends',
      'friends',
      'KakaoTalk friends',
      "The connected account's KakaoTalk friends who also use this app (one page); the uuid is what kakao.send_to_friends takes.",
      '카카오톡 친구 목록',
      {
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 100,
          description: 'Friends, 1–100.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Friends to skip.',
        },
      },
      [],
      output({
        total_count: int,
        friends: {
          type: 'array',
          items: output({
            uuid: str,
            nickname: nullable,
            profile_image_url: nullable,
          }),
        },
      }),
    ),
    tool(
      'kakao.send_to_friends',
      ['talk_message', 'friends'],
      'KakaoTalk message to friends',
      'Send a text message to up to 5 KakaoTalk friends by uuid (from kakao.list_friends).',
      '카카오톡 친구에게 보내기',
      {
        receiver_uuids: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string', minLength: 1 },
          description: 'Friend uuids from kakao.list_friends.',
        },
        ...message,
      },
      ['receiver_uuids', 'text'],
      output({ successful_receiver_uuids: { type: 'array', items: str } }),
      'soft',
    ),
    tool(
      'kakao.create_calendar_event',
      'talk_calendar',
      'KakaoTalk calendar event (create)',
      'Create an event in a KakaoTalk calendar.',
      '카카오톡 캘린더 일정 만들기',
      {
        calendar_id: {
          type: 'string',
          minLength: 1,
          maxLength: 100,
          default: 'primary',
          description:
            'Calendar id from kakao.list_calendars; default the primary calendar.',
        },
        ...eventFields,
        all_day: { type: 'boolean', default: false },
      },
      ['title', 'start_at', 'end_at'],
      eventId,
      'soft',
    ),
    tool(
      'kakao.update_calendar_event',
      'talk_calendar',
      'KakaoTalk calendar event (update)',
      'Change an event you host. Send at least one field; a time change needs both start_at and end_at.',
      '카카오톡 캘린더 일정 수정',
      {
        event_id: { type: 'string', minLength: 1, maxLength: 100 },
        ...eventFields,
        recur_update_type: recur,
      },
      ['event_id'],
      eventId,
      true,
    ),
    tool(
      'kakao.delete_calendar_event',
      'talk_calendar',
      'KakaoTalk calendar event (delete)',
      'Delete an event you host.',
      '카카오톡 캘린더 일정 삭제',
      {
        event_id: { type: 'string', minLength: 1, maxLength: 100 },
        recur_update_type: recur,
      },
      ['event_id'],
      output({ deleted: { type: 'boolean' } }),
      true,
    ),
  ],
};
