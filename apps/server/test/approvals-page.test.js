import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKey } from '@gorihq/storage/crypto';
import { openStore } from '@gorihq/storage/node';
import { tools } from '@gorihq/core/tools';
import { createHandler } from '../src/handler.js';

const dir = mkdtempSync(join(tmpdir(), 'gori-approval-page-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const PUBLIC = 'https://gori.example';
const TOOL = 'kakao.list_calendar_events';
const ACCOUNT = '4242';
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
// A write-marked copy of a real Kakao tool that takes input: the real catalog has no write tool that needs approval yet.
const catalog = tools.map((tool) =>
  tool.id === TOOL ? { ...tool, access: 'write', approval: 'required' } : tool,
);
const INPUT = {
  calendar_id: '<script>alert(1)</script>',
  from: '2026-12-01T00:00:00Z',
  to: '2026-12-02T00:00:00Z',
};

async function world(file) {
  const env = {
    GORI_STORAGE: 'sqlite',
    GORI_SQLITE_PATH: join(dir, file),
    GORI_ENCRYPTION_KEYS: `k1:${generateKey()}`,
    GORI_PUBLIC_URL: PUBLIC,
  };
  const store = await openStore(env);
  await store.setOAuthProvider('kakao', {
    clientId: 'cid',
    clientSecret: 'cs',
    scopes: ['profile_nickname', 'talk_calendar'],
    enabled: true,
  });
  // The signed-in account the fake Kakao reports; tests change it for a mismatch.
  const kakao = { me: ACCOUNT, writes: 0, writeStatus: 200 };
  const fetcher = async (url) => {
    const { host, pathname } = new URL(String(url));
    if (host === 'kauth.kakao.com' && pathname === '/oauth/token')
      return Response.json({ access_token: 'verify-token' });
    if (host === 'kapi.kakao.com' && pathname === '/v2/user/me')
      return new Response(
        `{"id":${kakao.me},"kakao_account":{"profile":{"nickname":"x"}}}`,
        { headers: { 'content-type': 'application/json' } },
      );
    if (host === 'kapi.kakao.com' && pathname === '/v2/api/calendar/events') {
      kakao.writes += 1;
      return Response.json(
        kakao.writeStatus === 200
          ? { events: [] }
          : { msg: 'provider secret detail' },
        { status: kakao.writeStatus },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const handler = createHandler(env, { store, catalog, fetcher });
  const ws = await store.createWorkspace('Acme');
  const { id: connectionId } = await store.upsertConnection({
    workspaceId: ws.id,
    provider: 'kakao',
    integration: 'kakao',
    label: '민지 <b>',
    accountRef: ACCOUNT,
    scopes: ['profile_nickname', 'talk_calendar'],
    tokens: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
  });
  const { token: key, id: keyId } = await store.createApiKey(ws.id, 'agent');
  const call = (path, { method = 'GET', body, headers } = {}) =>
    handler(new Request(`https://gori.test${path}`, { method, headers, body }));
  const authed = (path, opts = {}) =>
    call(path, {
      ...opts,
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        ...opts.headers,
      },
    });
  // Holds a write and returns its approval id and link token.
  const hold = async (idem = 'k-1') => {
    const res = await authed(`/v1/tools/${TOOL}/execute`, {
      method: 'POST',
      body: JSON.stringify(INPUT),
      headers: { 'idempotency-key': idem },
    });
    const { approval_id: id, approval_url: url } = await res.json();
    return { id, token: new URL(url).searchParams.get('t') };
  };
  const review = (id, token) =>
    call(
      `/v1/approvals/${id}/review${token === undefined ? '' : `?t=${encodeURIComponent(token)}`}`,
    );
  const form = (id, action, token, { r, cookie } = {}) =>
    call(`/v1/approvals/${id}/${action}`, {
      method: 'POST',
      body: new URLSearchParams({
        ...(token === undefined ? {} : { t: token }),
        ...(r === undefined ? {} : { r }),
      }),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(cookie ? { cookie } : {}),
      },
    });
  // The owner's browser: opens the review page (which sets the review cookie and the hidden field), then posts Approve with both.
  const session = async (id, token) => {
    const res = await review(id, token);
    const html = await res.text();
    return {
      r: /name="r" value="([^"]*)"/.exec(html)?.[1],
      cookie: cookieOf(res, `gori_review_${id}`),
    };
  };
  // Posts Approve and reads the continue page: { status, html, url (the provider sign-in it leads to), state, setCookie, verify (name=value) }.
  const approve = async (id, token, browser) => {
    const res = await form(
      id,
      'approve',
      token,
      browser ?? (await session(id, token)),
    );
    const html = await res.text();
    const refresh = /<meta http-equiv="refresh" content="0;url=([^"]*)">/.exec(
      html,
    )?.[1];
    const url = refresh && new URL(refresh.replaceAll('&amp;', '&'));
    return {
      status: res.status,
      headers: res.headers,
      html,
      url,
      state: url?.searchParams.get('state'),
      setCookie: res.headers.getSetCookie(),
      verify: cookieOf(res, `gori_verify_${id}`),
    };
  };
  // Follows the provider back to the callback, carrying the verify cookie Approve set unless `cookie` is false (another browser).
  const callback = (approved, { cookie = true, query = 'code=c' } = {}) =>
    call(
      `/v1/oauth/callback?${query}&state=${encodeURIComponent(approved.state)}`,
      { headers: cookie ? { cookie: approved.verify } : {} },
    );
  const poll = async (id) => (await authed(`/v1/approvals/${id}`)).json();
  const actions = async () =>
    (await store.listAuditEvents({ workspaceId: ws.id })).map((e) => e.action);
  // Every approval event is enqueued for the workspace's webhook (#78).
  await store.putWebhookSubscription(ws.id, {
    url: 'https://hooks.example.com/',
    events: [
      'approval.approved',
      'approval.failed',
      'approval.denied',
      'approval.expired',
    ],
    secret: 'whsec_c2VjcmV0',
  });
  const webhookEvents = async () =>
    (await store.listWebhookDeliveries(ws.id, { limit: 100 }))
      .map((delivery) => delivery.event_type)
      .sort();
  return {
    env,
    store,
    ws,
    key,
    keyId,
    call,
    connectionId,
    kakao,
    hold,
    review,
    form,
    session,
    approve,
    callback,
    poll,
    actions,
    webhookEvents,
  };
}
// `name=value` of a Set-Cookie the response sets, for sending back.
const cookieOf = (res, name) =>
  res.headers
    .getSetCookie()
    .map((line) => line.split(';')[0])
    .find((pair) => pair.startsWith(`${name}=`));
