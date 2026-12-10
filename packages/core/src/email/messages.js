const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );
const wrap = (...lines) => ({
  text: lines.join('\n\n'),
  html: lines.map((l) => `<p>${l}</p>`).join(''),
});

export function signInCodeMessage({ code, lang }) {
  const ko = lang === 'ko';
  const intro = ko ? '고리 로그인 코드입니다.' : 'Your Gori sign-in code is:';
  const note = ko
    ? '이 코드는 곧 만료됩니다. 요청하지 않으셨다면 이 메일을 무시하세요.'
    : 'It expires soon. If you did not request it, ignore this email.';
  const { text, html } = wrap(intro, code, note);
  return {
    subject: ko ? '고리 로그인 코드' : 'Your Gori sign-in code',
    text,
    html: html.replace(
      `<p>${code}</p>`,
      `<p><strong style="font-size:24px;letter-spacing:4px">${esc(code)}</strong></p>`,
    ),
  };
}

// `name` is the invitee's name when the inviter gave one; the message then opens with a greeting.
export function inviteMessage({ url, workspaceName, name, lang }) {
  const ko = lang === 'ko';
  const intro = ko
    ? `${workspaceName} 워크스페이스에 초대되었습니다.`
    : `You have been invited to the ${workspaceName} workspace on Gori.`;
  return invitation({
    url,
    name,
    ko,
    intro,
    subject: ko
      ? `${workspaceName} 워크스페이스 초대`
      : `Invitation to ${workspaceName} on Gori`,
  });
}

// Another kind of invite (a plugin's): `intro` says what to, `subject` is the email's subject.
export function invitation({ url, name, ko, intro, subject }) {
  const greeting = name
    ? ko
      ? `${name}님, 안녕하세요.`
      : `Hi ${name},`
    : null;
  const cta = ko
    ? '아래 링크에서 초대를 수락하세요.'
    : 'Accept the invitation with this link:';
  const lines = [greeting, intro, cta].filter(Boolean);
  return {
    subject,
    text: wrap(...lines, url).text,
    html: wrap(...lines.map(esc), `<a href="${esc(url)}">${esc(url)}</a>`).html,
  };
}

// A write waits for a workspace member (#48). No request carries a language here, so the message is in English and Korean.
// Never the call's input: only the tool and the dashboard link, which needs a signed-in member.
export function approvalMessage({ url, workspaceName, toolId }) {
  const lines = [
    `An agent in the ${workspaceName} workspace asks to run ${toolId}. It waits for a member's approval and expires soon.`,
    `${workspaceName} 워크스페이스의 에이전트가 ${toolId} 실행을 요청했습니다. 멤버의 승인을 기다리고 있으며 곧 만료됩니다.`,
    'Review it on the dashboard / 대시보드에서 확인하세요:',
  ];
  return {
    subject: `Approval needed in ${workspaceName} / 승인 요청`,
    text: wrap(...lines, url).text,
    html: wrap(...lines.map(esc), `<a href="${esc(url)}">${esc(url)}</a>`).html,
  };
}
