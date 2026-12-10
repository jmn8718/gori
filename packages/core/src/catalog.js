// The integrations a deployment runs, built once into the catalog the rest of core reads. An integration is one object:
//   { id, contract?, kind: 'oauth' | 'platform_key' | 'own_key_only', name: { en, ko }, description?, hint?, oauth (oauth only) | credentials (key kinds only), tools }
// - `contract` is the major version of this contract the integration was written for. CONTRACT below is the one this core
//   supports; an integration declaring another is refused at startup. One that declares none is taken as written for CONTRACT.
//   A breaking change to this contract raises CONTRACT and is a major version of @gorihq/core.
// - `name`, `description` (what it does, the header of its workspace page) and `hint` (a setup note on the operator's page of an
//   own_key_only integration) are { en, ko } texts the dashboards show; they never name a secret.
// - `oauth` is an OAuth provider as data: { id?, title, authUrl, tokenUrl, userinfoUrl?, revokeUrl?, allowedScopes, baseScopes?,
//   scopeSeparator?, pkce?, style?, authParams?, reauthParams?, approvalParams?, name?, hint? }. `name` ({ en, ko }) is the provider as
//   the dashboards and approval pages name it, by default the integration's name (Google's names the shared app); `hint` ({ en, ko })
//   is a note on its OAuth app form (Naver: where its profile items are chosen). `style` names one of the variations oauth/flow.js
//   handles (omitted: standard OIDC). Its `id` defaults to the integration's; integrations that share a provider (Gmail and YouTube
//   use Google's accounts and app) pass the same object, with its own `id`.
// - `credentials` lists the secret fields of a key: a field's name, or { name, label?, hint? } with { en, ko } texts the key forms
//   show (the label, by default the name, and where to find the value), for example ['apiKey'].
// - A tool is { id: '<integration id>.<action>', access: 'read' | 'write', approval? ('required' | 'none', writes only), destructive?,
//   title, summary, description, scope? (oauth only: a scope or an array of them), input (object schema, without `connection`),
//   output (object schema), parse(input) -> validated input | null, run({ input, token | secrets, fetch }) -> { status, data | error, providerAttempts } }.
//   Core adds the optional `connection` input, splits it off before `parse`, and hands `run` only the resolved connection's access
//   token (oauth) or saved key's secrets (key kinds) and a fetch.
// useIntegrations takes the startup config (gori.config.js): { defaultAccess?: 'public' | 'private', mcp?: 'public' | 'private',
// dynamicIntegrations?: boolean, integrations: [integration | { integration, access }] }, or a bare list of integrations (every one
// public). `dynamicIntegrations` (default false) lets plugins open private integrations to a workspace (plugins.js). Access is 'public'
// (every workspace) or 'private' (nobody, the operator key included; a plugin may open it to a workspace, plugins.js);
// `defaultAccess` (default 'public') applies to every entry without its own and to custom MCP (`mcp`) unless `mcp` is set.
// It checks the config and throws on the first problem, so a deployment with a bad integration never starts.
//
// shortcut: one catalog per process, read by core modules through these live bindings rather than threaded through every call;
// two handlers with different integration lists cannot share a process. Thread the built catalog through instead when that is needed.
// integrations.js reads this module's live bindings; the import cycle is safe because integrationScopes runs only inside useIntegrations.
import { integrationScopes } from './integrations.js';
export const CONTRACT = 1;
export let tools = [];
// The credential kind of each integration; `provider` names a borrowed OAuth provider. custom_mcp is the workspace's own MCP servers (custom-mcp.js).
export let integrations = Object.freeze({
  mcp: Object.freeze({ kind: 'custom_mcp' }),
});
export let oauthProviders = Object.freeze({});
// The secret fields of each key integration.
export let providers = {};
// The providers a per-minute rate limit applies to: every integration with a tool.
export let RATE_PROVIDERS = [];
// What the dashboards show of each integration and OAuth provider (served in their config.json): names, kinds, credential fields and
// hints. Nothing secret. { integrations: { id: { kind, name, description?, hint?, oauth_provider?, credentials?, scopes } },
// oauth_providers: { id: { name, reauth, hint? } } }; `reauth` is whether its sign-in can be forced (reauthParams).
export let integrationInfo = { integrations: {}, oauth_providers: {} };
// The integrations every workspace and the operator key may use: the config's public ones, sorted.
export let publicIntegrations = Object.freeze(['mcp']);
// Whether plugins are asked for a workspace's extra integrations: the config's dynamicIntegrations.
export let dynamicIntegrations = false;
let runners = new Map();
let triggers = new Map();
let installed;

