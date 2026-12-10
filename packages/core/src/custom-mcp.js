import { SERVER_VERSION, SUPPORTED_VERSIONS } from './mcp.js';
import { isLocalName } from './webhooks.js';

// A workspace's own remote MCP servers (issue #51): input rules, a minimal Streamable HTTP client, and the catalog entries
// their tools become. Remote replies are data: error bodies are never forwarded, only fixed reasons.
//   tool ID   mcp.<slug>.<remote name>     MCP name  mcp_<slug>_<remote name with "." as "_">
// Slugs hold only [a-z0-9], so the first "_" after "mcp_" always ends the slug and two servers' names cannot collide.

export const MCP_AUTH = Object.freeze(['none', 'api_key', 'dcr_oauth']);
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TOOLS = 200;
const MAX_PAGES = 10;
const TIMEOUT_MS = 30000;
const CONTROL = /[\u0000-\u001f\u007f]/;
// RFC 9110 token characters; headers the client sets itself cannot be overridden.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
const RESERVED_HEADERS = [
  'host',
  'content-type',
  'content-length',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'transfer-encoding',
  'connection',
];
const REMOTE_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

export class McpServerError extends Error {
  // reason: unreachable | unauthorized | rejected | invalid_response
  constructor(reason) {
    super(`MCP server ${reason}`);
    this.name = 'McpServerError';
    this.reason = reason;
  }
}

// The length limits here (url 1000, api_key 2000) keep a valid body under the 4096-byte cap on admin and dashboard requests, so a
// field that is too long is refused by name and not as payload_too_large.
// Returns the URL as a string, or throws a RangeError whose message never repeats the value.
// shortcut: blocks IP literals and local names but not public hostnames that resolve to private addresses (DNS rebinding);
// upgrade with a resolving check or an egress proxy if self-hosted Node deployments sit on a sensitive network.
export function parseMcpUrl(value) {
  let url;
  try {
    url = new URL(
      typeof value === 'string' && value.length <= 1000 ? value.trim() : '',
    );
  } catch {
    throw new RangeError('url must be an https URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new RangeError('url must be an https URL without credentials');
  // A trailing dot names the same host (db.internal. is db.internal).
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  // URL normalizes every IPv4 spelling (decimal, hex, short forms) to dotted form, and IPv6 to brackets.
  const literal = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[');
  if (literal || isLocalName(host)) {
    throw new RangeError(
      'url must name a public host, not an IP address or a local name',
    );
  }
  url.hash = '';
  return url.toString();
}

export function parseHeaderName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!HEADER_NAME.test(name) || RESERVED_HEADERS.includes(name.toLowerCase()))
    throw new RangeError(
      'header_name must be an HTTP header name Gori does not set itself',
    );
  return name;
}
// Empty is allowed: the key is then sent alone.
export function parseHeaderPrefix(value) {
  const prefix = typeof value === 'string' ? value.trim() : '';
  if (prefix.length > 50 || CONTROL.test(prefix))
    throw new RangeError(
      'header_prefix must be at most 50 characters without control characters',
    );
  return prefix;
}
export function parseApiKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key || key.length > 2000 || CONTROL.test(key))
    throw new RangeError(
      'api_key must be 1 to 2000 characters without control characters',
    );
  return key;
}

// The base a new server's slug is chosen from: its name's letters and digits, lowercased, at most 20.
export const slugBase = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 20) || 'server';

export const mcpNameOf = (toolId) => toolId.replaceAll('.', '_');

// The headers a server is called with: its API key, if any, under its header name and prefix.
const authHeaders = (server) =>
  server.auth === 'api_key' && server.apiKey
    ? {
        [server.headerName]: server.headerPrefix
          ? `${server.headerPrefix} ${server.apiKey}`
          : server.apiKey,
      }
    : {};

// Reads at most MAX_RESPONSE_BYTES of a response body as text. Every answer from a server a member chose is read through this,
// the OAuth ones included, so none of them can fill memory.
export async function readCapped(response, onChunk) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES)
        throw new McpServerError('invalid_response');
      text += decoder.decode(value, { stream: true });
      // An SSE stream may stay open after the answer: stop as soon as it has arrived.
      if (onChunk?.(text)) return text;
    }
    return text + decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// The JSON-RPC message answering `id` in an SSE body, or undefined while it has not arrived.
