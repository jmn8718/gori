// Small JSON Schema builders the built-in integrations share. A tool's output lists the main top-level fields only: providers add
// fields over time, so extra ones are allowed and nothing is required (MCP clients check structuredContent against it).
export const output = (properties) => ({ type: 'object', properties });
export const str = { type: 'string' };
export const int = { type: 'integer' };
export const list = { type: 'array', items: { type: 'object' } };
export const nullable = { type: ['string', 'null'] };
export const count = { type: ['integer', 'null'] }; // null when the owner hides it
// The object schema of a tool's input. Core adds the optional `connection` property itself.
export const object = (properties, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});
// A tool builder's `write` argument: true is a destructive write, 'soft' a non-destructive one, false a read. Writes default to approval 'none'.
export const accessOf = (write) =>
  write
    ? {
        access: 'write',
        approval: 'none',
        ...(write === 'soft' ? { destructive: false } : {}),
      }
    : { access: 'read' };
// Wraps a provider module's (toolId, input) parser and (toolId, input, token, fetch) runner as one tool's contract functions.
export const connected = (id, parse, run) => ({
  parse: (input) => parse(id, input)?.input ?? null,
  run: ({ input, token, fetch }) => run(id, input, token, fetch),
});
