// Test helpers copied from packages/core/test/oauth-helpers.js (a package's tests do not reach into another's).
// handlers: [(url, init) => Response | Error]. Each call consumes the next handler (the last one repeats). `calls` records every request.
export function scriptedFetcher(...handlers) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const handler = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    const result = await handler(String(url), init);
    if (result instanceof Error) throw result;
    return result;
  };
  fetcher.calls = calls;
  return fetcher;
}
export const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

// Checks a tool result against its declared outputSchema the way a validating MCP client would: types of the declared properties only.
const typeOk = (schema, value) =>
  [schema.type]
    .flat()
    .some((type) =>
      type === 'null'
        ? value === null
        : type === 'integer'
          ? Number.isInteger(value)
          : type === 'array'
            ? Array.isArray(value)
            : type === 'object'
              ? value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value)
              : typeof value === type,
    );
export function assertMatchesSchema(schema, value, path = 'result') {
  if (!typeOk(schema, value))
    throw new Error(
      `${path} is ${JSON.stringify(value)}, schema says ${JSON.stringify(schema.type)}`,
    );
  for (const [key, property] of Object.entries(schema.properties ?? {}))
    if (value?.[key] !== undefined)
      assertMatchesSchema(property, value[key], `${path}.${key}`);
  if (schema.items && Array.isArray(value))
    value.forEach((item, index) =>
      assertMatchesSchema(schema.items, item, `${path}[${index}]`),
    );
}
