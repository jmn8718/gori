import { tools } from './tools.js';
import { integrations } from './integrations.js';
import { readJsonBody } from './body.js';
import { allowsConnections, allowsTool, visibleTools } from './scope.js';
import { accessOf, annotationsOf, requiresKey } from './idempotency.js';
import { approvalBody } from './approvals.js';

// MCP over stateless Streamable HTTP: one JSON-RPC message per POST, always answered with application/json.
// No sessions, no SSE. Authentication happens before this module runs (see app.js); it holds no auth or storage code.
export const SERVER_VERSION = '1.1.0'; // x-release-please-version: release-please bumps it with package.json; a test keeps them equal
export const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_BODY_BYTES = 262144;
const METHODS = ['initialize', 'ping', 'tools/list', 'tools/call'];

// Read per call: the catalog is installed at startup (catalog.js), after this module loads.
export const toMcpName = (id) =>
  tools.some((tool) => tool.id === id) ? id.replaceAll('.', '_') : undefined;
export const fromMcpName = (name) =>
  tools.find((tool) => tool.id.replaceAll('.', '_') === name)?.id;

// Lets an agent discover which accounts it can name in a tool's `connection` input.
const LIST_CONNECTIONS = {
  name: 'list_connections',
  title: 'List connections',
  description:
    'List the accounts connected to this workspace (label, provider, status) that a tool\'s "connection" input can name.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
// Lets an agent check a write that is waiting for approval (the account owner's, or a workspace member's on the dashboard).
const GET_APPROVAL = {
  name: 'get_approval',
  title: 'Get approval',
  description:
    'Check a write that is waiting for approval (by the account owner, or by a workspace member on the Gori dashboard): pending, approved, denied, expired or failed.',
  inputSchema: {
    type: 'object',
    properties: {
      approval_id: { type: 'string', minLength: 1, maxLength: 100 },
    },
    required: ['approval_id'],
    additionalProperties: false,
  },
};
// A built-in write tool's schema lists the key as required.
export const keyedSchema = (tool) =>
  requiresKey(tool)
    ? {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          idempotency_key: { type: 'string', minLength: 1, maxLength: 255 },
        },
        required: [...(tool.inputSchema.required ?? []), 'idempotency_key'],
      }
    : tool.inputSchema;
const reply = (body, status = 200, headers) =>
  Response.json(body, { status, headers });
const failure = (id, code, message, data) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// `runTool({ toolId, input })` is bound to the authenticated principal by the caller.
// `customTools` are the workspace's own MCP server tools (custom-mcp.js catalog entries); their results pass through unchanged.
export async function handleMcp(
  request,
  {
    principal,
    env = {},
    runTool,
    getApproval,
    listConnections = async () => [],
    customTools = [],
  },
) {
  if (request.method !== 'POST')
    return reply({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  const origin = request.headers.get('origin');
  const normalize = (value) => value.trim().replace(/\/+$/, '').toLowerCase();
  if (
    origin !== null &&
    !(env.GORI_MCP_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map(normalize)
      .filter(Boolean)
      .includes(normalize(origin))
  ) {
    return reply({ error: 'origin_not_allowed' }, 403);
  }
  const version = request.headers.get('mcp-protocol-version');
  if (version !== null && !SUPPORTED_VERSIONS.includes(version))
    return reply(
      failure(null, -32600, 'Unsupported MCP-Protocol-Version'),
      400,
    );
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (body.error === 'payload_too_large')
    return reply(failure(null, -32600, 'Request body too large'), 413);
  if (body.error) return reply(failure(null, -32700, 'Parse error'), 400);
  const message = body.input;
  if (
    !isObject(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string'
  ) {
    return reply(failure(null, -32600, 'Invalid Request'), 400);
  }
  // A message without an id is a notification: acknowledged, never answered.
  if (!('id' in message)) return new Response(null, { status: 202 });
  const { id, method, params } = message;
  if (typeof id !== 'string' && !Number.isInteger(id))
    return reply(failure(null, -32600, 'Invalid Request'), 400);
  if (!METHODS.includes(method))
    return reply(failure(id, -32601, 'Method not found'));
  if (
    method === 'initialize'
      ? !isObject(params)
      : params !== undefined && !isObject(params)
  )
    return reply(failure(id, -32602, 'Invalid params'));
  switch (method) {
    case 'initialize':
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(params.protocolVersion)
            ? params.protocolVersion
            : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'gori', title: 'Gori', version: SERVER_VERSION },
          instructions: instructionsFor(
            principal,
            customOf(principal, customTools),
          ),
        },
      });
    case 'ping':
      return reply({ jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return reply({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            ...visibleTools(principal?.scope, integrationsOf(principal)).map(
              (tool) => ({
                name: toMcpName(tool.id),
                title: tool.title,
                description: `${tool.summary} (${tool.description}) Gori tool ID: ${tool.id}`,
                inputSchema: keyedSchema(tool),
                outputSchema: tool.outputSchema,
                annotations: annotationsOf(tool),
              }),
            ),
            ...customOf(principal, customTools).map((tool) => ({
              name: tool.id.replaceAll('.', '_'),
              title: tool.title,
              description: `${tool.summary} (from ${tool.server.name}) Gori tool ID: ${tool.id}`,
              inputSchema: tool.inputSchema,
              annotations: annotationsOf(tool),
              ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            })),
            ...(connectable(principal, customOf(principal, customTools))
              ? [LIST_CONNECTIONS, GET_APPROVAL]
              : []),
          ],
        },
      });
    case 'tools/call':
      return reply(
        await callTool(
          id,
          params,
          runTool,
          listConnections,
          getApproval,
          principal?.scope,
          integrationsOf(principal),
          customOf(principal, customTools),
        ),
      );
    default:
      return reply(failure(id, -32601, 'Method not found'));
  }
}