function answerIn(text, id) {
  for (const event of text
    .replaceAll('\r\n', '\n')
    .split('\n\n')
    .slice(0, -1)) {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      const message = JSON.parse(data);
      if (message?.id === id && ('result' in message || 'error' in message))
        return message;
    } catch {
      /* not JSON: skip the event */
    }
  }
  return undefined;
}

// One JSON-RPC exchange. A notification (no id) expects no answer. Returns { message, sessionId }.
async function exchange({ url, headers, session, body, fetcher, signal }) {
  let response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      body: JSON.stringify(body),
      headers: {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session?.id ? { 'mcp-session-id': session.id } : {}),
        ...(session?.version
          ? { 'mcp-protocol-version': session.version }
          : {}),
      },
    });
  } catch {
    throw new McpServerError('unreachable');
  }
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {});
    throw new McpServerError('unauthorized');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new McpServerError('rejected');
  }
  const sessionId = response.headers.get('mcp-session-id') ?? undefined;
  if (!('id' in body)) {
    void response.body?.cancel().catch(() => {});
    return { sessionId };
  }
  const type = (response.headers.get('content-type') ?? '').toLowerCase();
  let message;
  try {
    if (type.startsWith('text/event-stream')) {
      const text = await readCapped(
        response,
        (sofar) => answerIn(sofar, body.id) !== undefined,
      );
      message = answerIn(`${text}\n\n`, body.id);
    } else {
      message = JSON.parse(await readCapped(response));
    }
  } catch (error) {
    if (error instanceof McpServerError) throw error;
    throw new McpServerError(
      signal.aborted ? 'unreachable' : 'invalid_response',
    );
  }
  if (!message || message.jsonrpc !== '2.0' || message.id !== body.id)
    throw new McpServerError('invalid_response');
  return { message, sessionId };
}

