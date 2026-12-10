import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_KEY, boot, spyConsole, tick } from './helpers.js';

const type = (document, key) => {
  const input = document.querySelector('input[type=password]');
  input.value = key;
  document.querySelector('form').dispatchEvent(
    new document.defaultView.Event('submit', {
      cancelable: true,
      bubbles: true,
    }),
  );
};
// Lets pending promises and zero-delay timers finish (the fake API answers in microtasks).
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
};

test('without a key the sign-in form is shown', async () => {
  const { app, document } = boot();
  await app.start();
  assert.ok(document.querySelector('form input[type=password]'));
  assert.equal(
    document.querySelector('input[type=password]').getAttribute('autocomplete'),
    'off',
  );
  assert.match(document.querySelector('h1').textContent, /Sign in/);
  assert.equal(document.querySelector('.ds-app__sidebar'), null);
});

test('a wrong key shows the invalid message, clears the field and stores nothing', async () => {
  const { app, document, window } = boot();
  await app.start();
  type(document, 'wrong-key');
  await settle();
  assert.match(
    document.querySelector('[role=alert]').textContent,
    /not accepted/,
  );
  assert.equal(document.querySelector('input[type=password]').value, '');
  assert.equal(window.sessionStorage.length, 0);
});

test('the right key is kept in sessionStorage only and never leaks elsewhere (Review Focus 1)', async () => {
  const spy = spyConsole();
  try {
    const { app, document, window, text } = boot({
      routes: {
        'GET usage': () => [],
        'GET executions': () => ({ items: [], next_cursor: null }),
        'GET workspaces': () => ({ items: [], next_cursor: null }),
      },
    });
    await app.start();
    type(document, ADMIN_KEY);
    await settle();
    assert.equal(window.sessionStorage.getItem('gori-admin-key'), ADMIN_KEY);
    assert.equal(window.sessionStorage.length, 1);
    assert.equal(window.localStorage.length, 0);
    assert.ok(
      !window.location.href.includes(ADMIN_KEY),
      'not in the URL or hash',
    );
    assert.ok(!text().includes(ADMIN_KEY), 'not rendered');
    assert.ok(
      !document.documentElement.outerHTML.includes(ADMIN_KEY),
      'not in any attribute or value',
    );
    assert.ok(
      document.querySelector('.ds-app__sidebar'),
      'the shell is shown after signing in',
    );
    assert.ok(!spy.lines.join('\n').includes(ADMIN_KEY), 'not logged');
  } finally {
    spy.restore();
  }
});

test('a network failure at sign-in shows the message, not the error code', async () => {
  const { app, document } = boot({
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await app.start();
  type(document, ADMIN_KEY);
  await settle();
  const alert = document.querySelector('[role=alert]').textContent;
  assert.equal(alert, 'Could not reach the server.');
  assert.doesNotMatch(alert, /network_error/);
  assert.equal(document.querySelector('input[type=password]').value, '');
});

test('the typed key is sent to /me as a bearer token', async () => {
  const { app, document, calls } = boot();
  await app.start();
  type(document, ADMIN_KEY);
  await settle();
  const me = calls.find((call) => call.url === '/v1/admin/me');
  assert.equal(me.options.headers.Authorization, `Bearer ${ADMIN_KEY}`);
});
