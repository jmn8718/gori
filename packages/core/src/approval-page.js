import { oauthProviders } from './oauth/providers.js';

// The account owner's page for one held write: review, then every outcome. Fixed text per state in English and Korean; every value from the
// store (tool, label, input, token, error code) is HTML-escaped. Same look and CSP as the OAuth result page, plus form posts to this origin only.
const COPY = {
  review: ['Approve this action?', '이 작업을 승인할까요?'],
  invalid: ['This link is not valid.', '이 링크는 유효하지 않습니다.'],
  pending: [
    'Nothing happened. The request is still waiting for approval.',
    '아무 일도 일어나지 않았습니다. 요청은 아직 승인을 기다리고 있습니다.',
  ],
  mismatch: [
    'This is not the account that was asked to approve. Nothing happened.',
    '승인을 요청받은 계정이 아닙니다. 아무 일도 일어나지 않았습니다.',
  ],
  denied: ['Denied. Nothing was run.', '거절했습니다. 실행된 것이 없습니다.'],
  expired: [
    'This request expired. Nothing was run.',
    '요청이 만료되었습니다. 실행된 것이 없습니다.',
  ],
  approved_ok: [
    'Approved. The action ran.',
    '승인했습니다. 작업이 실행되었습니다.',
  ],
  approved_failed: [
    'Approved, but running it failed:',
    '승인했지만 실행에 실패했습니다:',
  ],
  settled: [
    'This request was already handled.',
    '이 요청은 이미 처리되었습니다.',
  ],
};
const headersFor = (formAction) => ({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`,
});
const STYLE =
  '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;min-height:100vh;place-items:center;background:#0f172a;color:#e2e8f0}main{max-width:36rem;padding:2rem}h1{font-size:1.25rem}h2{font-size:1rem}dt{color:#94a3b8;font-size:.875rem}dd{margin:0 0 .75rem;overflow-wrap:anywhere}pre{white-space:pre-wrap;margin:0}.actions{display:flex;gap:.75rem}button{font:inherit;padding:.5rem 1rem;border-radius:.375rem;border:1px solid #475569;background:#1e293b;color:inherit;cursor:pointer}a{color:#93c5fd}</style>';
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );
const field = (name, value) => `<dt>${escape(name)}</dt><dd>${value}</dd>`;
const valueOf = (value) =>
  value !== null && typeof value === 'object'
    ? `<pre>${escape(JSON.stringify(value, null, 2))}</pre>`
    : escape(value);

// `error`: the stable code shown on `approved_failed`. `review`: the browser binding value posted back with Approve. Returns a Response.
export function renderApprovalPage(
  state,
  { approval, tool, connection, input, token, review, error } = {},
) {
  const [en, ko] = COPY[state] ?? COPY.invalid;
  let body = `<h1>${en}${state === 'approved_failed' ? ` <code>${escape(error ?? 'failed')}</code>` : ''}</h1><p lang="ko">${ko}</p>`;
  if (state === 'review') {
    const provider =
      oauthProviders[connection?.provider]?.name.en ??
      connection?.provider ??
      '';
    const form = (action, label, labelKo) =>
      `<form method="post" action="/v1/approvals/${encodeURIComponent(approval.id)}/${action}"><input type="hidden" name="t" value="${escape(token)}">${action === 'approve' ? `<input type="hidden" name="r" value="${escape(review ?? '')}">` : ''}<button type="submit">${label} · <span lang="ko">${labelKo}</span></button></form>`;
    body += `<dl>${field('Account · 계정', escape(`${provider}: ${connection?.label ?? ''}`))}${field('Action · 작업', `${escape(tool?.title ?? approval.toolId)} <code>${escape(approval.toolId)}</code>`)}${field('Expires · 만료', escape(approval.expiresAt))}</dl>
<h2>Input · 입력</h2><dl>${Object.entries(input ?? {})
      .map(([name, value]) => field(name, valueOf(value)))
      .join('')}</dl>
<div class="actions">${form('approve', 'Approve', '승인')}${form('deny', 'Deny', '거절')}</div>`;
  } else {
    body += '<p>You can close this tab. · 이 탭은 닫아도 됩니다.</p>';
  }
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Gori</title>
${STYLE}</head>
<body><main data-state="${escape(state in COPY ? state : 'invalid')}"><p>Gori</p>${body}</main></body></html>`;
  return new Response(html, { status: 200, headers: headersFor("'self'") });
}

// Approve answers this same-origin page instead of a redirect: form-action would also govern every redirect the provider's sign-in makes.
// A meta refresh (not governed by CSP) and a visible link take the person to the provider.
export function renderContinuePage(authorizeUrl, provider) {
  const url = escape(authorizeUrl);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="0;url=${url}"><title>Gori</title>
${STYLE}</head>
<body><main data-state="continue"><p>Gori</p><p><a href="${url}">Continue to ${escape(oauthProviders[provider]?.name.en ?? provider)} · <span lang="ko">${escape(oauthProviders[provider]?.name.ko ?? provider)}(으)로 계속</span></a></p></main></body></html>`;
  return new Response(html, { status: 200, headers: headersFor("'none'") });
}
