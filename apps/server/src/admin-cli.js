// Operator CLI logic: workspaces, API keys, provider credentials, usage and audit.
// runCli takes its environment, input and output as arguments so tests can call it in-process; admin.js is the process entry point.
// Secrets are never read from argv and never printed. Errors are one line on stderr with exit code 1.
import { parseArgs } from 'node:util';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { openStore as openConfiguredStore } from '@gorihq/storage/node';
import { createAdmin } from '@gorihq/storage/admin';
import { createAdminService, parseTime } from '@gorihq/core/admin';
import { parseMonthlyLimit } from '@gorihq/core/quota';
import { generateKey } from '@gorihq/storage/crypto';
import { providers } from '@gorihq/core/tools';
import { useIntegrations } from '@gorihq/core/catalog';
import config from '../../../gori.config.js';

// The CLI validates provider names and scopes against the integrations the server runs.
useIntegrations(config);

class UsageError extends Error {}

// os.userInfo() throws when the user id has no passwd entry (containers started with an arbitrary uid).
export function defaultActor(lookup = userInfo) {
  try {
    return `cli:${lookup().username}`;
  } catch {
    return 'cli:unknown';
  }
}

const requireProvider = (name) => {
  if (!Object.hasOwn(providers, name))
    throw new TypeError(
      `Unknown provider; expected one of: ${Object.keys(providers).join(', ')}`,
    );
};

const USAGE = `usage: admin <command>
  workspace create <name> | workspace list
  workspace quota <workspaceId> [--set <calls per month> | --clear]
  key create <workspaceId> <name> [--scope <tool,prefix.*>] [--expires <ISO date>] | key list <workspaceId> | key revoke <workspaceId> <keyId>
  credential add <workspaceId> <provider> [--label <name>] | credential list <workspaceId> | credential delete <workspaceId> <connectionId> | credential rotate
  usage [--workspace <id>|--operator] [--since <7d|ISO date>] [--until <ISO date>] [--by day|tool|outcome|workspace|client]
  executions [--workspace <id>|--operator] [--since ...] [--until ...] [--limit 50]
  audit [--workspace <id>] [--since ...] [--until ...] [--limit 50]
  usage prune --before <ISO date> | audit prune --before <ISO date>
  oauth provider list | oauth provider set <provider> --client-id <id> [--scopes a,b] | oauth provider delete <provider>
  connection list <workspaceId>
  encryption-key generate [id]
  oauth provider set reads the client secret from a hidden prompt, or from stdin when piped (empty keeps the stored one); it is never an argument.
  flags: --actor <name> (else GORI_ACTOR, else cli:<user>), --json on usage, executions and audit`;

const need = (value, label) => {
  if (!value)
    throw new UsageError(
      `Missing ${label}. Run admin with no arguments for usage.`,
    );
  return value;
};

async function readStdin(stdin) {
  if (typeof stdin === 'string') return stdin;
  let text = '';
  for await (const chunk of stdin) text += chunk;
  return text;
}

// Prompts for each field with echo disabled (TTY), or reads one JSON object from piped stdin.
async function readSecrets(provider, stdin) {
  if (!stdin.isTTY) {
    let parsed;
    try {
      parsed = JSON.parse(await readStdin(stdin));
    } catch {
      throw new UsageError(
        'Credentials must be a JSON object on stdin (invalid JSON)',
      );
    }
    return parsed;
  }
  const muted = new Writable({ write: (chunk, encoding, done) => done() });
  const rl = createInterface({ input: stdin, output: muted, terminal: true });
  const result = {};
  try {
    for (const field of providers[provider].fields) {
      process.stderr.write(`${field}: `);
      result[field] = await new Promise((resolve) => rl.question('', resolve));
      process.stderr.write('\n');
    }
  } finally {
    rl.close();
  }
  return result;
}

