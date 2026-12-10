// Gmail on a connected Google account: message search and read, and writes and labels. send, compose and modify are restricted or
// sensitive Google scopes.
import { google } from '../google.js';
import { accessOf, connected, object, output, str } from '../schema.js';
import { parseGmailInput, runGmail } from './api.js';

const GMAIL = 'https://www.googleapis.com/auth/gmail.';
const header = { type: ['string', 'null'] }; // null when the message has no such header
const message = {
  id: str,
  thread_id: str,
  snippet: str,
  from: header,
  subject: header,
  date: header,
};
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
  ...connected(id, parseGmailInput, runGmail),
});
const emails = (max, description) => ({
  type: 'array',
  maxItems: max,
  items: { type: 'string', maxLength: 320 },
  description,
});
const gmailId = (description) => ({
  type: 'string',
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9_-]+$',
  description,
});
const labels = (description) => ({
  type: 'array',
  maxItems: 20,
  items: {
    type: 'string',
    minLength: 1,
    maxLength: 100,
    pattern: '^[A-Za-z0-9_-]+$',
  },
  description,
});
const compose = {
  to: {
    ...emails(
      50,
      'Recipients (1-50), each `name@example.com` or `Name <name@example.com>`.',
    ),
    minItems: 1,
  },
  cc: emails(50, 'Cc recipients.'),
  bcc: emails(50, 'Bcc recipients.'),
  subject: { type: 'string', maxLength: 250 },
  body: { type: 'string', maxLength: 50000, description: 'Plain text body.' },
  thread_id: gmailId('Thread to add the message to.'),
  in_reply_to: {
    type: 'string',
    maxLength: 502,
    pattern: '^<[^<>\\s]+>$',
    description:
      'Message-ID header value (with angle brackets) of the message being answered.',
  },
};
const draftId = { draft_id: gmailId('Draft id from gmail.create_draft.') };
const sent = output({ id: str, thread_id: str });
const deleted = output({ deleted: { type: 'boolean' } });

export default {
  id: 'gmail',
  contract: 1,
  kind: 'oauth',
  name: { en: 'Gmail', ko: '지메일' },
  description: {
    en: 'Search and read Gmail in the Google accounts people connect, and send, forward, draft, label and trash messages.',
    ko: '연결한 구글 계정의 지메일을 검색하고 읽으며, 메일 보내기, 전달, 임시보관, 라벨 변경, 휴지통 이동을 합니다.',
  },
  oauth: google,
  tools: [
    tool(
      'gmail.search_messages',
      GMAIL + 'readonly',
      'Gmail message search',
      'Search messages in a connected Gmail account (read-only).',
      '지메일 메시지 검색',
      {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        max_results: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
      },
      ['query'],
      output({ messages: { type: 'array', items: output(message) } }),
    ),
    tool(
      'gmail.get_message',
      GMAIL + 'readonly',
      'Gmail message',
      'Read one message from a connected Gmail account (read-only).',
      '지메일 메시지 읽기',
      {
        id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: '^[A-Za-z0-9_-]+$',
        },
      },
      ['id'],
      output({ ...message, to: header, body: str }),
    ),
    tool(
      'gmail.send_email',
      GMAIL + 'send',
      'Gmail send email',
      'Send a plain-text email from the connected Gmail account.',
      '지메일 메일 보내기',
      compose,
      ['to', 'subject', 'body'],
      sent,
      'soft',
    ),
    tool(
      'gmail.forward_message',
      [GMAIL + 'send', GMAIL + 'readonly'],
      'Gmail forward message',
      'Forward a message (its plain text, no attachments) to new recipients, with an optional note.',
      '지메일 메일 전달',
      {
        id: gmailId('Message id to forward.'),
        to: compose.to,
        note: {
          type: 'string',
          maxLength: 10000,
          description: 'Text added above the forwarded message.',
        },
      },
      ['id', 'to'],
      sent,
      'soft',
    ),
    tool(
      'gmail.create_draft',
      GMAIL + 'compose',
      'Gmail create draft',
      'Save a plain-text draft in the connected Gmail account without sending it.',
      '지메일 임시보관함 저장',
      compose,
      ['to', 'subject', 'body'],
      output({ draft_id: str, message_id: str }),
      'soft',
    ),
    tool(
      'gmail.send_draft',
      GMAIL + 'compose',
      'Gmail send draft',
      'Send an existing draft.',
      '지메일 임시보관 메일 보내기',
      draftId,
      ['draft_id'],
      sent,
      'soft',
    ),
    tool(
      'gmail.delete_draft',
      GMAIL + 'compose',
      'Gmail delete draft',
      'Permanently delete a draft.',
      '지메일 임시보관 메일 삭제',
      draftId,
      ['draft_id'],
      deleted,
      true,
    ),
    tool(
      'gmail.modify_labels',
      GMAIL + 'modify',
      'Gmail change labels',
      'Add or remove labels on a message (at least one list); label ids come from gmail.list_labels.',
      '지메일 라벨 변경',
      {
        id: gmailId('Message id.'),
        add_label_ids: labels('Label ids to add.'),
        remove_label_ids: labels('Label ids to remove.'),
      },
      ['id'],
      output({ id: str, label_ids: { type: 'array', items: str } }),
      true,
    ),
    tool(
      'gmail.trash_message',
      GMAIL + 'modify',
      'Gmail trash message',
      'Move a message to the trash.',
      '지메일 메일 휴지통으로 이동',
      { id: gmailId('Message id.') },
      ['id'],
      output({ id: str }),
      true,
    ),
    tool(
      'gmail.list_labels',
      GMAIL + 'labels',
      'Gmail labels',
      "The connected account's labels (id, name, type).",
      '지메일 라벨 목록',
      {},
      [],
      output({
        labels: {
          type: 'array',
          items: output({ id: str, name: str, type: str }),
        },
      }),
    ),
  ],
};