// Marks an integration as one of Gori's own (@gorihq/integrations). Only those may declare `triggers`: polling triggers (#13) are
// internal, not part of the integration contract, and may change in any release. A trigger is { id: '<integration id>.<event>',
// config (object schema), parse(config) -> validated config | null, cost(config) -> provider requests per poll,
// poll({ config, cursor, secrets | token, fetch, now }) -> { cursor (a non-empty string, also on the first poll), events: [ids only] }
// | { error } }. See triggers.js.
export const BUILT_IN = Symbol.for('gori.built_in');
// A trigger by id, with its integration's id, kind and OAuth provider added; undefined when no installed integration declares it.
export const triggerOf = (id) => triggers.get(id);
// Every installed trigger, in the order the integrations declare them.
export const triggerList = () => [...triggers.values()];

// A built-in tool's { parse, run }, by tool id.
export const runnerOf = (id) => runners.get(id);

// Runs the startup checks without installing anything: throws on the first problem, as useIntegrations does. For author tooling.
export function checkIntegrations(config) {
  buildCatalog(config);
}

export function useIntegrations(config) {
  if (config === installed) return;
  const built = buildCatalog(config);
  ({
    tools,
    integrations,
    oauthProviders,
    providers,
    runners,
    triggers,
    info: integrationInfo,
    publicIntegrations,
    dynamicIntegrations,
  } = built);
  // Each integration's permissions (the dashboard groups app scopes and builds the connect picker from them); [] for key integrations.
  for (const [id, entry] of Object.entries(integrationInfo.integrations))
    entry.scopes = integrationScopes(id);
  RATE_PROVIDERS = [...new Set(tools.map((tool) => tool.provider))].sort();
  installed = config;
}

const ID = /^[a-z][a-z0-9_]*$/;
const KINDS = ['oauth', 'platform_key', 'own_key_only'];
const ACCESS = ['public', 'private'];
// The variations oauth/flow.js and oauth/targets.js handle besides standard OIDC.
const STYLES = ['instagram', 'kakao', 'naver'];
const CONNECTION = { type: 'string', minLength: 1, maxLength: 100 };
const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.length > 0;
const isStrings = (value) => Array.isArray(value) && value.every(isText);
const isHttps = (value) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};
const isNames = (value) =>
  isObject(value) && isText(value.en) && isText(value.ko);
const isNote = (value) => value === undefined || isNames(value);
const isField = (value) =>
  isText(value) ||
  (isObject(value) &&
    isText(value.name) &&
    isNote(value.label) &&
    isNote(value.hint));
const isParams = (value) =>
  isObject(value) &&
  Object.values(value).every((item) => typeof item === 'string');

function check(condition, where, message) {
  if (!condition) throw new TypeError(`${where}: ${message}`);
}