const stateOf = async (res) =>
  /data-state="([a-z_]+)"/.exec(await res.text())?.[1];

test('the review page shows the action, the account and the escaped input, under a strict CSP', async () => {
  const { store, hold, review } = await world('review.sqlite');
  try {
    const { id, token } = await hold();
    const res = await review(id, token);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), CSP);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(html, /data-state="review"/);
    assert.match(html, /KakaoTalk calendar events/);
    assert.match(html, /Kakao: 민지 &lt;b&gt;/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.ok(!html.includes('<script'));
    assert.match(html, /2026-12-01T00:00:00Z/);
    assert.match(
      html,
      new RegExp(`<input type="hidden" name="t" value="${token}">`),
    );
    assert.match(html, new RegExp(`action="/v1/approvals/${id}/approve"`));
    assert.match(
      html,
      /<input type="hidden" name="r" value="[A-Za-z0-9_-]{43}">/,
    );
    const [setCookie] = res.headers.getSetCookie();
    assert.match(
      setCookie,
      new RegExp(
        `^gori_review_${id}=[A-Za-z0-9_-]{43}; Path=/v1/approvals/${id}; Max-Age=\\d+; HttpOnly; SameSite=Strict; Secure$`,
      ),
    );
    assert.ok(Number(/Max-Age=(\d+)/.exec(setCookie)[1]) <= 15 * 60);
  } finally {
    await store.close();
  }
});

test("a wrong, missing or other approval's token is invalid, and deny with one changes nothing", async () => {
  const { store, ws, hold, review, form } = await world('invalid.sqlite');
  try {
    const first = await hold('k-1');
    const second = await hold('k-2');
    assert.equal(await stateOf(await review(first.id, 'wrong')), 'invalid');
    assert.equal(await stateOf(await review(first.id)), 'invalid');
    assert.equal(
      await stateOf(await review(first.id, second.token)),
      'invalid',
    );
    assert.equal(
      await stateOf(await review('apr_nope', first.token)),
      'invalid',
    );
    assert.equal(
      await stateOf(await form(first.id, 'deny', 'wrong')),
      'invalid',
    );
    assert.equal(await stateOf(await form(first.id, 'deny')), 'invalid');
    assert.equal(
      await stateOf(await form(first.id, 'approve', second.token)),
      'invalid',
    );
    assert.equal((await store.getApproval(ws.id, first.id)).status, 'pending');
  } finally {
    await store.close();
  }
});

