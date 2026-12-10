import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT as coreContract } from '@gorihq/core/catalog';
import { CONTRACT, checkIntegration, defineIntegration } from '../src/index.js';
import { checkWebOnly, fakeFetch } from '../src/test.js';
import acme from './fixtures/acme.js';

const run = (input, fetch) =>
  acme.tools[0].run({ input, secrets: { apiKey: 'k-1' }, fetch });

test("CONTRACT is core's, and a valid integration passes and is returned unchanged", () => {
  assert.equal(CONTRACT, coreContract);
  checkIntegration(acme);
  assert.equal(defineIntegration(acme), acme);
});

test("core's own startup errors reach the author: a bad tool id, another contract major", () => {
  assert.throws(
    () =>
      checkIntegration({
        ...acme,
        tools: [{ ...acme.tools[0], id: 'other.get_thing' }],
      }),
    /Tool other\.get_thing: id must be acme\.<action>/,
  );
  assert.throws(
    () => defineIntegration({ ...acme, contract: CONTRACT + 1 }),
    /Integration acme: written for integration contract 2; this core supports contract 1/,
  );
  assert.throws(() => checkIntegration(null), /each must be an object/);
});

test('fakeFetch records requests and answers with JSON, a Response, or a thrown Error', async () => {
  const fetch = fakeFetch(() => ({
    id: 't1',
    name: 'Thing',
    secret: 'dropped',
  }));
  assert.deepEqual(await run({ id: 't 1' }, fetch), {
    status: 200,
    data: { id: 't1', name: 'Thing' },
    providerAttempts: 1,
  });
  assert.deepEqual(fetch.calls, [
    {
      url: 'https://api.acme.test/things/t%201',
      method: 'GET',
      headers: { authorization: 'Bearer k-1' },
      body: undefined,
    },
  ]);
  assert.deepEqual(
    await run(
      { id: 'x' },
      fakeFetch(() => new Response('SECRET-BODY', { status: 404 })),
    ),
    { status: 404, error: 'not_found', providerAttempts: 1 },
  );
  assert.deepEqual(
    await run(
      { id: 'x' },
      fakeFetch(() => new Response('SECRET-BODY', { status: 500 })),
    ),
    { status: 502, error: 'provider_error', providerAttempts: 1 },
  );
  assert.deepEqual(
    await run(
      { id: 'x' },
      fakeFetch(() => new Error('network')),
    ),
    { status: 502, error: 'provider_unavailable', providerAttempts: 1 },
  );
  const posted = fakeFetch();
  await posted('https://a.test/', { method: 'POST', body: '{}' });
  assert.deepEqual(posted.calls[0], {
    url: 'https://a.test/',
    method: 'POST',
    headers: {},
    body: '{}',
  });
});

test('checkWebOnly passes Web-API modules and names a Node import anywhere in the relative graph', () => {
  checkWebOnly(import.meta.resolve('./fixtures/acme.js'));
  assert.throws(
    () => checkWebOnly(import.meta.resolve('./fixtures/node-only.js')),
    /node-only-helper\.js imports fs, a Node-only module/,
  );
});