function checkOAuth(where, oauth) {
  check(
    isObject(oauth),
    where,
    'an oauth integration needs an oauth provider object',
  );
  check(
    oauth.id === undefined ||
      (typeof oauth.id === 'string' && ID.test(oauth.id)),
    where,
    'oauth.id must be lower-case letters, digits and _',
  );
  check(isText(oauth.title), where, 'oauth.title is required');
  for (const field of ['authUrl', 'tokenUrl'])
    check(isHttps(oauth[field]), where, `oauth.${field} must be an https URL`);
  for (const field of ['userinfoUrl', 'revokeUrl'])
    check(
      oauth[field] === undefined || isHttps(oauth[field]),
      where,
      `oauth.${field} must be an https URL`,
    );
  check(
    isStrings(oauth.allowedScopes),
    where,
    'oauth.allowedScopes must be an array of scopes',
  );
  check(
    oauth.baseScopes === undefined || isStrings(oauth.baseScopes),
    where,
    'oauth.baseScopes must be an array of scopes',
  );
  check(
    oauth.scopeSeparator === undefined || isText(oauth.scopeSeparator),
    where,
    'oauth.scopeSeparator must be a string',
  );
  check(
    oauth.pkce === undefined || typeof oauth.pkce === 'boolean',
    where,
    'oauth.pkce must be a boolean',
  );
  check(
    oauth.style === undefined || STYLES.includes(oauth.style),
    where,
    `oauth.style must be one of ${STYLES.join(', ')}, or omitted`,
  );
  for (const field of ['authParams', 'reauthParams', 'approvalParams'])
    check(
      oauth[field] === undefined || isParams(oauth[field]),
      where,
      `oauth.${field} must map names to strings`,
    );
  for (const field of ['name', 'hint'])
    check(isNote(oauth[field]), where, `oauth.${field} needs en and ko`);
}

function checkTool(where, tool, integration, provider) {
  check(isObject(tool), where, 'a tool must be an object');
  const at = `Tool ${String(tool.id)}`;
  check(
    typeof tool.id === 'string' &&
      tool.id.startsWith(`${integration.id}.`) &&
      ID.test(tool.id.slice(integration.id.length + 1)),
    at,
    `id must be ${integration.id}.<action>, the action in lower-case letters, digits and _`,
  );
  check(
    ['read', 'write'].includes(tool.access),
    at,
    'access must be read or write',
  );
  check(
    tool.access === 'write'
      ? ['required', 'none'].includes(tool.approval)
      : tool.approval === undefined,
    at,
    'a write declares approval required or none; a read none',
  );
  // The approver rule of approvals.js approverOf: an owner re-authenticates, so the provider must force a new sign-in or an account pick.
  check(
    tool.approval !== 'required' ||
      !provider ||
      provider.reauthParams ||
      provider.approvalParams,
    at,
    'approval required needs an OAuth provider with reauthParams or approvalParams',
  );
  check(
    tool.destructive === undefined || typeof tool.destructive === 'boolean',
    at,
    'destructive must be a boolean',
  );
  check(
    isText(tool.title) && isText(tool.description),
    at,
    'title and description are required',
  );
  check(
    typeof tool.summary === 'string' && /^[A-Z].*\.$/.test(tool.summary),
    at,
    'summary must be a sentence',
  );
  const scopes = [tool.scope ?? []].flat();
  check(
    tool.scope === undefined ||
      (provider &&
        scopes.length > 0 &&
        scopes.every((scope) => provider.allowedScopes.includes(scope))),
    at,
    'scope must be scopes the OAuth provider allows',
  );
  const { input, output } = tool;
  check(
    isObject(input) &&
      input.type === 'object' &&
      isObject(input.properties) &&
      input.additionalProperties === false,
    at,
    'input must be an object schema with additionalProperties false',
  );
  check(
    !Object.hasOwn(input.properties, 'connection'),
    at,
    'input must not declare connection: core adds it',
  );
  check(
    input.required === undefined ||
      (isStrings(input.required) &&
        input.required.every((name) => Object.hasOwn(input.properties, name))),
    at,
    'input.required must name its properties',
  );
  check(
    isObject(output) &&
      output.type === 'object' &&
      isObject(output.properties) &&
      Object.keys(output.properties).length > 0,
    at,
    'output must be an object schema with properties',
  );
  check(
    output.required === undefined && output.additionalProperties !== false,
    at,
    'output must stay open: no required, extra properties allowed',
  );
  check(
    typeof tool.parse === 'function' && typeof tool.run === 'function',
    at,
    'parse and run must be functions',
  );
}