// One secret value: a hidden prompt on a terminal, otherwise the whole of stdin, trimmed. Empty means "not given".
async function readOneSecret(label, stdin) {
  if (!stdin.isTTY) return (await readStdin(stdin)).trim();
  const muted = new Writable({ write: (chunk, encoding, done) => done() });
  const rl = createInterface({ input: stdin, output: muted, terminal: true });
  try {
    process.stderr.write(`${label}: `);
    const answer = await new Promise((resolve) => rl.question('', resolve));
    process.stderr.write('\n');
    return answer.trim();
  } finally {
    rl.close();
  }
}

// Lists every page of a service call that returns { items, next_cursor }.
async function allPages(read) {
  const all = [];
  let cursor;
  do {
    const page = await read(cursor);
    all.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return all;
}

function table(rows, columns) {
  const cells = rows.map((row) =>
    columns.map((column) => String(row[column] ?? '')),
  );
  const widths = columns.map((column, i) =>
    Math.max(column.length, ...cells.map((line) => line[i].length)),
  );
  const format = (line) =>
    line
      .map((cell, i) => cell.padEnd(widths[i]))
      .join('  ')
      .trimEnd();
  return [format(columns), ...cells.map(format)].join('\n');
}

const OPTIONS = {
  actor: { type: 'string' },
  workspace: { type: 'string' },
  operator: { type: 'boolean' },
  since: { type: 'string' },
  until: { type: 'string' },
  by: { type: 'string' },
  limit: { type: 'string' },
  before: { type: 'string' },
  json: { type: 'boolean' },
  'client-id': { type: 'string' },
  scopes: { type: 'string' },
  scope: { type: 'string' },
  expires: { type: 'string' },
  set: { type: 'string' },
  clear: { type: 'boolean' },
  label: { type: 'string' },
};

async function main(argv, { env, stdin, out, openStore }) {
  const { positionals, values: flags } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: OPTIONS,
  });
  const [group, action, a, b] = positionals;
  if (!group) throw new UsageError(USAGE);

  if (group === 'encryption-key' && action === 'generate') {
    out(`${a ?? 'k1'}:${generateKey()}`);
    return 0;
  }

  const store = await openStore(env);
  if (!store)
    throw new UsageError(
      'GORI_STORAGE is not set; point the CLI at the same storage as the server',
    );
  const actor = flags.actor || env.GORI_ACTOR || defaultActor();
  // The same service the HTTP admin API uses, with a CLI principal: validation, existence checks and audit match.
  const service = createAdminService({
    store,
    createAudit: (who) => createAdmin(store, { actor: who }),
    env,
  });
  const principal = { kind: 'admin', actor, role: 'owner' };
  const report = async (rows, columns, empty) => {
    if (flags.json) out(JSON.stringify(rows, null, 2));
    else out(rows.length ? table(rows, columns) : empty);
    return 0;
  };
  const filters = () => {
    if (flags.workspace && flags.operator)
      throw new UsageError('--workspace and --operator are mutually exclusive');
    return {
      workspaceId: flags.operator ? 'operator' : flags.workspace,
      since: flags.since,
      until: flags.until,
    };
  };
  try {
    const prune =
      (group === 'usage' || group === 'audit') && action === 'prune';
    if (
      ['usage', 'executions', 'audit'].includes(group) &&
      action !== undefined &&
      !prune
    ) {
      throw new UsageError(
        `Unexpected argument "${action}" for ${group}. Run admin with no arguments for usage.`,
      );
    }
    switch (
      prune
        ? 'prune'
        : group === 'usage' || group === 'executions' || group === 'audit'
          ? group
          : `${group} ${action}`
    ) {
      case 'prune': {
        const what = group === 'usage' ? 'executions' : 'audit events';
        const stray = [
          'workspace',
          'operator',
          'since',
          'until',
          'by',
          'limit',
        ].filter((name) => flags[name] !== undefined);
        if (stray.length)
          throw new UsageError(
            `${group} prune deletes ${what} for every workspace; it only accepts --before (not --${stray.join(', --')})`,
          );
        if (!flags.before) throw new UsageError('Missing --before <ISO date>');
        const before = parseTime(flags.before);
        if (Date.parse(before) > Date.now())
          throw new UsageError('--before must not be in the future');
        out(
          `Deleted ${await (group === 'usage' ? store.pruneExecutions(before) : store.pruneAuditEvents(before))} ${what}`,
        );
        return 0;
      }
      case 'usage':
        return report(
          await service.usageSummary(principal, {
            ...filters(),
            since: flags.since ?? '7d',
            groupBy: flags.by,
          }),
          ['key', 'count', 'success', 'error', 'avg_duration_ms'],
          'No executions found',
        );
      case 'executions': {
        const { items } = await service.listExecutions(principal, {
          ...filters(),
          limit: flags.limit,
        });
        return report(
          items,
          [
            'started_at',
            'principal',
            'channel',
            'workspace_id',
            'tool_id',
            'outcome',
            'error_code',
            'http_status',
            'duration_ms',
            'client',
          ],
          'No executions found',
        );
      }
      case 'audit': {
        const { items } = await service.listAuditEvents(principal, {
          ...filters(),
          limit: flags.limit,
        });
        return report(
          flags.json
            ? items
            : items.map((r) => ({
                ...r,
                details: r.details ? JSON.stringify(r.details) : '',
              })),
          [
            'created_at',
            'actor',
            'action',
            'workspace_id',
            'target_id',
            'details',
          ],
          'No audit events found',
        );
      }
      case 'workspace create': {
        const workspace = await service.createWorkspace(principal, {
          name: need(a, 'workspace name'),
        });
        out(`Workspace id: ${workspace.id}\nName: ${workspace.name}`);
        return 0;
      }
      case 'workspace quota': {
        const id = need(a, 'workspace id');
        if (flags.set !== undefined && flags.clear)
          throw new UsageError('--set and --clear are mutually exclusive');
        let limit;
        if (flags.clear) limit = null;
        else if (flags.set !== undefined) {
          try {
            limit = parseMonthlyLimit(flags.set);
          } catch {
            throw new UsageError('--set must be a non-negative integer');
          }
          if (limit === null)
            throw new UsageError('--set must be a non-negative integer');
        }
        const quota =
          limit === undefined
            ? (await service.getWorkspace(principal, id)).quota
            : await service.setQuota(principal, id, {
                monthly_call_limit: limit,
              });
        out(
          [
            `limit: ${quota.limit === null ? 'none' : `${quota.limit} (${quota.source})`}`,
            `used: ${quota.used}`,
            `remaining: ${quota.remaining === null ? 'unlimited' : quota.remaining}`,
            `period: ${quota.period}`,
            `resets: ${quota.resets_at}`,
          ].join('\n'),
        );
        return 0;
      }
      case 'workspace list':
        for (const w of await allPages((cursor) =>
          service.listWorkspaces(principal, { limit: 200, cursor }),
        ))
          out(`${w.id}  ${w.created_at}  ${w.name}`);
        return 0;
      case 'key create': {
        const key = await service.createApiKey(
          principal,
          need(a, 'workspace id'),
          {
            name: need(b, 'key name'),
            scope:
              flags.scope === undefined
                ? undefined
                : flags.scope.split(',').map((entry) => entry.trim()),
            expires_at: flags.expires,
          },
        );
        out(
          `Key id: ${key.id}\nToken: ${key.token}\nThis token is shown once; store it now.`,
        );
        return 0;
      }
      case 'key list':
        for (const k of await service.listApiKeys(
          principal,
          need(a, 'workspace id'),
        )) {
          out(
            `${k.id}  ${k.created_at}  ${k.revoked_at ? `revoked ${k.revoked_at}` : 'active'}  scope=${k.scope ? k.scope.join(',') : 'all'}  expires=${k.expires_at ?? 'never'}  ${k.name}`,
          );
        }
        return 0;
      case 'key revoke': {
        need(a, 'workspace id');
        need(b, 'key id');
        const already = (await service.listApiKeys(principal, a)).find(
          (k) => k.id === b,
        )?.revoked_at;
        await service.revokeApiKey(principal, a, b);
        out(already ? `Key ${b} was already revoked` : `Revoked key ${b}`);
        return 0;
      }
      case 'credential add': {
        need(a, 'workspace id');
        requireProvider(need(b, 'provider')); // before prompting, so a typo does not ask for secrets
        await service.getWorkspace(principal, a);
        const saved = await service.addCredentials(principal, a, {
          provider: b,
          label: flags.label ?? 'Default',
          secrets: await readSecrets(b, stdin),
        });
        out(
          `Added ${b} connection ${saved.id} (${saved.label}) for workspace ${a}`,
        );
        return 0;
      }
      case 'credential list':
        for (const c of await service.listCredentials(
          principal,
          need(a, 'workspace id'),
        ))
          out(
            `${c.id}  ${c.provider}  key ${c.key_id}  updated ${c.updated_at}  ${c.label}`,
          );
        return 0;
      case 'credential delete':
        await service.deleteCredentials(
          principal,
          need(a, 'workspace id'),
          need(b, 'connection id'),
        );
        out(`Deleted connection ${b} for workspace ${a}`);
        return 0;
      case 'oauth provider': {
        if (a === 'list') {
          const rows = await service.listOAuthProviders(principal);
          return report(
            flags.json
              ? rows
              : rows.map((row) => ({
                  ...row,
                  scopes: row.scopes.join(','),
                  redirect_uri: row.redirect_uri ?? '',
                })),
            ['id', 'configured', 'enabled', 'client_id', 'scopes'],
            'No providers',
          );
        }
        if (a === 'set') {
          const provider = need(b, 'provider');
          const known = (await service.listOAuthProviders(principal)).map(
            (row) => row.id,
          );
          if (!known.includes(provider))
            throw new UsageError(
              `Unknown provider; expected one of: ${known.join(', ')}`,
            ); // before prompting, so a typo does not ask for a secret
          const clientId = need(flags['client-id'], '--client-id <id>');
          const secret = await readOneSecret('client secret', stdin);
          const saved = await service.setOAuthProvider(principal, provider, {
            client_id: clientId,
            client_secret: secret || undefined,
            scopes:
              flags.scopes === undefined
                ? undefined
                : flags.scopes
                    .split(',')
                    .map((scope) => scope.trim())
                    .filter(Boolean),
          });
          out(
            `Saved ${provider} provider app; switch it on for workspaces on the dashboard's Integrations page. Redirect URI: ${saved.redirect_uri ?? 'not available until GORI_PUBLIC_URL is set'}`,
          );
          return 0;
        }
        if (a === 'delete') {
          await service.deleteOAuthProvider(principal, need(b, 'provider'));
          out(`Deleted ${b} provider app`);
          return 0;
        }
        throw new UsageError(USAGE);
      }
      case 'connection list':
        return report(
          await service.listConnections(principal, need(a, 'workspace id')),
          ['label', 'provider', 'account_ref', 'status', 'id'],
          'No connections',
        );
      case 'credential rotate': {
        const { rotated, failed } = await service.rotateCredentials(principal);
        out(`rotated ${rotated}`);
        if (!failed.length) return 0;
        const describe = (f) =>
          f.kind === 'oauth_provider'
            ? `oauth provider ${f.provider} key ${f.key_id}`
            : f.kind === 'connection'
              ? `workspace ${f.workspace_id} connection (${f.provider}) key ${f.key_id}`
              : `workspace ${f.workspace_id} provider ${f.provider} key ${f.key_id}`;
        throw new UsageError(
          `could not decrypt: ${failed.map(describe).join('; ')}`,
        );
      }
      default:
        throw new UsageError(USAGE);
    }
  } finally {
    await store.close();
  }
}

// Returns the exit code. Errors are one line on stderr (`err`), never a stack, and never include secrets.
export async function runCli(
  argv,
  {
    env = process.env,
    stdin = process.stdin,
    out = console.log,
    err = console.error,
    openStore = openConfiguredStore,
  } = {},
) {
  try {
    return await main(argv, { env, stdin, out, openStore });
  } catch (error) {
    // A key that was saved but could not be audited must still reach the operator, or it is orphaned.
    if (error?.result?.token)
      out(
        `Key id: ${error.result.id}\nToken: ${error.result.token}\nThis token is shown once; store it now.`,
      );
    err(`error: ${String(error.message).split('\n').join(' | ')}`);
    return 1;
  }
}
