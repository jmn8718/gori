import { googleCall } from '../google.js';

// Read-only Gmail tools. The access token comes from a resolved connection; nothing here stores or logs it.
// Provider bodies are never forwarded: failures become stable error codes.
const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const API = `${BASE}/messages`;
const MAX_BODY = 20_000;
const METADATA_HEADERS = ['From', 'Subject', 'Date'];
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const ID = /^[A-Za-z0-9_-]{1,128}$/;
// Addresses go straight into headers: `local@domain` or `Name <local@domain>`, never a control character, comma or second address.
const ADDRESS =
  /^(?:[^<>",@]+ <[^\s<>",@;]+@[^\s<>",@;]+>|[^\s<>",@;]+@[^\s<>",@;]+)$/u;
const addresses = (value, max, min = 0) =>
  Array.isArray(value) &&
  value.length >= min &&
  value.length <= max &&
  value.every(
    (item) =>
      typeof item === 'string' &&
      item.length <= 320 &&
      !/\p{Cc}/u.test(item) &&
      ADDRESS.test(item),
  );
const labelIds = (value) =>
  value === undefined ||
  (Array.isArray(value) &&
    value.length <= 20 &&
    value.every(
      (item) => typeof item === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(item),
    ));
const compose = ({
  to,
  cc,
  bcc,
  subject,
  body,
  thread_id,
  in_reply_to,
  ...extra
}) => {
  if (
    Object.keys(extra).length ||
    !addresses(to, 50, 1) ||
    (cc !== undefined && !addresses(cc, 50)) ||
    (bcc !== undefined && !addresses(bcc, 50))
  )
    return null;
  if (
    typeof subject !== 'string' ||
    subject.length > 250 ||
    /\p{Cc}/u.test(subject) ||
    typeof body !== 'string' ||
    body.length > 50_000
  )
    return null;
  if (
    thread_id !== undefined &&
    !(typeof thread_id === 'string' && ID.test(thread_id))
  )
    return null;
  if (
    in_reply_to !== undefined &&
    !(
      typeof in_reply_to === 'string' &&
      /^<[^<>\s\p{Cc}]{1,500}>$/u.test(in_reply_to)
    )
  )
    return null;
  return {
    to,
    ...(cc?.length ? { cc } : {}),
    ...(bcc?.length ? { bcc } : {}),
    subject,
    body,
    ...(thread_id ? { thread_id } : {}),
    ...(in_reply_to ? { in_reply_to } : {}),
  };
};
const only = (field, check) => (rest) => {
  const { [field]: value, ...extra } = rest;
  return Object.keys(extra).length ||
    typeof value !== 'string' ||
    !check.test(value)
    ? null
    : { [field]: value };
};
const WRITE_PARSERS = {
  'gmail.send_email': compose,
  'gmail.create_draft': compose,
  'gmail.forward_message': ({ id, to, note, ...extra }) =>
    Object.keys(extra).length ||
    typeof id !== 'string' ||
    !ID.test(id) ||
    !addresses(to, 50, 1) ||
    (note !== undefined && (typeof note !== 'string' || note.length > 10_000))
      ? null
      : { id, to, ...(note ? { note } : {}) },
  'gmail.send_draft': only('draft_id', ID),
  'gmail.delete_draft': only('draft_id', ID),
  'gmail.trash_message': only('id', ID),
  'gmail.list_labels': (rest) => (Object.keys(rest).length ? null : {}),
  'gmail.modify_labels': ({
    id,
    add_label_ids = [],
    remove_label_ids = [],
    ...extra
  }) =>
    Object.keys(extra).length ||
    typeof id !== 'string' ||
    !ID.test(id) ||
    !labelIds(add_label_ids) ||
    !labelIds(remove_label_ids) ||
    !(add_label_ids.length || remove_label_ids.length)
      ? null
      : { id, add_label_ids, remove_label_ids },
};

// Validates a Gmail tool call's input. Returns { input, connection } (input without the `connection` name) or null when invalid.
export function parseGmailInput(toolId, input) {
  if (!isObject(input)) return null;
  const { connection, ...rest } = input;
  if (
    connection !== undefined &&
    (typeof connection !== 'string' ||
      !connection.trim() ||
      connection.length > 100)
  )
    return null;
  const named = connection === undefined ? undefined : connection.trim();
  if (toolId === 'gmail.search_messages') {
    const { query, max_results = 10, ...extra } = rest;
    if (
      Object.keys(extra).length ||
      typeof query !== 'string' ||
      !query.trim() ||
      query.length > 200
    )
      return null;
    if (!Number.isInteger(max_results) || max_results < 1 || max_results > 25)
      return null;
    return { input: { query: query.trim(), max_results }, connection: named };
  }
  if (toolId === 'gmail.get_message') {
    const { id, ...extra } = rest;
    if (
      Object.keys(extra).length ||
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id)
    )
      return null;
    return { input: { id }, connection: named };
  }
  const write = WRITE_PARSERS[toolId];
  const parsed = write ? write(rest) : null;
  return parsed ? { input: parsed, connection: named } : null;
}

const headerOf = (message, name) =>
  message?.payload?.headers?.find(
    (header) => header?.name?.toLowerCase() === name.toLowerCase(),
  )?.value ?? null;

function textBody(part) {
  if (!isObject(part)) return null;
  if (part.mimeType === 'text/plain' && typeof part.body?.data === 'string')
    return new TextDecoder().decode(
      Uint8Array.from(
        atob(part.body.data.replaceAll('-', '+').replaceAll('_', '/')),
        (character) => character.charCodeAt(0),
      ),
    );
  for (const child of Array.isArray(part.parts) ? part.parts : []) {
    const found = textBody(child);
    if (found !== null) return found;
  }
  return null;
}

const base64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
};
const encoder = new TextEncoder();
// shortcut: a long non-ASCII subject becomes one encoded word (over RFC 2047's 75 characters); Gmail accepts it, split it if a client complains.
const encodeWord = (value) =>
  /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${base64(encoder.encode(value))}?=`;
// A display name is encoded alone so the address stays outside the encoded word.
const encodeAddress = (value) =>
  value.replace(/^([^<]+) </u, (_, name) => `${encodeWord(name)} <`);
// The RFC 5322 message Gmail wants as base64url `raw`. No From: Gmail fills in the account's address.
function mime({ to, cc, bcc, subject, body, in_reply_to }) {
  const lines = [
    `To: ${to.map(encodeAddress).join(', ')}`,
    ...(cc ? [`Cc: ${cc.map(encodeAddress).join(', ')}`] : []),
    ...(bcc ? [`Bcc: ${bcc.map(encodeAddress).join(', ')}`] : []),
    `Subject: ${encodeWord(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    ...(in_reply_to
      ? [`In-Reply-To: ${in_reply_to}`, `References: ${in_reply_to}`]
      : []),
  ];
  const wrapped =
    base64(encoder.encode(body))
      .match(/.{1,76}/g)
      ?.join('\r\n') ?? '';
  return base64(encoder.encode(`${lines.join('\r\n')}\r\n\r\n${wrapped}`))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

// `input` is already validated by parseGmailInput. Result: { status, data | error, providerAttempts }.
export async function runGmail(toolId, input, accessToken, fetcher = fetch) {
  const post = (path, json, method = 'POST') =>
    googleCall(`${BASE}/${path}`, accessToken, fetcher, {
      method,
      json,
      notFound: true,
      limitError: 'provider_rate_limited',
    });
  const sent = ({ body, failure }) =>
    failure ?? {
      status: 200,
      providerAttempts: 1,
      data: { id: body.id, thread_id: body.threadId },
    };
  if (toolId === 'gmail.send_email')
    return sent(
      await post('messages/send', {
        raw: mime(input),
        ...(input.thread_id ? { threadId: input.thread_id } : {}),
      }),
    );
  if (toolId === 'gmail.create_draft') {
    const { body, failure } = await post('drafts', {
      message: {
        raw: mime(input),
        ...(input.thread_id ? { threadId: input.thread_id } : {}),
      },
    });
    return (
      failure ?? {
        status: 200,
        providerAttempts: 1,
        data: { draft_id: body.id, message_id: body.message?.id },
      }
    );
  }
  if (toolId === 'gmail.send_draft')
    return sent(await post('drafts/send', { id: input.draft_id }));
  if (toolId === 'gmail.delete_draft') {
    const { failure } = await post(
      `drafts/${input.draft_id}`,
      undefined,
      'DELETE',
    );
    return (
      failure ?? { status: 200, providerAttempts: 1, data: { deleted: true } }
    );
  }
  if (toolId === 'gmail.modify_labels') {
    const { body, failure } = await post(`messages/${input.id}/modify`, {
      addLabelIds: input.add_label_ids,
      removeLabelIds: input.remove_label_ids,
    });
    return (
      failure ?? {
        status: 200,
        providerAttempts: 1,
        data: {
          id: body.id,
          label_ids: Array.isArray(body.labelIds) ? body.labelIds : [],
        },
      }
    );
  }
  if (toolId === 'gmail.trash_message') {
    const { body, failure } = await post(`messages/${input.id}/trash`, {});
    return (
      failure ?? { status: 200, providerAttempts: 1, data: { id: body.id } }
    );
  }
  if (toolId === 'gmail.list_labels') {
    const { body, failure } = await googleCall(
      `${BASE}/labels`,
      accessToken,
      fetcher,
      { limitError: 'provider_rate_limited' },
    );
    return (
      failure ?? {
        status: 200,
        providerAttempts: 1,
        data: {
          labels: (Array.isArray(body.labels) ? body.labels : [])
            .filter(isObject)
            .map((label) => ({
              id: label.id,
              name: label.name,
              type: label.type,
            })),
        },
      }
    );
  }
  if (toolId === 'gmail.forward_message') {
    const url = new URL(`${API}/${encodeURIComponent(input.id)}`);
    url.searchParams.set('format', 'full');
    const original = await googleCall(url, accessToken, fetcher, {
      notFound: true,
      limitError: 'provider_rate_limited',
    });
    if (original.failure) return original.failure;
    const quoted = (textBody(original.body.payload) ?? '')
      .slice(0, MAX_BODY)
      .replaceAll('\r\n', '\n')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    const note = input.note ? `${input.note}\n\n` : '';
    const head = ['From', 'Date', 'Subject', 'To']
      .map((name) => [name, headerOf(original.body, name)])
      .filter(([, value]) => value)
      .map(([name, value]) => `${name}: ${value.replace(/\p{Cc}/gu, ' ')}`);
    const subject = (headerOf(original.body, 'Subject') ?? '')
      .replace(/\p{Cc}/gu, ' ')
      .slice(0, 245);
    const result = sent(
      await post('messages/send', {
        raw: mime({
          to: input.to,
          subject: `Fwd: ${subject}`,
          body: `${note}---------- Forwarded message ----------\n${head.join('\n')}\n\n${quoted}`,
        }),
      }),
    );
    return { ...result, providerAttempts: 2 };
  }
  const metadata = (id) => {
    const url = new URL(`${API}/${encodeURIComponent(id)}`);
    url.searchParams.set('format', 'metadata');
    for (const name of METADATA_HEADERS)
      url.searchParams.append('metadataHeaders', name);
    return url;
  };
  if (toolId === 'gmail.get_message') {
    const url = new URL(`${API}/${encodeURIComponent(input.id)}`);
    url.searchParams.set('format', 'full');
    const { body, failure } = await googleCall(url, accessToken, fetcher, {
      limitError: 'provider_rate_limited',
    });
    if (failure) return failure;
    const text = textBody(body?.payload) ?? '';
    return {
      status: 200,
      providerAttempts: 1,
      data: {
        id: body.id,
        thread_id: body.threadId,
        snippet: body.snippet ?? '',
        from: headerOf(body, 'From'),
        to: headerOf(body, 'To'),
        subject: headerOf(body, 'Subject'),
        date: headerOf(body, 'Date'),
        body: text.slice(0, MAX_BODY),
      },
    };
  }
  const list = new URL(API);
  list.searchParams.set('q', input.query);
  list.searchParams.set('maxResults', String(input.max_results));
  const listed = await googleCall(list, accessToken, fetcher, {
    limitError: 'provider_rate_limited',
  });
  if (listed.failure) return listed.failure;
  const ids = (Array.isArray(listed.body?.messages) ? listed.body.messages : [])
    .map((message) => message?.id)
    .filter(
      (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id),
    );
  const reads = await Promise.all(
    ids.map((id) =>
      googleCall(metadata(id), accessToken, fetcher, {
        limitError: 'provider_rate_limited',
      }),
    ),
  );
  const failed = reads.find((read) => read.failure);
  if (failed) return failed.failure;
  return {
    status: 200,
    providerAttempts: 1,
    data: {
      messages: reads.map(({ body }) => ({
        id: body.id,
        thread_id: body.threadId,
        snippet: body.snippet ?? '',
        from: headerOf(body, 'From'),
        subject: headerOf(body, 'Subject'),
        date: headerOf(body, 'Date'),
      })),
    },
  };
}
