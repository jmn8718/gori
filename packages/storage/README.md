# @gorihq/storage

Workspace and API-key persistence for Gori. On deployments with storage (Node, or the Worker with D1) the HTTP API accepts these workspace keys and executes tools with each workspace's own provider credentials, stored encrypted (AES-256-GCM, versioned key ring in `src/crypto.js`).

```sh
npm install @gorihq/storage        # plus pg for PostgreSQL
```

Part of [Gori](https://github.com/NYT87/gori) (Apache-2.0); the full documentation is in the repository's [docs](https://github.com/NYT87/gori/tree/main/docs).

## SQLite (Node 24+)

```js
import { openSqliteStore } from '@gorihq/storage/sqlite';

const store = openSqliteStore('./gori.sqlite');
try {
  const workspace = await store.createWorkspace('My workspace');
  const key = await store.createApiKey(workspace.id, 'My agent');
  // Deliver key.token securely once; it cannot be recovered from storage.
  const identity = await store.authenticate(key.token);
  await store.revokeApiKey(identity.workspace_id, key.id);
} finally {
  await store.close();
}
```

The database parent directory must already exist. Opening a database applies numbered migrations transactionally and checks that previously applied migrations have not changed. Never edit an applied migration; add a new numbered SQL file. Use a persistent Docker volume for the database and restrict filesystem access to the service account. Node's built-in SQLite API may emit an experimental warning.

## Migrations

`migrations/` holds the squashed `0001_initial.sql`, the whole schema of Gori 1.0.0, and the numbered files after it (`0002_connection_integration.sql`: one integration per OAuth connection), shared by SQLite, PostgreSQL and D1, applied in name order. Never edit an applied migration (SQLite and PostgreSQL check checksums at open and refuse to start); add a new numbered file. A same-named file under `migrations/postgres/` replaces a shared file for PostgreSQL only when its SQL must differ. A database created before 1.0.0 has no upgrade path and must be recreated.

Extensions (plugins) pass their own migration folders, applied after core's (`migrations` below, or a plugin's `store.migrations`); for D1, `scripts/assemble-migrations.js` assembles core's and their files into one folder.

## Cloudflare D1

Configure a D1 binding named `DB` in your deployment, setting `migrations_dir` to `packages/storage/migrations` relative to the root Wrangler configuration. Create your own database ID; none is provisioned by this package. Apply migrations before serving requests:

```sh
npx wrangler d1 migrations apply DB --local
# For your deployed database:
npx wrangler d1 migrations apply DB --remote
```

```js
import { createD1Store } from '@gorihq/storage/d1';

// Create per request; primary-first sessions avoid stale authentication reads.
const store = createD1Store(env.DB);
const identity = await store.authenticate(bearerToken);
```

Use only the D1 entry point in Workers; the SQLite entry point imports Node filesystem and database modules. D1 uses Wrangler's migration tracking; SQLite uses its own checksum table over the same SQL files.

## Store contract and Node selection

Every store returned by `openSqliteStore`, `openPostgresStore`, and `createD1Store` exposes the same async methods: the workspace/key operations plus `ping()` and `close()` (`close()` is a no-op for D1). In Node, `openStore(env)` from `@gorihq/storage/node` picks the adapter from `GORI_STORAGE` (`sqlite` with `GORI_SQLITE_PATH`, or `postgres` with `DATABASE_URL`/`PG*`) and returns `null` when it is unset. Do not import `@gorihq/storage/node` in Workers.

## Extensions