test('deny settles the approval as denied, once, and audits it from the link', async () => {
  const { store, ws, hold, form, review, poll, kakao, webhookEvents } =
    await world('deny.sqlite');
  try {
    const { id, token } = await hold();
    assert.equal(await stateOf(await form(id, 'deny', token)), 'denied');
    assert.equal((await poll(id)).status, 'denied');
    assert.equal(await stateOf(await review(id, token)), 'denied');
    assert.equal(await stateOf(await form(id, 'approve', token)), 'denied');
    assert.equal(await store.getApprovalInput(ws.id, id), null);
    const denied = (await store.listAuditEvents({ workspaceId: ws.id })).filter(
      (e) => e.action === 'approval.denied',
    );
    assert.equal(denied.length, 1);
    assert.equal(denied[0].actor, 'link');
    assert.equal(kakao.writes, 0);
    assert.deepEqual(await webhookEvents(), ['approval.denied']);
  } finally {
    await store.close();
  }
});

test('approve answers a same-origin page that continues to a Kakao sign-in forcing a login, unless the connection allows a quick one', async () => {
  const { store, ws, connectionId, hold, session, approve } =
    await world('approve.sqlite');
  try {
    const { id, token } = await hold();
    const browser = await session(id, token);
    const res = await approve(id, token, browser);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('location'), null);
    assert.equal(
      res.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(
      res.url.origin + res.url.pathname,
      'https://kauth.kakao.com/oauth/authorize',
    );
    assert.equal(res.url.searchParams.get('prompt'), 'login');
    // The link and the refresh carry the same URL, escaped (& as &amp;).
    const escaped = res.url.href.replaceAll('&', '&amp;');
    assert.ok(res.html.includes(`<a href="${escaped}">Continue to Kakao`));
    assert.match(res.html, /카카오\(으\)로 계속/);
    assert.ok(
      res.html.includes(
        `<meta http-equiv="refresh" content="0;url=${escaped}">`,
      ),
    );
    await store.setConnectionApprovalSignin(ws.id, connectionId, 'quick');
    const quick = await approve(id, token, browser);
    assert.equal(quick.url.searchParams.has('prompt'), false);
  } finally {
    await store.close();
  }
});

test("the owner's sign-in runs the write once, records it and erases the input; a second sign-in is settled", async () => {
  const {
    store,
    ws,
    hold,
    approve,
    callback,
    poll,
    actions,
    kakao,
    webhookEvents,
  } = await world('match.sqlite');
  try {
    const { id, token } = await hold();
    const first = await approve(id, token);
    const second = await approve(id, token);
    assert.equal(await stateOf(await callback(first)), 'approved_ok');
    assert.equal(kakao.writes, 1);
    const polled = await poll(id);
    assert.equal(polled.status, 'approved');
    assert.ok(polled.execution_id);
    assert.equal(polled.error, undefined);
    assert.equal(await store.getApprovalInput(ws.id, id), null);
    const audit = await actions();
    assert.ok(
      audit.includes('approval.approved') && audit.includes('tool.write'),
    );
    const approved = (await store.listAuditEvents({ workspaceId: ws.id })).find(
      (e) => e.action === 'approval.approved',
    );
    assert.equal(approved.actor, 'link');

    assert.equal(await stateOf(await callback(second)), 'settled');
    assert.equal(kakao.writes, 1);
    assert.deepEqual(await webhookEvents(), ['approval.approved']);
  } finally {
    await store.close();
  }
});

test("another account's sign-in is a mismatch: nothing runs and the approval stays pending", async () => {
  const { store, ws, hold, approve, callback, actions, kakao } =
    await world('mismatch.sqlite');
  try {
    const { id, token } = await hold();
    kakao.me = '9999';
    assert.equal(
      await stateOf(await callback(await approve(id, token))),
      'mismatch',
    );
    assert.equal((await store.getApproval(ws.id, id)).status, 'pending');
    assert.ok((await actions()).includes('approval.verify_failed'));
    assert.equal(kakao.writes, 0);
  } finally {
    await store.close();
  }
});

