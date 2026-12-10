import { tools, providers, runnerOf } from './catalog.js';

// The built catalog (catalog.js): the installed integrations' tools, and the secret fields of each key integration.
// Keys are entered in the admin dashboard, never read from the environment.
export { tools, providers };

// Returns only the known fields, trimmed. Errors name the provider or field, never a value.
export function validateProviderSecrets(provider, secrets) {
  const definition = Object.hasOwn(providers, provider)
    ? providers[provider]
    : null;
  if (!definition)
    throw new TypeError(
      `Unknown provider; expected one of: ${Object.keys(providers).join(', ')}`,
    );
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets))
    throw new TypeError(`Credentials for ${provider} must be a JSON object`);
  const extra = Object.keys(secrets).find(
    (key) => !definition.fields.includes(key),
  );
  if (extra)
    throw new TypeError(
      `Unknown field "${extra}" for ${provider}; expected: ${definition.fields.join(', ')}`,
    );
  const result = {};
  for (const field of definition.fields) {
    const value = secrets[field];
    if (typeof value !== 'string' || !value.trim())
      throw new TypeError(
        `${provider} requires a non-empty string for "${field}"`,
      );
    result[field] = value.trim();
  }
  return result;
}

// A provider's secrets as { value }, or { failure } when they are missing, ambiguous or cannot be decrypted.
async function secretsFor(credentials, provider, name) {
  let found;
  try {
    found = await credentials.get(provider, name);
  } catch (error) {
    if (error?.name === 'CredentialUnavailableError')
      return {
        failure: {
          status: 500,
          error: 'credential_unavailable',
          providerAttempts: 0,
        },
      };
    throw error;
  }
  if (found?.error === 'connection_not_found')
    return {
      failure: {
        status: 404,
        error: 'connection_not_found',
        providerAttempts: 0,
      },
    };
  if (found?.error)
    return {
      failure: {
        status: 409,
        error: found.error,
        connections: found.connections,
        providerAttempts: 0,
      },
    };
  return found?.secrets
    ? { value: found.secrets }
    : { failure: { ...credentials.missing, providerAttempts: 0 } };
}

// `credentials` is { get(provider, name) -> { secrets } | { error, connections? } | null, missing: { status, error } } (see principal.js).
// `input.connection`, when given, names which of the workspace's key connections to use; it is not sent to the provider.
// The result carries `providerAttempts` (0 or 1) for usage recording; callers must not return it to clients.
export async function executeTool(id, input, credentials, fetcher = fetch) {
  const tool = tools.find((entry) => entry.id === id);
  if (!tool) return { status: 404, error: 'unknown_tool', providerAttempts: 0 };
  // Connection-backed tools run through runTool, which resolves the connection; this path has none.
  if (tool.connection)
    return { status: 409, error: 'connection_required', providerAttempts: 0 };
  let name;
  if (
    input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Object.hasOwn(input, 'connection')
  ) {
    const { connection, ...rest } = input;
    if (
      typeof connection !== 'string' ||
      !connection.trim() ||
      connection.length > 100
    )
      return { status: 400, error: 'invalid_input', providerAttempts: 0 };
    name = connection.trim();
    input = rest;
  }
  const { parse, run } = runnerOf(id);
  const params = parse(input);
  if (!params)
    return { status: 400, error: 'invalid_input', providerAttempts: 0 };
  const found = await secretsFor(credentials, tool.provider, name);
  return (
    found.failure ??
    run({ input: params, secrets: found.value, fetch: fetcher })
  );
}