// Opens a session, runs `work(send)` in it, and closes it. `send(method, params)` returns a request's result.
// Closing is best effort: a server without sessions, or one that refuses the DELETE, changes nothing.
async function inSession(server, fetcher, work) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const headers = authHeaders(server);
  let next = 1;
  const init = await exchange({
    url: server.url,
    headers,
    fetcher,
    signal,
    body: {
      jsonrpc: '2.0',
      id: next++,
      method: 'initialize',
      params: {
        protocolVersion: SUPPORTED_VERSIONS[0],
        capabilities: {},
        clientInfo: { name: 'gori', title: 'Gori', version: SERVER_VERSION },
      },
    },
  });
  if (!init.message.result || typeof init.message.result !== 'object')
    throw new McpServerError(
      init.message.error ? 'rejected' : 'invalid_response',
    );
  const version =
    typeof init.message.result.protocolVersion === 'string'
      ? init.message.result.protocolVersion
      : undefined;
  const session = { id: init.sessionId, version };
  try {
    await exchange({
      url: server.url,
      headers,
      session,
      fetcher,
      signal,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    return await work(async (method, params) => {
      const { message } = await exchange({
        url: server.url,
        headers,
        session,
        fetcher,
        signal,
        body: { jsonrpc: '2.0', id: next++, method, params },
      });
      if (
        message.error ||
        !message.result ||
        typeof message.result !== 'object' ||
        Array.isArray(message.result)
      )
        throw new McpServerError(
          message.error ? 'rejected' : 'invalid_response',
        );
      return message.result;
    });
  } finally {
    if (session.id) {
      try {
        const closed = await fetcher(server.url, {
          method: 'DELETE',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          headers: {
            ...headers,
            'mcp-session-id': session.id,
            ...(version ? { 'mcp-protocol-version': version } : {}),
          },
        });
        void closed.body?.cancel().catch(() => {});
      } catch {
        /* best effort */
      }
    }
  }
}

const HINTS = [
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
];

// The server's tools, as { tools, skipped }: each kept tool is { name, title, description, inputSchema, outputSchema? }.
// A tool is skipped when its name is not a valid MCP name, its Gori MCP name would pass 64 characters (what most agents accept),
// or it repeats another's MCP name.
export async function discoverTools(server, slug, fetcher = fetch) {
  const listed = await inSession(server, fetcher, async (send) => {
    const all = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await send(
        'tools/list',
        cursor === undefined ? {} : { cursor },
      );
      if (!Array.isArray(result.tools))
        throw new McpServerError('invalid_response');
      all.push(...result.tools);
      cursor =
        typeof result.nextCursor === 'string' && result.nextCursor
          ? result.nextCursor
          : undefined;
      if (!cursor || all.length >= MAX_TOOLS) break;
    }
    return all;
  });
  const seen = new Set();
  const tools = [];
  for (const tool of listed) {
    const name = typeof tool?.name === 'string' ? tool.name : '';
    const mcpName = mcpNameOf(`mcp.${slug}.${name}`);
    if (
      !REMOTE_NAME.test(name) ||
      mcpName.length > 64 ||
      seen.has(mcpName) ||
      tools.length >= MAX_TOOLS
    )
      continue;
    seen.add(mcpName);
    const textOf = (value, max) =>
      typeof value === 'string' ? value.slice(0, max) : '';
    const isObjectSchema = (value) =>
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.type === 'object';
    const schema = isObjectSchema(tool.inputSchema)
      ? tool.inputSchema
      : { type: 'object' };
    const hints = Object.fromEntries(
      HINTS.filter((hint) => typeof tool.annotations?.[hint] === 'boolean').map(
        (hint) => [hint, tool.annotations[hint]],
      ),
    );
    tools.push({
      name,
      title: textOf(tool.title, 200),
      description: textOf(tool.description, 2000),
      inputSchema: schema,
      ...(Object.keys(hints).length ? { annotations: hints } : {}),
      ...(isObjectSchema(tool.outputSchema)
        ? { outputSchema: tool.outputSchema }
        : {}),
    });
  }
  return { tools, skipped: listed.length - tools.length };
}

// Calls one tool. Returns the remote result's { content, structuredContent?, isError? }.
export async function callRemoteTool(server, name, args, fetcher = fetch) {
  const result = await inSession(server, fetcher, (send) =>
    send('tools/call', { name, arguments: args }),
  );
  if (!Array.isArray(result.content))
    throw new McpServerError('invalid_response');
  return {
    content: result.content,
    ...(result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
      ? { structuredContent: result.structuredContent }
      : {}),
    ...(result.isError === true ? { isError: true } : {}),
  };
}

// Which account a DCR OAuth server's tool acts as, like Gmail's input. Not added when the remote tool has its own `connection` argument:
// then the account is chosen implicitly and the argument goes to the server.
const CONNECTION_INPUT = {
  type: 'string',
  minLength: 1,
  maxLength: 100,
  description:
    'Label or id of the connected account to use; omit when there is one.',
};
function withConnection(schema) {
  if (schema.properties && Object.hasOwn(schema.properties, 'connection'))
    return { schema, connectionInput: false };
  return {
    schema: {
      ...schema,
      properties: { ...schema.properties, connection: CONNECTION_INPUT },
    },
    connectionInput: true,
  };
}

// Gori's own optional idempotency_key, unless the remote tool declares the field itself (then it goes to the server like any argument).
const IDEMPOTENCY_INPUT = {
  type: 'string',
  minLength: 1,
  maxLength: 255,
  description:
    'Unique string per intended action; a repeat with the same key does not run the call again.',
};
function withIdempotency(schema) {
  if (schema.properties && Object.hasOwn(schema.properties, 'idempotency_key'))
    return { schema, idempotencyInput: false };
  return {
    schema: {
      ...schema,
      properties: { ...schema.properties, idempotency_key: IDEMPOTENCY_INPUT },
    },
    idempotencyInput: true,
  };
}