const integrationsOf = (principal) => principal?.integrations ?? new Set();
// The custom tools this caller's key scope allows.
const customOf = (principal, customTools) =>
  customTools.filter((tool) => allowsTool(principal?.scope, tool.id));
// Whether the caller can use any tool that acts on a connected account: Gmail, or a custom DCR OAuth server's.
const connectable = (principal, custom) =>
  allowsConnections(principal?.scope, integrationsOf(principal)) ||
  custom.some((tool) => tool.connection);
// Names only the services the caller can reach, so an agent is never pointed at a tool it cannot call, in catalog order.
function instructionsFor(principal, custom) {
  const providers = new Set(
    visibleTools(principal?.scope, integrationsOf(principal)).map(
      (tool) => tool.provider,
    ),
  );
  const reachable = Object.entries(integrations).filter(
    ([id, { kind }]) => kind !== 'custom_mcp' && providers.has(id),
  );
  // Key services, and the services whose tools act on a connected account.
  const korean = reachable
    .filter(([, { kind }]) => kind !== 'oauth')
    .map(([, { name }]) => name.en);
  const gmail = allowsConnections(principal?.scope, integrationsOf(principal));
  const names = reachable
    .filter(([, { kind }]) => kind === 'oauth')
    .map(([, { name }]) => name.en);
  const accounts =
    names.length > 1
      ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
      : (names[0] ?? '');
  const own = custom.length
    ? ` Tools named mcp_* come from this workspace's own MCP servers and return their results unchanged.${custom.some((tool) => tool.connection) ? ` Those that act on a connected account take "connection" like ${accounts ? `${accounts} tools` : 'other account tools'}.` : ''}`
    : '';
  if (!korean.length && !gmail)
    return custom.length
      ? own.trim()
      : 'No tools are enabled for this workspace yet. Ask the Gori operator to enable an integration.';
  const reach = [
    korean.length ? `Korean services (${korean.join(', ')})` : null,
    gmail ? accounts : null,
  ]
    .filter(Boolean)
    .join(' and ');
  const keys = korean.length
    ? ' When the workspace saved several keys for a Korean service, its tools take "connection" with the key\'s label; a connection_required error lists them.'
    : '';
  return `These tools reach ${reach}, and return the provider JSON response.${keys}${gmail ? ` ${accounts} tools act on accounts connected to the workspace: pass "connection" to choose one, and call list_connections to see them.` : ''}${own}`;
}