`extend(adapter)` (an option of `createStore` and every factory above) returns extra methods over the adapter's `run`/`first`/`all`, merged onto the store; replacing an existing method throws. `@gorihq/storage/helpers` exports the helpers the built-in methods use (`emailOf`, `userNameOf`, `nameOf`, `text`, `hash`, `base64url`, `plain`, `changed`, `ensureUser(adapter, email, name)`) for an extension to reuse. `migrations` (a list of folders, for `openSqliteStore`, `openPostgresStore`, `migratePostgres` and `openStore`) adds migration folders applied after core's, in order; duplicate file names throw. For D1, `scripts/assemble-migrations.js <output-dir> [extra-dir ...]` copies core's and the extra folders' files into one `migrations_dir`. See [docs/development.md](../../docs/development.md#extending-storage).

## Usage and audit

`recordExecution(event)`, `recordAuditEvent(event)`, `listExecutions(filter)`, `summarizeUsage({ groupBy, ...filter })`, `listAuditEvents(filter)` and `pruneExecutions(before)`. Filters: `workspaceId` (`undefined` = all rows, `null` = operator rows, a string = that workspace), `since` (inclusive), `until` (exclusive) and `limit` (1–1000, default 50). Summaries group by `day`, `tool`, `outcome` or `workspace` and return integer `count`, `success`, `error` and `avg_duration_ms` on every adapter. Same-millisecond rows have no defined relative order.

`createAdmin(store, { actor })` from `@gorihq/storage/admin` wraps the management methods and records an audit event (`workspace.create`, `api_key.create`, `api_key.revoke`, `credential.set`, `credential.delete`, `credential.rotate`) after each succeeds. Events never contain secrets or tokens.

## Provider credentials

Pass a key ring when creating a store: `openSqliteStore(path, { keyRing })`, `createPostgresStore(pool, { keyRing })`, `createD1Store(db, { keyRing })`; `openStore(env)` builds it from `GORI_ENCRYPTION_KEYS` and fails when it is missing. Without a key ring these methods throw `Encryption keys are not configured`.

| Method                                                             | Behavior                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `addProviderCredentials(workspaceId, provider, label, secrets)`    | Encrypts an object of non-empty strings as a new key connection: `{ id, provider, label, key_id, created_at, updated_at }`. A label used by another of the provider's keys in the workspace throws `Label already used`; unknown workspaces reject. |
| `updateProviderCredentials(workspaceId, id, { label?, secrets? })` | Renames and/or replaces the key; the row plus `previous_label`, or `null` when the workspace has no such connection.                                                                                                                                |
| `getProviderCredentials(workspaceId, id)`                          | Decrypted object or `null`. Throws `CredentialUnavailableError` when it cannot be decrypted.                                                                                                                                                        |
| `deleteProviderCredentials(workspaceId, id)`                       | `{ provider, label }` of the removed connection, or `null`.                                                                                                                                                                                         |
| `listProviderCredentials(workspaceId)`                             | `[{ id, provider, label, key_id, created_at, updated_at }]`, never secrets.                                                                                                                                                                         |
| `resolveCredentials(workspaceId, provider, name?)`                 | The key a call uses: `{ secrets }`, `{ error: 'connection_required', connections }`, `{ error: 'connection_not_found' }`, or `null`. Follows the workspace's key source; `name` is a label or id.                                                   |
| `rotateCredentials()`                                              | Re-encrypts rows not under the primary key: `{ rotated, failed: [{ workspace_id, provider, key_id }] }`.                                                                                                                                            |
| `listWorkspaces()`, `listApiKeys(workspaceId)`                     | Metadata only; never hashes.                                                                                                                                                                                                                        |

Adapters supply `run`, `first` and `all` (all rows). The ciphertext is bound to its workspace and provider, so copying it to another workspace's or provider's row makes it undecryptable.

## Webhooks and the background job

`putWebhookSubscription(workspaceId, { url, events, enabled, secret })` creates one subscription per workspace (sealing `secret`, AAD `gori:webhook_subscriptions:v1:<workspace_id>`) or updates it without touching the secret, and returns `{ subscription, created, previous }`; `getWebhookSubscription`, `rotateWebhookSecret`, `getWebhookSecret` (the only read of the unsealed secret, for signing) and `deleteWebhookSubscription` (which also drops pending deliveries) complete it. `enqueueWebhookEvent({ workspaceId, type, payload })` stores an outbox row only when an enabled subscription lists `type` (`webhook.test` needs only a subscription) and returns its `msg_` id or `null`. `claimWebhookDeliveries({ nowIso, untilIso, limit, deliveryId? })` takes due rows with one `UPDATE ... RETURNING` that sets `claimed_until`; `recordWebhookAttempt`, `getWebhookDelivery`, `listWebhookDeliveries` and `pruneWebhookDeliveries(before)` finish the outbox. For the background job: `listExpiredApprovals(nowIso, limit)`, `pruneAllStaleConnections(before)` and `claimDailyRun(name, dueIso, nowIso)`. `markConnection` and `markConnectionAppChanged` return whether they changed the row; `setWorkspaceOAuthApp` and `deleteWorkspaceOAuthApp` also return `expired`, the ids of the connections they moved to `needs_reauth`.

## Security boundary

Store methods are internal building blocks, not public management endpoints. Callers must authorize workspace management before invoking them. `authenticate` returns the stored workspace identity; never accept a client-supplied workspace as proof of ownership. Keys currently grant workspace-wide identity without scopes or expiry; scoped authorization is still pending. OAuth tokens and user sessions are not stored here yet.

Revocation affects subsequent authentication checks, not requests already admitted. Key tokens use 256 random bits; only SHA-256 digests are persisted. Never log the returned token. `revokeApiKey` deliberately does not reveal whether a key in another workspace exists.

## Verification

`npm test --workspace=@gorihq/storage` runs real SQLite persistence tests and D1 adapter contract tests backed by SQLite. These do not substitute for tests in Cloudflare's runtime.

## PostgreSQL (Node)

PostgreSQL is an optional adapter; `pg` is an optional peer dependency, so SQLite and D1 users do not need it. `@gorihq/server` declares it, so `npm ci` installs it for the Node server and Docker image.

```js
import { openPostgresStore } from '@gorihq/storage/postgres';

const store = await openPostgresStore({
  connectionString: process.env.DATABASE_URL,
});
try {
  const workspace = await store.createWorkspace('My workspace');
  await store.ping();
} finally {
  await store.close();
}
```

The adapter uses parameterized queries and a connection pool. All dialects share the top-level SQL files. Add a same-named file under `migrations/<dialect>/` (for example `migrations/postgres/`) only when that dialect needs different SQL; the loader prefers it over the shared file. Schema changes for all supported dialects must preserve the same store contract. PostgreSQL migration batches use a single transaction with an advisory lock, preventing concurrent application starts from racing. Applied migration checksums are verified on each open. The database user needs schema creation privileges for migrations; use a dedicated database and set up backups independently.

For live integration testing, install the driver and set `GORI_TEST_POSTGRES_URL` to a dedicated test database before `npm test --workspace=@gorihq/storage`. The test creates a uniquely named schema and drops it afterward; it needs permission to create schemas. Without this variable the live test is skipped. Adapter binding and migration rollback tests run without a database. The PostgreSQL adapter is currently supported in Node/Docker; Cloudflare continues to use D1.