// Catalog entries for a workspace's servers, in the shape of the built-in tools plus `server` and `remoteName`.
// A DCR OAuth server's tools carry `connection` ({ provider: 'mcp:<server id>' }, no scope) and run with a connected account's token.
export const catalogOf = (servers) =>
  servers.flatMap((server) =>
    server.tools.map((tool) => {
      const oauth = server.auth === 'dcr_oauth';
      const { schema: base, connectionInput } = oauth
        ? withConnection(tool.inputSchema)
        : { schema: tool.inputSchema, connectionInput: false };
      const { schema, idempotencyInput } = withIdempotency(base);
      return {
        id: `mcp.${server.slug}.${tool.name}`,
        provider: 'mcp',
        title: tool.title || tool.name,
        summary: tool.description || `${tool.name} on ${server.name}.`,
        description: server.name,
        inputSchema: schema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        server: { id: server.id, name: server.name },
        remoteName: tool.name,
        idempotencyInput,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        ...(oauth
          ? { connection: { provider: `mcp:${server.id}` }, connectionInput }
          : {}),
      };
    }),
  );

// Splits a DCR tool's input into the arguments for the server and the connection name. null for input that is not an object
// or a `connection` that is not a 1-100 character string.
export function parseCustomInput(tool, input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    return null;
  if (!tool.connectionInput || !Object.hasOwn(input, 'connection'))
    return { input, connection: undefined };
  const { connection, ...rest } = input;
  return typeof connection === 'string' &&
    connection.length >= 1 &&
    connection.length <= 100
    ? { input: rest, connection }
    : null;
}

// What a client is shown of a custom tool: the catalog shape, without the internal remote name.
// Over HTTP the key is the Idempotency-Key header, so the field Gori added to the schema is not shown (over MCP it is the argument).
export function publicTool({
  remoteName,
  connectionInput,
  idempotencyInput,
  ...tool
}) {
  if (!idempotencyInput) return tool;
  const { idempotency_key: added, ...properties } = tool.inputSchema.properties;
  const required = (tool.inputSchema.required ?? []).filter(
    (name) => name !== 'idempotency_key',
  );
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties,
      ...(required.length ? { required } : {}),
    },
  };
}

// The custom tools of one workspace, and how to call them. Loaded once per request.
//   tools          catalog entries (see catalogOf)
//   call(tool, x, accessToken?) -> { status, data?, error?, providerAttempts }; never throws for a remote failure.
//                  A DCR OAuth server's tool needs the connection's `accessToken`, sent as a bearer token.
export async function loadCustomMcp({
  store,
  workspaceId,
  fetcher = fetch,
  log = console.error,
}) {
  const tools = catalogOf(await store.listCustomMcpServers(workspaceId));
  return {
    tools,
    async call(tool, input, accessToken) {
      if (input === null || typeof input !== 'object' || Array.isArray(input))
        return { status: 400, error: 'invalid_input', providerAttempts: 0 };
      let server;
      try {
        server = await store.getCustomMcpServer(workspaceId, tool.server.id);
      } catch (error) {
        if (error?.name !== 'CredentialUnavailableError') throw error;
        log(
          `credential_unavailable workspace=${workspaceId} mcp_server=${tool.server.id} key=${error.keyId}`,
        );
        return {
          status: 500,
          error: 'credential_unavailable',
          providerAttempts: 0,
        };
      }
      if (!server)
        return { status: 404, error: 'unknown_tool', providerAttempts: 0 };
      if (server.auth === 'dcr_oauth' && !accessToken)
        return {
          status: 409,
          error: 'connection_required',
          providerAttempts: 0,
        };
      const target =
        server.auth === 'dcr_oauth'
          ? {
              url: server.url,
              auth: 'api_key',
              headerName: 'Authorization',
              headerPrefix: 'Bearer',
              apiKey: accessToken,
            }
          : server;
      try {
        return {
          status: 200,
          data: await callRemoteTool(target, tool.remoteName, input, fetcher),
          providerAttempts: 1,
        };
      } catch (error) {
        if (!(error instanceof McpServerError)) throw error;
        return {
          status: 502,
          error:
            error.reason === 'unreachable'
              ? 'provider_unavailable'
              : 'provider_error',
          providerAttempts: 1,
        };
      }
    },
  };
}
