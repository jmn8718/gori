// API key scopes: which catalog tools a workspace key may call. A scope is null (every tool) or a list of entries,
// each a tool ID or a `<prefix>.*` wildcard matching every tool whose ID starts with that prefix and a dot.
import { tools } from './tools.js';

const WILDCARD = /^[a-z][a-z0-9_]*\.\*$/;
const matches = (entry, toolId) =>
  entry === toolId ||
  (entry.endsWith('.*') && toolId.startsWith(entry.slice(0, -1)));

// Returns the entries sorted, or null for "all tools". Errors describe the problem, never the entry itself.
export function parseScope(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0)
    throw new RangeError(
      'scope must be a non-empty list of tool IDs or <prefix>.* entries',
    );
  if (value.some((entry) => typeof entry !== 'string'))
    throw new RangeError('scope entries must be strings');
  if (new Set(value).size !== value.length)
    throw new RangeError('scope must not repeat an entry');
  for (const entry of value) {
    const known = WILDCARD.test(entry)
      ? tools.some((tool) => matches(entry, tool.id))
      : tools.some((tool) => tool.id === entry);
    if (!known)
      throw new RangeError(
        'scope entries must be catalog tool IDs or <prefix>.* matching at least one tool',
      );
  }
  return [...value].sort();
}

export const allowsTool = (scope, toolId) =>
  scope == null || scope.some((entry) => matches(entry, toolId));

// Connection routes serve connection-backed tools, so only a scope reaching one of them may use them.
// With `integrations` (the set the caller may use), only connection tools on an allowed integration count.
export const allowsConnections = (scope, integrations) =>
  tools.some(
    (tool) =>
      tool.connection &&
      allowsTool(scope, tool.id) &&
      (!integrations || integrations.has(tool.provider)),
  );

// The tools a caller sees: its key scope and the integrations it may use.
export const visibleTools = (scope, integrations) =>
  tools.filter(
    (tool) => allowsTool(scope, tool.id) && integrations.has(tool.provider),
  );