test('a sign-in refused at the provider changes nothing', async () => {
  const { store, ws, hold, approve, callback, actions, kakao } =
    await world('refused.sqlite');
  try {
    const { id, token } = await hold();
    assert.equal(
      await stateOf(
        await callback(await approve(id, token), {
          query: 'error=access_denied',
        }),
      ),
      'pending',
    );
    assert.equal((await store.getApproval(ws.id, id)).status, 'pending');
    assert.ok(!(await actions()).includes('approval.verify_failed'));
    assert.equal(kakao.writes, 0);
  } finally {
    await store.close();
  }
});

test('a sign-in after the approval expired settles it as expired and runs nothing', async () => {
  const { store, env, ws, hold, approve, callback, kakao, webhookEvents } =
    await world('expired.sqlite');
  try {
    const { id, token } = await hold();
    const redirect = await approve(id, token);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(env.GORI_SQLITE_PATH);
    db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(
      new Date(Date.now() - 1000).toISOString(),
      id,
    );
    db.close();
    assert.equal(await stateOf(await callback(redirect)), 'expired');
    assert.equal((await store.getApproval(ws.id, id)).status, 'expired');
    assert.equal(kakao.writes, 0);
    assert.deepEqual(await webhookEvents(), ['approval.expired']);
  } finally {
    await store.close();
  }
});

test('a key revoked before the sign-in fails the approval as unauthorized and runs nothing', async () => {
  const { store, ws, keyId, hold, approve, callback, kakao, webhookEvents } =
    await world('revoked.sqlite');
  try {
    const { id, token } = await hold();
    const redirect = await approve(id, token);
    await store.revokeApiKey(ws.id, keyId);
    assert.equal(await stateOf(await callback(redirect)), 'approved_failed');
    const row = await store.getApproval(ws.id, id);
    assert.deepEqual([row.status, row.errorCode], ['failed', 'unauthorized']);
    assert.equal(kakao.writes, 0);
    assert.deepEqual(await webhookEvents(), ['approval.failed']);
  } finally {
    await store.close();
  }
});

test('a provider error after approval keeps it approved with the stable code, and a recheck refusal fails it', async () => {
  const {
    store,
    ws,
    connectionId,
    hold,
    approve,
    callback,
    kakao,
    webhookEvents,
  } = await world('outcome.sqlite');
  try {
    const first = await hold('k-1');
    kakao.writeStatus = 500;
    const page = await (
      await callback(await approve(first.id, first.token))
    ).text();
    assert.match(page, /data-state="approved_failed"/);
    assert.ok(!page.includes('provider secret detail'));
    const row = await store.getApproval(ws.id, first.id);
    assert.equal(row.status, 'approved');
    assert.ok(row.executionId && row.errorCode);
    assert.equal(kakao.writes, 1);

    // The connection is gone by the time the owner signs in: the provider is never called and the approval fails.
    const second = await hold('k-2');
    const redirect = await approve(second.id, second.token);
    await store.deleteConnection(ws.id, connectionId);
    assert.equal(await stateOf(await callback(redirect)), 'approved_failed');
    const failed = await store.getApproval(ws.id, second.id);
    assert.equal(failed.status, 'failed');
    assert.ok(failed.errorCode);
    assert.equal(kakao.writes, 1);
    assert.deepEqual(await webhookEvents(), [
      'approval.approved',
      'approval.failed',
    ]);
  } finally {
    await store.close();
  }
});

test("approve without the review page's cookie, or with another value, starts nothing", async () => {
  const { store, ws, env, hold, form, session } = await world('unbound.sqlite');
  try {
    const { id, token } = await hold();
    const browser = await session(id, token);
    assert.equal(await stateOf(await form(id, 'approve', token)), 'invalid');
    assert.equal(
      await stateOf(await form(id, 'approve', token, { r: browser.r })),
      'invalid',
    );
    assert.equal(
      await stateOf(
        await form(id, 'approve', token, { cookie: browser.cookie }),
      ),
      'invalid',
    );
    assert.equal(
      await stateOf(
        await form(id, 'approve', token, {
          r: 'other',
          cookie: browser.cookie,
        }),
      ),
      'invalid',
    );
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(env.GORI_SQLITE_PATH);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get().n,
      0,
    );
    db.close();
    assert.equal((await store.getApproval(ws.id, id)).status, 'pending');
  } finally {
    await store.close();
  }
});

