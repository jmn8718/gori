export default ({ to, subject, text, html }, { env, fetcher }) =>
  fetcher('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from: env.GORI_EMAIL_FROM,
      to: [to],
      subject,
      text,
      html,
    }),
  });