function buildCatalog(config) {
  const {
    defaultAccess = 'public',
    mcp = defaultAccess,
    dynamicIntegrations = false,
    integrations: list,
    ...unknown
  } = Array.isArray(config)
    ? { integrations: config }
    : isObject(config)
      ? config
      : {};
  check(
    Object.keys(unknown).length === 0,
    'Config',
    `unknown key ${Object.keys(unknown)[0]}`,
  );
  check(
    ACCESS.includes(defaultAccess),
    'Config',
    'defaultAccess must be public or private',
  );
  check(ACCESS.includes(mcp), 'Config', 'mcp must be public or private');
  check(
    typeof dynamicIntegrations === 'boolean',
    'Config',
    'dynamicIntegrations must be true or false',
  );
  check(Array.isArray(list), 'Integrations', 'must be an array');
  const open = mcp === 'public' ? ['mcp'] : [];
  const tools = [];
  const runners = new Map();
  const triggers = new Map();
  const integrations = {};
  const oauthProviders = {};
  const sources = new Map(); // OAuth provider id -> the object that defined it
  const providers = {};
  const info = { integrations: {}, oauth_providers: {} };
  for (const entry of list) {
    check(isObject(entry), 'Integrations', 'each must be an object');
    // An entry is an integration, or { integration, access } to override defaultAccess.
    const wrapped = Object.hasOwn(entry, 'integration');
    const integration = wrapped ? entry.integration : entry;
    const access = wrapped ? entry.access : defaultAccess;
    check(isObject(integration), 'Integrations', 'each must be an object');
    const { id, kind, name, description, hint, oauth, credentials } =
      integration;
    const where = `Integration ${String(id)}`;
    check(
      typeof id === 'string' && ID.test(id) && id !== 'mcp',
      where,
      'id must be lower-case letters, digits and _, and not mcp',
    );
    check(!Object.hasOwn(integrations, id), where, 'duplicate integration id');
    check(
      integration.contract === undefined || integration.contract === CONTRACT,
      where,
      `written for integration contract ${String(integration.contract)}; this core supports contract ${CONTRACT}`,
    );
    check(
      KINDS.includes(kind),
      where,
      `kind must be one of ${KINDS.join(', ')}`,
    );
    check(
      ACCESS.includes(access) && (!wrapped || Object.keys(entry).length === 2),
      where,
      'access must be public or private, as { integration, access }',
    );
    if (access === 'public') open.push(id);
    check(isNames(name), where, 'name needs en and ko');
    for (const [field, value] of [
      ['description', description],
      ['hint', hint],
    ])
      check(isNote(value), where, `${field} needs en and ko`);
    let provider;
    if (kind === 'oauth') {
      check(
        credentials === undefined,
        where,
        'an oauth integration takes no credentials',
      );
      checkOAuth(where, oauth);
      provider = oauth.id ?? id;
      check(
        !sources.has(provider) || sources.get(provider) === oauth,
        where,
        `OAuth provider ${provider} is defined twice`,
      );
      if (!sources.has(provider)) {
        sources.set(provider, oauth);
        const { id: _id, ...config } = oauth;
        config.name ??=
          provider === id ? name : { en: oauth.title, ko: oauth.title };
        oauthProviders[provider] = Object.freeze(
          Object.fromEntries(
            Object.entries(config).map(([key, value]) => [
              key,
              isObject(value) || Array.isArray(value)
                ? Object.freeze(value)
                : value,
            ]),
          ),
        );
        info.oauth_providers[provider] = {
          name: config.name,
          reauth: Boolean(oauth.reauthParams),
          ...(oauth.hint ? { hint: oauth.hint } : {}),
        };
      }
    } else {
      check(oauth === undefined, where, 'a key integration takes no oauth');
      check(
        Array.isArray(credentials) &&
          credentials.length > 0 &&
          credentials.every(isField),
        where,
        "credentials must list the key's fields: names, or { name, label?, hint? }",
      );
      providers[id] = {
        fields: credentials.map((field) => field.name ?? field),
      };
    }
    integrations[id] = Object.freeze({
      kind,
      name,
      ...(provider && provider !== id ? { provider } : {}),
    });
    info.integrations[id] = {
      kind,
      name,
      ...(description ? { description } : {}),
      ...(hint ? { hint } : {}),
      ...(provider && provider !== id ? { oauth_provider: provider } : {}),
      ...(credentials
        ? {
            credentials: credentials.map((field) =>
              isText(field)
                ? { name: field }
                : {
                    name: field.name,
                    ...(field.label ? { label: field.label } : {}),
                    ...(field.hint ? { hint: field.hint } : {}),
                  },
            ),
          }
        : {}),
    };
    check(
      Array.isArray(integration.tools) && integration.tools.length > 0,
      where,
      'tools must be a non-empty array',
    );
    for (const tool of integration.tools) {
      checkTool(where, tool, integration, provider && oauthProviders[provider]);
      check(!runners.has(tool.id), `Tool ${tool.id}`, 'duplicate tool id');
      // MCP names are ids with "." as "_" and at most 64 characters (mcp.js): two ids must not share one.
      check(
        tool.id.length <= 64 &&
          !tools.some(
            (other) =>
              other.id.replaceAll('.', '_') === tool.id.replaceAll('.', '_'),
          ),
        `Tool ${tool.id}`,
        'its MCP name is too long or taken by another tool',
      );
      runners.set(tool.id, { parse: tool.parse, run: tool.run });
      const {
        access,
        approval,
        destructive,
        title,
        summary,
        description,
        scope,
        input,
        output,
      } = tool;
      tools.push({
        access,
        ...(approval === undefined ? {} : { approval }),
        ...(destructive === undefined ? {} : { destructive }),
        id: tool.id,
        provider: id,
        title,
        summary,
        description,
        ...(provider
          ? {
              connection: {
                provider,
                ...(scope === undefined ? {} : { scope }),
              },
            }
          : {}),
        inputSchema: {
          ...input,
          properties: { ...input.properties, connection: CONNECTION },
        },
        outputSchema: output,
      });
    }
    if (integration.triggers !== undefined) {
      check(
        integration[BUILT_IN] === true,
        where,
        'triggers are internal to built-in integrations',
      );
      check(
        Array.isArray(integration.triggers),
        where,
        'triggers must be an array',
      );
      for (const trigger of integration.triggers) {
        const at = `Trigger ${String(trigger?.id)}`;
        check(
          isObject(trigger) &&
            typeof trigger.id === 'string' &&
            trigger.id.startsWith(`${id}.`) &&
            ID.test(trigger.id.slice(id.length + 1)),
          at,
          `id must be ${id}.<event>`,
        );
        check(!triggers.has(trigger.id), at, 'duplicate trigger id');
        check(
          isObject(trigger.config) &&
            ['parse', 'cost', 'poll'].every(
              (key) => typeof trigger[key] === 'function',
            ),
          at,
          'needs config (an object schema), parse, cost and poll',
        );
        triggers.set(
          trigger.id,
          Object.freeze({ ...trigger, integration: id, kind, provider }),
        );
      }
    }
  }
  integrations.mcp = Object.freeze({ kind: 'custom_mcp' });
  return {
    tools,
    runners,
    triggers,
    integrations: Object.freeze(integrations),
    oauthProviders: Object.freeze(oauthProviders),
    providers,
    info,
    publicIntegrations: Object.freeze(open.sort()),
    dynamicIntegrations,
  };
}