test('a sign-in started in another browser runs nothing, keeps the approval pending and clears the cookie', async () => {
  const { store, ws, hold, approve, callback, kakao } = await world(
    'other-browser.sqlite',
  );
  try {
    const { id, token } = await hold();
    const redirect = await approve(id, token);
    assert.match(
      redirect.setCookie[0],
      new RegExp(
        `^gori_verify_${id}=${redirect.state}; Path=/v1/oauth/callback; Max-Age=\\d+; HttpOnly; SameSite=Lax; Secure$`,
      ),
    );
    const res = await callback(redirect, { cookie: false });
    assert.match(
      res.headers.getSetCookie()[0],
      new RegExp(`^gori_verify_${id}=; Path=/v1/oauth/callback; Max-Age=0;`),
    );
    assert.equal(await stateOf(res), 'pending');
    assert.equal((await store.getApproval(ws.id, id)).status, 'pending');
    const event = (await store.listAuditEvents({ workspaceId: ws.id })).find(
      (e) => e.action === 'approval.verify_failed',
    );
    assert.equal(event.details.reason, 'browser_mismatch');
    assert.equal(kakao.writes, 0);
  } finally {
    await store.close();
  }
});

test('a run that throws after approval stays approved with internal_error, never success', async () => {
  const { store, ws, hold, approve, callback, kakao } =
    await world('throws.sqlite');
  try {
    const { id, token } = await hold();
    const redirect = await approve(id, token);
    store.listConnections = async () => {
      throw new Error('database down');
    };
    store.getConnection = store.listConnections;
    assert.equal(await stateOf(await callback(redirect)), 'approved_failed');
    const row = await store.getApproval(ws.id, id);
    assert.deepEqual(
      [row.status, row.errorCode, row.httpStatus],
      ['approved', 'internal_error', 500],
    );
    assert.equal(kakao.writes, 0);
  } finally {
    await store.close();
  }
});

test('a store failure after approval but before the run fails it with internal_error and sends nothing', async () => {
  const { store, hold, approve, callback, poll, kakao } =
    await world('prerun.sqlite');
  try {
    const { id, token } = await hold();
    const redirect = await approve(id, token);
    const keyOf = store.getActiveApiKey;
    store.getActiveApiKey = async () => {
      throw new Error('database down');
    };
    store.recordAuditEvent = async () => {
      throw new Error('audit down');
    };
    assert.equal(await stateOf(await callback(redirect)), 'approved_failed');
    store.getActiveApiKey = keyOf;
    const polled = await poll(id);
    assert.deepEqual(
      [polled.status, polled.error],
      ['failed', 'internal_error'],
    );
    assert.equal(kakao.writes, 0);
  } finally {
    await store.close();
  }
});

test("approving two in one browser keeps both bindings, and a dead approval's callback audits nothing", async () => {
  const { store, ws, env, hold, approve, callback, kakao } =
    await world('two.sqlite');
  try {
    const a = await hold('k-a');
    const b = await hold('k-b');
    const first = await approve(a.id, a.token);
    const second = await approve(b.id, b.token);
    // One browser holds both cookies.
    const both = { ...first, verify: `${first.verify}; ${second.verify}` };
    assert.equal(await stateOf(await callback(both)), 'approved_ok');
    assert.equal(
      await stateOf(await callback({ ...second, verify: both.verify })),
      'approved_ok',
    );
    assert.equal(kakao.writes, 2);

    // An expired approval's callback from another browser: expired, and no browser_mismatch audit.
    const c = await hold('k-c');
    const third = await approve(c.id, c.token);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(env.GORI_SQLITE_PATH);
    db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(
      new Date(Date.now() - 1000).toISOString(),
      c.id,
    );
    db.close();
    assert.equal(
      await stateOf(await callback(third, { cookie: false })),
      'expired',
    );
    const events = await store.listAuditEvents({ workspaceId: ws.id });
    assert.ok(!events.some((e) => e.action === 'approval.verify_failed'));
  } finally {
    await store.close();
  }
});

test('a sealed input that cannot be decrypted shows the invalid page on review and on the sign-in callback, and runs nothing', async () => {
  const { store, hold, review, session, approve, callback, poll, kakao } =
    await world('unreadable.sqlite');
  try {
    const { id, token } = await hold();
    const browser = await session(id, token);
    store.getApprovalInput = async () => {
      throw new Error('key removed');
    };
    assert.equal(await stateOf(await review(id, token)), 'invalid');
    assert.equal(
      await stateOf(await callback(await approve(id, token, browser))),
      'invalid',
    );
    assert.equal(kakao.writes, 0);
    assert.equal((await poll(id)).status, 'pending');
  } finally {
    await store.close();
  }
});