// The text of a tool error: always `<code>: <fixed sentence>`. Provider bodies, inputs and secrets never appear.
export function toolErrorText(
  { error, quota, connections, retryAfter },
  found,
) {
  // A custom tool's errors name its server, as the operator named it in the dashboard.
  const tool = found?.server
    ? { ...found, provider: found.server.name }
    : found;
  const writes = tool && accessOf(tool) === 'write';
  switch (error) {
    case 'idempotency_key_required':
      return `idempotency_key_required: this tool changes data at ${tool.provider}; send an idempotency_key (a unique string per intended action).`;
    case 'idempotency_key_reused':
      return 'idempotency_key_reused: this idempotency_key was already used for a different call; use a new key for a new action.';
    case 'idempotency_in_progress':
      return `idempotency_in_progress: a call with this idempotency_key has not finished, or broke off; check at ${tool.provider} whether it took effect before using a new key.`;
    case 'rate_limited':
      return `rate_limited: too many calls to ${tool.provider} this minute; retry after ${retryAfter} seconds.`;
    case 'approval_not_found':
      return 'approval_not_found: no approval with that id for this workspace and user (the Gori-User-Id header).';
    case 'connection_not_approvable':
      return 'connection_not_approvable: this write cannot be held for approval on this connection; it was not run.';
    case 'tool_not_allowed':
      return 'tool_not_allowed: this API key is not allowed to use this tool.';
    case 'invalid_input':
      return `invalid_input: arguments must match this tool's inputSchema: ${JSON.stringify(tool.inputSchema)}`;
    case 'provider_not_connected':
      return `provider_not_connected: this workspace has no ${tool.provider} credentials. Ask the Gori operator to add them.`;
    case 'provider_not_configured':
      return `provider_not_configured: the Gori operator has not configured ${tool.provider} credentials.`;
    case 'provider_rate_limited':
      return `provider_rate_limited: ${tool.provider} rate limit reached. ${writes ? 'Check whether it took effect before trying again with a new idempotency_key.' : 'Retry later.'}`;
    case 'provider_error':
      return `provider_error: ${tool.provider} returned an error.${writes ? ' Check whether it took effect before trying again with a new idempotency_key.' : ''}`;
    case 'integration_not_enabled':
      return `integration_not_enabled: ${tool.provider} is not enabled for this workspace. Do not retry; ask the workspace admin.`;
    case 'no_data':
      return `no_data: ${tool.provider} found nothing for this request (for example an unknown id). Do not retry it unchanged.`;
    case 'provider_unavailable':
      return `provider_unavailable: ${tool.provider} did not respond in time. ${writes ? 'Check whether it took effect before trying again with a new idempotency_key.' : 'Retry once; if it fails again, try later.'}`;
    case 'connection_required':
      return connections?.length
        ? `connection_required: this workspace has several ${tool.provider} connections; pass "connection" with one of: ${connections.map((label) => JSON.stringify(label)).join(', ')}.`
        : `connection_required: no ${tool.provider} connection for this user (the Gori-User-Id header), or for the workspace without it. Connect an account first, and check the Gori-User-Id header.`;
    case 'connection_not_found':
      return `connection_not_found: no connection with that label or id in this workspace. ${tool?.connection ? 'Use list_connections.' : `Check the label against the saved ${tool?.provider} keys on the workspace's integration page.`}`;
    case 'connection_scope_missing':
      return `connection_scope_missing: this connection was not granted the access this tool needs. Reconnect the account with the required permissions.`;
    case 'connection_pending':
      return `connection_pending: this connection is waiting for the person to finish approving it at ${tool.provider}. Try again once they have.`;
    case 'connection_expired':
      return `connection_expired: this connection's access was revoked or expired. Reconnect the account in the Gori dashboard.`;
    case 'provider_disabled':
      return `provider_disabled: ${tool.provider} connections are not enabled on this Gori deployment.`;
    case 'quota_exceeded':
      return `quota_exceeded: this workspace has used its monthly allowance of ${quota?.limit} calls; it resets on ${String(quota?.resetsAt).slice(0, 10)}.`;
    case 'credential_unavailable':
      return 'credential_unavailable: stored credentials could not be read. Contact the Gori operator.';
    default:
      return `${error}: the tool call failed.`;
  }
}

