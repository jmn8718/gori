# @gorihq/integration-kit

The kit for writing a [Gori](https://github.com/NYT87/gori) integration outside Gori's repository: core's own contract checks,
a fake `fetch` that records requests, and a check that the integration uses Web APIs only. No runtime dependencies besides its
peer, `@gorihq/core` (`^1.0.0`).

```sh
npm install --save-dev @gorihq/integration-kit @gorihq/core
```

| Import | Export | What it does |
| --- | --- | --- |
| `@gorihq/integration-kit` | `CONTRACT` | The integration contract major the installed core supports (`1`). |
| | `defineIntegration(integration)` | Runs core's startup checks and returns the integration unchanged; throws core's error. |
| | `checkIntegration(integration)` | The same checks, returning nothing. |
| `@gorihq/integration-kit/test` | `fakeFetch(handler)` | A `fetch` answering from `handler(url, init)`: a `Response`, a plain value (JSON, 200) or an `Error` (thrown). `fetch.calls` lists `{ url, method, headers, body }`. |
| | `checkWebOnly(url)` | Throws if the module at `url`, or any module it imports by a relative path, imports a Node built-in. |
| | `checkIntegration` | As above, for tests. |

## A minimal integration

```js
// src/index.js
import { defineIntegration } from '@gorihq/integration-kit';

export default defineIntegration({
  id: 'acme',
  contract: 1,                                   // the contract major it was written for
  kind: 'platform_key',                          // the operator enters one key for every workspace
  name: { en: 'Acme', ko: '애크미' },
  credentials: ['apiKey'],
  tools: [{
    id: 'acme.get_thing',
    access: 'read',
    title: 'Acme thing',
    summary: 'Read one thing.',
    description: '물건 하나를 조회합니다.',
    input: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false },
    output: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
    parse: input => (typeof input.id === 'string' && input.id ? { id: input.id } : null),
    async run({ input, secrets, fetch }) {
      let response;
      try {
        response = await fetch(`https://api.acme.test/things/${encodeURIComponent(input.id)}`, { headers: { Authorization: `Bearer ${secrets.apiKey}` } });
      } catch {
        return { status: 502, error: 'provider_unavailable', providerAttempts: 1 };
      }
      if (response.status === 404) return { status: 404, error: 'not_found', providerAttempts: 1 };
      if (!response.ok) return { status: 502, error: 'provider_error', providerAttempts: 1 };   // never forward the body
      const { id, name } = await response.json();
      return { status: 200, data: { id, name }, providerAttempts: 1 };
    },
  }],
});
```

Its `package.json` lists `"peerDependencies": { "@gorihq/core": "^1.0.0" }` and the keyword `gori-integration`.

## Its test

```js
// test/acme.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIntegration, checkWebOnly, fakeFetch } from '@gorihq/integration-kit/test';
import acme from '../src/index.js';

const run = (input, fetch) => acme.tools[0].run({ input, secrets: { apiKey: 'k-1' }, fetch });

test('passes core\'s startup checks and uses Web APIs only', () => {
  checkIntegration(acme);
  checkWebOnly(import.meta.resolve('../src/index.js'));
});

test('reads a thing', async () => {
  const fetch = fakeFetch(() => ({ id: 't1', name: 'Thing' }));
  assert.deepEqual(await run({ id: 't1' }, fetch), { status: 200, data: { id: 't1', name: 'Thing' }, providerAttempts: 1 });
  assert.equal(fetch.calls[0].headers.authorization, 'Bearer k-1');
});

test('invalid input, provider failure and network failure', async () => {
  assert.equal(acme.tools[0].parse({}), null);
  assert.deepEqual(await run({ id: 'x' }, fakeFetch(() => new Response('secret', { status: 500 }))), { status: 502, error: 'provider_error', providerAttempts: 1 });
  assert.deepEqual(await run({ id: 'x' }, fakeFetch(() => new Error('down'))), { status: 502, error: 'provider_unavailable', providerAttempts: 1 });
});
```

## Listing it in a deployment

```js
// gori.config.js
import builtIn from '@gorihq/integrations';
import acme from 'gori-integration-acme';

export default {
  integrations: [...builtIn, { integration: acme, access: 'private' }],   // private until you have read it
};
```

Node reads the file at startup; the Worker bundles it, so redeploy after a change. Core checks every integration again at
startup and refuses to start on the first problem, including an integration written for a contract major it does not support.

Installing an integration means trusting its author: its code runs inside Gori and sees the tokens, inputs and results of the
calls it handles. Read [writing an integration](https://github.com/NYT87/gori/blob/main/docs/integrations.md) for the rules and
the trust model. To start a new integration, use the [starter template repository](https://github.com/NYT87/gori-integration-template): one read tool, its tests and CI.
