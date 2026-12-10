// Test helpers for integration authors (Node only: run them in your tests, never import them from the integration).
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';

export { checkIntegration } from './index.js';

// A fetch that records every request and answers from `handler(url, init)`: a Response, a plain value (sent as JSON with
// status 200), or an Error (thrown, as a network failure). `fetch.calls` holds { url, method, headers, body } for each request.
export function fakeFetch(handler = () => ({})) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body,
    });
    const result = await handler(url, init);
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json(result);
  };
  fetch.calls = calls;
  return fetch;
}

const NODE_ONLY = new Set(builtinModules);
// Throws when the module at `url` (a file URL, such as import.meta.resolve('../src/index.js')), or any module it imports by a
// relative path, imports a Node built-in: an integration runs on Cloudflare Workers too, so it uses Web APIs only.
// shortcut: follows relative imports only, not packages the integration depends on; check those packages the same way when needed.
export function checkWebOnly(url) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(new URL(file), 'utf8');
    // Not preceded by a quote or word character, so data such as `['from', 'to']` is not read as an import.
    for (const [, specifier] of source.matchAll(
      /(?<!['"\w])(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g,
    )) {
      if (
        specifier.startsWith('node:') ||
        NODE_ONLY.has(specifier.split('/')[0])
      )
        throw new Error(
          `${file} imports ${specifier}, a Node-only module; integrations use Web APIs only`,
        );
      if (specifier.startsWith('.')) visit(new URL(specifier, file).href);
    }
  };
  visit(String(url));
}
