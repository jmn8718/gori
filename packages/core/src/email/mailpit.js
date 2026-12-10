// GORI_EMAIL_FROM is a bare address or `Name <address>` (checked at startup); Mailpit wants the two parts apart.
const sender = (from) => {
  const display = /^(.+) <([^<>]+)>$/.exec(from);
  return display ? { Name: display[1], Email: display[2] } : { Email: from };
};

export default ({ to, subject, text, html }, { env, fetcher }) =>
  fetcher(
    `${(env.GORI_MAILPIT_URL || 'http://localhost:8025').replace(/\/+$/, '')}/api/v1/send`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        From: sender(env.GORI_EMAIL_FROM),
        To: [{ Email: to }],
        Subject: subject,
        Text: text,
        HTML: html,
      }),
    },
  );
