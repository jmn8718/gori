// Naver Login profile (read) and Naver Calendar event create (write) on a connected Naver account (#33). Naver connections have no
// scopes (consent items are set in Naver's console), so no tool asks for one.
import { connected, nullable, object, output, str } from '../schema.js';
import { parseNaverInput, runNaver } from './api.js';

const tool = (fields, properties, required, out) => ({
  ...fields,
  input: object(properties, required),
  output: out,
  ...connected(fields.id, parseNaverInput, runNaver),
});

export default {
  id: 'naver',
  contract: 1,
  kind: 'oauth',
  name: { en: 'Naver', ko: '네이버' },
  description: {
    en: 'Read the profile of the Naver accounts people connect and add events to their Naver calendar. The profile items (name, email and so on) are chosen on developers.naver.com.',
    ko: '연결한 네이버 계정의 프로필을 보고 네이버 캘린더에 일정을 추가합니다. 프로필 항목(이름, 이메일 등)은 developers.naver.com 에서 선택합니다.',
  },
  // Only Naver's OIDC flow documents PKCE.
  oauth: {
    title: 'Naver',
    // No scopes to choose: shown on its OAuth app form.
    hint: {
      en: 'Naver has no scopes to choose. The profile items the app may read are set on developers.naver.com.',
      ko: '네이버는 여기서 고를 권한이 없습니다. 앱이 읽을 수 있는 프로필 항목은 developers.naver.com 에서 설정합니다.',
    },
    authUrl: 'https://nid.naver.com/oauth2.0/authorize',
    tokenUrl: 'https://nid.naver.com/oauth2.0/token',
    userinfoUrl: 'https://openapi.naver.com/v1/nid/me',
    revokeUrl: 'https://nid.naver.com/oauth2.0/revoke',
    allowedScopes: [],
    baseScopes: [],
    pkce: false,
    style: 'naver',
    reauthParams: { auth_type: 'reauthenticate' },
  },
  tools: [
    tool(
      {
        access: 'read',
        id: 'naver.get_profile',
        title: 'Naver profile',
        summary:
          "The connected Naver account's id and the profile items the account agreed to share (nickname, name, email and so on).",
        description: '네이버 프로필',
      },
      {},
      [],
      output({
        id: str,
        nickname: nullable,
        name: nullable,
        email: nullable,
        gender: nullable,
        age: nullable,
        birthday: nullable,
        birthyear: nullable,
        profile_image: nullable,
        mobile: nullable,
      }),
    ),
    tool(
      {
        access: 'write',
        approval: 'none',
        destructive: false,
        id: 'naver.create_calendar_event',
        title: 'Naver calendar event (create)',
        summary:
          "Create an event in the connected Naver account's default calendar.",
        description: '네이버 캘린더 일정 만들기',
      },
      {
        title: { type: 'string', minLength: 1, maxLength: 100 },
        start_at: {
          type: 'string',
          description: 'Start, RFC 3339 such as 2026-12-01T09:00:00+09:00.',
        },
        end_at: {
          type: 'string',
          description: 'End, RFC 3339, after start_at.',
        },
        description: { type: 'string', minLength: 1, maxLength: 5000 },
        location: { type: 'string', minLength: 1, maxLength: 100 },
      },
      ['title', 'start_at', 'end_at'],
      output({ created: { type: 'boolean' } }),
    ),
  ],
};