async function callTool(
  id,
  params,
  runTool,
  listConnections,
  getApproval,
  scope,
  integrations,
  custom,
) {
  const { name, arguments: args = {} } = params ?? {};
  if (typeof name !== 'string' || !isObject(args))
    return failure(id, -32602, 'Invalid params');
  if (name === 'list_connections') {
    if (
      !allowsConnections(scope, integrations) &&
      !custom.some((tool) => tool.connection)
    )
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: toolErrorText({ error: 'tool_not_allowed' }),
            },
          ],
          isError: true,
        },
      };
    // Only connections an agent can name; pending and failed ones are for the app that started them.
    const connections = (await listConnections()).filter(
      (connection) =>
        connection.status === 'active' || connection.status === 'needs_reauth',
    );
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ connections }) }],
        structuredContent: { connections },
      },
    };
  }
  if (name === 'get_approval') {
    if (
      !getApproval ||
      (!allowsConnections(scope, integrations) &&
        !custom.some((tool) => tool.connection))
    )
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: toolErrorText({ error: 'tool_not_allowed' }),
            },
          ],
          isError: true,
        },
      };
    if (typeof args.approval_id !== 'string' || !args.approval_id)
      return failure(id, -32602, 'Invalid params');
    const { body, ...refusal } = await getApproval(args.approval_id);
    if (!body)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: toolErrorText(refusal, { provider: 'gori' }),
            },
          ],
        },
      };
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(body) }],
        structuredContent: body,
      },
    };
  }
  const customTool = custom.find(
    (tool) => tool.id.replaceAll('.', '_') === name,
  );
  const toolId = customTool?.id ?? fromMcpName(name);
  if (toolId === undefined) {
    // Still handed to runTool so the attempt is recorded (under the fixed id 'unknown').
    await runTool({ toolId: 'unknown', input: {} });
    const shown = name
      .slice(0, 64)
      .replace(
        /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
        ' ',
      );
    return failure(id, -32602, `Unknown tool: ${shown}`, {
      code: 'unknown_tool',
    });
  }
  // The key is an argument for Gori, unless a custom server declares a field of that name for itself.
  const own = customTool?.idempotencyInput === false;
  const { idempotency_key: idempotencyKey, ...rest } = args;
  const result = await runTool({
    toolId,
    input: own ? args : rest,
    ...(own || idempotencyKey === undefined ? {} : { idempotencyKey }),
  });
  // The recorded call's id, so an agent can report it and someone can find the call in the dashboard.
  const meta = result.executionId
    ? { _meta: { 'gori/execution_id': result.executionId } }
    : {};
  // A custom server's result is already MCP: content, structuredContent and isError as it sent them.
  const tool = customTool ?? tools.find((entry) => entry.id === toolId);
  if (result.pending) {
    const { approvalId, url, expiresAt, approver } = result.pending;
    const who =
      approver === 'members'
        ? 'a workspace member must approve this on the Gori dashboard'
        : 'the account owner must approve this';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: `pending_approval: ${who} at ${url} before ${expiresAt}. Give them the link; Gori runs it once approved. Check with get_approval ${JSON.stringify({ approval_id: approvalId })}.`,
          },
        ],
        _meta: { 'gori/approval_id': approvalId },
      },
    };
  }
  // A replay of a held write: the approval's state, never the stored row.
  if (result.approval) {
    const body = approvalBody(result.approval);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(body) }],
        structuredContent: body,
        _meta: { 'gori/approval_id': body.approval_id, 'gori/replayed': true },
      },
    };
  }
  if (result.replayed) {
    if (result.status === 200)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: `already_done: this call already ran as execution ${result.executionId}; the provider was not called again.`,
            },
          ],
          _meta: {
            'gori/execution_id': result.executionId,
            'gori/replayed': true,
          },
        },
      };
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [
          {
            type: 'text',
            text: `${toolErrorText(result, tool)} (already ran as execution ${result.executionId}; send a new idempotency_key to try again)`,
          },
        ],
        ...meta,
      },
    };
  }
  if (customTool && result.status === 200) {
    return {
      jsonrpc: '2.0',
      id,
      result: result.executionId
        ? {
            ...result.data,
            _meta: {
              ...(isObject(result.data._meta) ? result.data._meta : {}),
              ...meta._meta,
            },
          }
        : result.data,
    };
  }
  if (result.status === 200) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(result.data) }],
        ...(isObject(result.data) ? { structuredContent: result.data } : {}),
        ...meta,
      },
    };
  }
  // The one field an error carries besides its code: the Instagram container a failed publish left, so the agent can retry that
  // container and not post twice. Digits only, so no provider text gets through.
  const container =
    typeof result.container_id === 'string' &&
    /^\d{1,64}$/.test(result.container_id)
      ? ` container_id=${result.container_id}`
      : '';
  const text =
    toolErrorText(result, tool) +
    container +
    (result.executionId ? ` (execution ${result.executionId})` : '');
  return {
    jsonrpc: '2.0',
    id,
    result: { isError: true, content: [{ type: 'text', text }], ...meta },
  };
}
