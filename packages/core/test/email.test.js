import test from 'node:test';
import assert from 'node:assert/strict';
import { createMailer } from '../src/email/index.js';
import { signInCodeMessage, inviteMessage } from '../src/email/messages.js';
import { checkEmailConfig, isDevelopment } from '../src/config.js';

const msg = { to: 'a@b.test', subject: 'S', text: 'T', html: '<p>T</p>' };
const fake = (res) => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (res instanceof Error) throw res;
    return res;
  };
  return { calls, fetcher };
};

test('resend sends the exact request', async () => {
  const { calls, fetcher } = fake(new Response('{}', { status: 200 }));
  const mailer = createMailer(
    {
      GORI_EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 'KEY',
      GORI_EMAIL_FROM: 'g@x.test',
    },
    { fetcher, log: () => {} },
  );
  assert.equal(mailer.enabled, true);
  assert.equal(await mailer.send(msg), true);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer KEY');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    from: 'g@x.test',
    to: ['a@b.test'],
    subject: 'S',
    text: 'T',
    html: '<p>T</p>',
  });
});

test('mailpit sends the exact request', async () => {
  const { calls, fetcher } = fake(new Response('{}', { status: 200 }));
  const mailer = createMailer(
    { GORI_EMAIL_PROVIDER: 'mailpit', GORI_EMAIL_FROM: 'g@x.test' },
    { fetcher, log: () => {} },
  );
  assert.equal(await mailer.send(msg), true);
  assert.equal(calls[0].url, 'http://localhost:8025/api/v1/send');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    From: { Email: 'g@x.test' },
    To: [{ Email: 'a@b.test' }],
    Subject: 'S',
    Text: 'T',
    HTML: '<p>T</p>',
  });
  const custom = fake(new Response('{}'));
  await createMailer(
    {
      GORI_EMAIL_PROVIDER: 'mailpit',
      GORI_EMAIL_FROM: 'g@x.test',
      GORI_MAILPIT_URL: 'http://mp:1',
    },
    { fetcher: custom.fetcher },
  ).send(msg);
  assert.equal(custom.calls[0].url, 'http://mp:1/api/v1/send');
});

test('mailpit sends a bare sender as Email and splits a display-name sender into Name and Email', async () => {
  for (const [from, expected] of [
    ['g@x.test', { Email: 'g@x.test' }],
    ['Gori Team <g@x.test>', { Name: 'Gori Team', Email: 'g@x.test' }],
  ]) {
    const { calls, fetcher } = fake(new Response('{}'));
    await createMailer(
      { GORI_EMAIL_PROVIDER: 'mailpit', GORI_EMAIL_FROM: from },
      { fetcher },
    ).send(msg);
    assert.deepEqual(JSON.parse(calls[0].init.body).From, expected);
  }
});

test('no provider means disabled and no fetch', async () => {
  const { calls, fetcher } = fake(new Response('{}'));
  const mailer = createMailer({}, { fetcher, log: () => {} });
  assert.equal(mailer.enabled, false);
  assert.equal(await mailer.send(msg), false);
  assert.equal(calls.length, 0);
});

for (const [name, res, line] of [
  [
    'a 500',
    new Response('secret a@b.test KEY', { status: 500 }),
    'email_failed provider=resend status=500',
  ],
  [
    'a thrown fetch',
    new Error('boom a@b.test KEY'),
    'email_failed provider=resend status=network',
  ],
]) {
  test(`${name} resolves false and logs one safe line`, async () => {
    const logs = [];
    const mailer = createMailer(
      {
        GORI_EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 'KEY',
        GORI_EMAIL_FROM: 'g@x.test',
      },
      { fetcher: fake(res).fetcher, log: (l) => logs.push(l) },
    );
    assert.equal(await mailer.send(msg), false);
    assert.deepEqual(logs, [line]);
  });
}

test('checkEmailConfig names the variable, not its value', () => {
  const ok = {
    GORI_EMAIL_PROVIDER: 'resend',
    RESEND_API_KEY: 'k',
    GORI_EMAIL_FROM: 'f@x.test',
  };
  checkEmailConfig({});
  checkEmailConfig(ok);
  const bad = [
    [
      { GORI_EMAIL_PROVIDER: 'smtpSECRET' },
      'GORI_EMAIL_PROVIDER',
      'smtpSECRET',
    ],
    [{ ...ok, RESEND_API_KEY: '' }, 'RESEND_API_KEY'],
    [{ ...ok, GORI_EMAIL_FROM: '' }, 'GORI_EMAIL_FROM'],
    [{ GORI_ENV: 'stagingSECRET' }, 'GORI_ENV', 'stagingSECRET'],
  ];
  for (const [env, name, value] of bad) {
    assert.throws(
      () => checkEmailConfig(env),
      (e) => e.message.includes(name) && !(value && e.message.includes(value)),
    );
  }
});

test('GORI_EMAIL_FROM must be a bare address or Name <address>, with no control characters', () => {
  const env = (from) => ({
    GORI_EMAIL_PROVIDER: 'mailpit',
    GORI_EMAIL_FROM: from,
  });
  checkEmailConfig(env('gori@example.com'));
  checkEmailConfig(env('Gori <gori@example.com>'));
  for (const value of [
    'not an address SECRET',
    'gori@example.com\nBcc: x@y.test',
    'Team <team@example.com',
    'a@b.c, d@e.f',
    'G\u0001 <gori@example.com>',
  ]) {
    assert.throws(
      () => checkEmailConfig(env(value)),
      (e) =>
        e.message.includes('GORI_EMAIL_FROM') &&
        !e.message.includes('SECRET') &&
        !e.message.includes(value),
    );
  }
});

test('isDevelopment', () => {
  assert.equal(isDevelopment({ GORI_ENV: 'development' }), true);
  assert.equal(isDevelopment({}), false);
});

test('messages carry the code or url and differ by language', () => {
  for (const lang of ['en', 'ko']) {
    const s = signInCodeMessage({ code: '12345678', lang });
    assert.ok(
      s.subject && s.text.includes('12345678') && s.html.includes('12345678'),
    );
    const i = inviteMessage({
      url: 'https://g.test/i/abc',
      workspaceName: 'Acme',
      lang,
    });
    assert.ok(
      i.text.includes('https://g.test/i/abc') &&
        i.html.includes('https://g.test/i/abc') &&
        i.text.includes('Acme'),
    );
  }
  assert.notEqual(
    signInCodeMessage({ code: '1', lang: 'ko' }).text,
    signInCodeMessage({ code: '1', lang: 'en' }).text,
  );
  assert.notEqual(
    inviteMessage({ url: 'u', workspaceName: 'W', lang: 'ko' }).subject,
    inviteMessage({ url: 'u', workspaceName: 'W', lang: 'en' }).subject,
  );
  assert.ok(
    inviteMessage({
      url: 'u',
      workspaceName: '<b>x</b>',
      lang: 'en',
    }).html.includes('&lt;b&gt;'),
  );
});

test('an invite greets the invitee by name when one is set, escaped in HTML', () => {
  for (const lang of ['en', 'ko']) {
    const named = inviteMessage({
      url: 'u',
      workspaceName: 'Acme',
      name: 'Bo <b>',
      lang,
    });
    assert.ok(named.text.includes('Bo <b>'));
    assert.ok(
      named.html.includes('Bo &lt;b&gt;') && !named.html.includes('Bo <b>'),
    );
    assert.ok(
      !inviteMessage({ url: 'u', workspaceName: 'Acme', lang }).text.includes(
        'null',
      ),
    );
  }
});
