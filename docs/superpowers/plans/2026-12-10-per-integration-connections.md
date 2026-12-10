# Per-integration connections Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each OAuth connection belongs to one integration (`gmail`, `youtube`, …) and carries its own permissions, chosen within the
integration's permissions and the app's limit.

**Architecture:** `oauth_connections` and `oauth_states` gain `integration` (and states gain `scopes`); `provider` stays the OAuth
provider (`google`). Connection resolution filters by the tool's integration. The start API takes an integration id and optional
`scopes`; `PATCH` can narrow a connection's scopes; the dashboard picks permissions per connection and shows the app's list as a limit.

**Tech Stack:** Node 24 ES modules, `node:test`, SQLite / D1 / PostgreSQL via `packages/storage`, vanilla JS dashboard.

**Spec:** `docs/superpowers/specs/2026-12-10-per-integration-connections-design.md`

## Global Constraints

- Breaking change: the PR title and squash commit start with `feat!:`.
- Never edit `0001_initial.sql`; add `packages/storage/migrations/0002_connection_integration.sql` (plus `migrations/postgres/0002_...`
  only if PostgreSQL needs different SQL).
- Storage changes pass the shared contract tests for SQLite and the D1 double; PostgreSQL via `GORI_TEST_POSTGRES_URL` when available.
- A rebuilt `oauth_connections` keeps every row's `id` (tokens are sealed with `gori:oauth_connections:v1:<workspace>:<id>`). No token is
  copied to a new row.
- No Node APIs in `packages/core`. No real provider calls in tests: inject a fake `fetch`.
- `POST /v1/connections/start` with `provider: "google"` is `400 invalid_input`.
- A connection may ask only for scopes in its integration's permissions **and** in its app's `scopes`; the default is that intersection.
- `countAccountCopies` (revoke guard) stays keyed by `provider` + `account_ref`, across integrations.
- Connection limits (`admit({ kind: 'connection' })`) keep their shape; one account on Gmail and YouTube counts twice.
- User-facing copy in `en` and `ko`. Update `docs/` and `README.md` in the same change.

## Review Focus

- One Google account connected to Gmail, then to YouTube: two rows, no unique-constraint error; disconnecting one does not revoke at Google
  (the other still counts as a copy). Test in Task 3.
- An old Google row holding only `youtube.*` scopes migrates to `youtube`; one holding both migrates to `gmail` with scopes intact; a
  Kakao row migrates to `kakao`; an `mcp:<id>` row to `mcp`. Test in Task 1.
- `connection_id` (reconnect) naming a connection of another integration is `400 invalid_input`, not a silent cross-integration
  reconnect. Test in Task 3.
- `PATCH` with a scope the connection does not hold, or with no integration permission left, is `400 invalid_input`. Test in Task 5.
- The same label (`work`) on a Gmail and a YouTube connection is allowed, and a tool call's `connection: "work"` picks the one of the
  tool's integration. Test in Task 4.

---

### Task 1: Migration and store

**Files:**
- Create: `packages/storage/migrations/0002_connection_integration.sql`
- Modify: `packages/storage/src/index.js` (`SUMMARY`, `createOAuthState`, `consumeOAuthState`, `upsertConnection`, `createPendingConnection`,
  `chooseLabel`, `findConnectionByAccount`, `getConnection`), `packages/storage/src/admin.js` (`renameConnection`)
- Test: `packages/storage/test/oauth.test.js` (runs on SQLite and the D1 double), `packages/storage/test/postgres.test.js` if it lists
  migrations or columns

**Interfaces:**
- Produces:
  - Column `oauth_connections.integration TEXT NOT NULL`; unique keys `(workspace_id, user_id, provider, integration, label)` and
    `(workspace_id, user_id, provider, integration, account_ref)`.
  - Columns `oauth_states.integration TEXT`, `oauth_states.scopes TEXT`.
  - `createOAuthState({ …existing, integration, scopes })` (scopes: `string[]`, stored space-joined); `consumeOAuthState` returns
    `{ …existing, integration: string|null, scopes: string[] }`.
  - `createPendingConnection({ …existing, integration })`, `upsertConnection({ …existing, integration })`,
    `chooseLabel({ workspaceId, userId, provider, integration, base })`, `findConnectionByAccount({ workspaceId, userId, provider,
    integration, accountRef })`: every lookup by provider also matches `integration`.
  - `listConnections`, `getConnectionSummary`, `getConnection` rows include `integration`.
  - `narrowConnectionScopes({ workspaceId, connectionId, scopes }) -> boolean` (sets `scopes`, bumps `updated_at`; false when no row).

- [ ] **Step 1: Write the failing tests** in `oauth.test.js`, inside the per-adapter loop:
  - `migration 0002 assigns integrations to existing connections`: open a database with only `0001` applied (builder: use
    `loadMigrations` and apply the first file), insert rows: google with `…/gmail.readonly …/youtube.readonly`, google with only
    `…/youtube.readonly`, google with `openid email`, `kakao`, `mcp:srv1`; apply `0002`; assert integrations `gmail`, `youtube`, `gmail`,
    `kakao`, `mcp`, ids and `scopes` unchanged, and `getConnection` still decrypts the tokens of a row sealed before the migration.
  - `one account can be connected once per integration`: `upsertConnection` the same `accountRef` for `integration: 'gmail'` and
    `'youtube'` → two ids; `countAccountCopies({ provider: 'google', accountRef, exceptId: first })` is `1`.
  - `labels are unique per integration`: `chooseLabel` for gmail and youtube with base `work` both return `work`.
  - `oauth state carries integration and scopes`: round-trip `['openid','email','https://www.googleapis.com/auth/gmail.readonly']`.
  - `narrowConnectionScopes replaces the scopes`.

- [ ] **Step 2: Run** `npm test --workspace=@gorihq/storage` → the new tests FAIL (no column / no method).

- [ ] **Step 3: Write `0002_connection_integration.sql`**: rebuild `oauth_connections` (create `oauth_connections_new` with `0001`'s
  columns plus `integration`, `INSERT … SELECT` every column with the backfill below, `DROP TABLE oauth_connections`, `ALTER TABLE
  oauth_connections_new RENAME TO oauth_connections`); `ALTER TABLE oauth_states ADD COLUMN integration TEXT` and `… scopes TEXT`. No
  table references `oauth_connections` and it has no extra indexes (checked). Backfill:

```sql
CASE
  WHEN provider = 'google' AND scopes LIKE '%/auth/gmail.%' THEN 'gmail'
  WHEN provider = 'google' AND scopes LIKE '%/auth/youtube%' THEN 'youtube'
  WHEN provider = 'google' THEN 'gmail'
  WHEN provider LIKE 'mcp:%' THEN 'mcp'
  ELSE provider
END
```

  If PostgreSQL rejects the shared SQL, add `migrations/postgres/0002_connection_integration.sql` with the same effect.

- [ ] **Step 4: Update the store methods** listed under Interfaces. `upsertConnection`'s `lookup` and `findConnectionByAccount` add
  `AND integration = ?`; `chooseLabel` and `renameConnection`'s label check add it too; `SUMMARY` and `getConnection`'s select add
  `integration`.

- [ ] **Step 5: Run** `npm test --workspace=@gorihq/storage` → all PASS.

- [ ] **Step 6: Commit** `feat(storage)!: store the integration on OAuth connections and states`

### Task 2: Integration permissions helpers

**Files:**
- Modify: `packages/core/src/integrations.js`
- Test: `packages/core/test/catalog-connections.test.js`

**Interfaces:**
- Consumes: `tools` from `catalog.js` (each `{ provider: <integration id>, connection?: { provider, scope? } }`), `baseScopesOf` from
  `oauth/providers.js`.
- Produces:
  - `integrationScopes(id) -> string[]`: sorted union of `[tool.connection.scope].flat()` over the integration's tools; `[]` for `mcp`
    and non-OAuth integrations.
  - `connectableScopes(id, appScopes) -> string[]`: `integrationScopes(id)` filtered to those in `appScopes`.
  - `clipScopes(id, scopes) -> string[]`: keeps `baseScopesOf(oauthProviderOf(id))` and `integrationScopes(id)` members; `mcp` returns
    `scopes` unchanged.
  - `connectionTarget(name) -> { integration, provider } | null`: `'gmail'` → `{ integration: 'gmail', provider: 'google' }`;
    `'kakao'` → `{ kakao, kakao }`; `'mcp:srv1'` → `{ integration: 'mcp', provider: 'mcp:srv1' }`; `'google'` and unknown → `null`.

- [ ] **Step 1: Write the failing tests**: `integrationScopes('gmail')` equals the five `https://www.googleapis.com/auth/gmail.`
  `compose|labels|modify|readonly|send` URLs (sorted); `integrationScopes('youtube')` equals `youtube.force-ssl` and `youtube.readonly`;
  `connectableScopes('gmail', [gmail.readonly, youtube.readonly])` is `[gmail.readonly]`; `clipScopes('youtube', ['openid','email',
  gmail.readonly, youtube.readonly])` is `['openid','email', youtube.readonly]`; the four `connectionTarget` cases above.
- [ ] **Step 2: Run** `npm test --workspace=@gorihq/core -- --test-name-pattern=Scopes` (or the file) → FAIL.
- [ ] **Step 3: Implement** the four functions in `integrations.js`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(core): derive each integration's permissions from its tools`

### Task 3: OAuth flow by integration

**Files:**
- Modify: `packages/core/src/oauth/flow.js` (`startAuthorization`, `completeAuthorization`, `settle`)
- Test: `packages/core/test/oauth-flow.test.js`, `oauth-kakao-naver.test.js`, `oauth-instagram.test.js`, `custom-mcp-oauth.test.js`

**Interfaces:**
- Consumes: Task 1 store signatures; Task 2 `connectionTarget`, `connectableScopes`, `clipScopes`.
- Produces: `startAuthorization({ store, env, workspaceId, provider, scopes, label, source, userId, reconnectId, oauthApp })` where
  `provider` is the caller's name (`gmail`, `youtube`, `instagram`, `kakao`, `naver`, `mcp:<id>`); returns as today. `completeAuthorization`
  outcome gains `integration`.

- [ ] **Step 1: Write the failing tests** (fake `fetch`, existing helpers in `oauth-helpers.js`):
  - `start rejects google`: `provider: 'google'` → `OAuthError` `invalid_input`.
  - `start asks for the integration's permissions the app allows`: app scopes `[gmail.readonly, gmail.send, youtube.readonly]`, start
    `gmail` without `scopes` → authorize URL `scope` is `openid email gmail.readonly gmail.send` (full URLs).
  - `start with scopes outside the app or integration is invalid_input`: `scopes: [youtube.readonly]` on `gmail`; `scopes: [gmail.modify]`
    when the app lacks it.
  - `reconnect of another integration's connection is invalid_input`: `connection_id` of a youtube row with `provider: 'gmail'`.
  - `the callback saves the state's integration and clipped scopes`: token response `scope` includes a youtube scope on a gmail flow →
    saved scopes exclude it; saved `integration` is `gmail`.
  - `without a token scope the connection saves the requested scopes`: Naver (`oauth-kakao-naver.test.js`) saves the state's `scopes`.
  - `connecting the same account to youtube after gmail makes a second connection`, and `disconnecting it does not revoke` (fake fetch
    records no call to the revoke URL).
  - Existing tests that start `provider: 'google'` switch to `'gmail'`.
- [ ] **Step 2: Run** `npm test --workspace=@gorihq/core` → new tests FAIL.
- [ ] **Step 3: Implement** in `startAuthorization`: resolve `connectionTarget(provider)` (null → `invalid_input` listing the accepted
  names); keep the provider-based target selection with `target.provider`; compute `allowed = connectableScopes(integration,
  target.scopes)` for built-ins (custom MCP: `target.scopes`, `scopes` not accepted); validate `scopes` ⊆ `allowed`, default `allowed`;
  request `[...baseScopesOf(provider), ...chosen]`; reconnect check matches `row.integration === integration`; pass `integration` to
  `createPendingConnection` and `integration` + requested scopes to `createOAuthState`. In `completeAuthorization`/`settle`: fall back to
  `row.scopes` instead of `target.scopes`, save `clipScopes(row.integration, scopes)`, pass `row.integration` to every store call that
  takes it. A state with `integration` null (created before the upgrade) fails as `exchange_failed`.
- [ ] **Step 4: Run** `npm test --workspace=@gorihq/core` → PASS.
- [ ] **Step 5: Commit** `feat(core)!: start and complete OAuth connections per integration`

### Task 4: Connection resolution per integration

**Files:**
- Modify: `packages/core/src/connections.js` (`resolve`, `safe`), `packages/core/src/run.js:89`
- Test: `packages/core/test/connections.test.js`, `run.test.js`

**Interfaces:**
- Consumes: rows with `integration` (Task 1).
- Produces: `resolve({ provider, integration, scope, name })`; `safe()` connection objects include `integration`.

- [ ] **Step 1: Write the failing tests**: `resolve only considers the tool's integration` (a gmail and a youtube row for the same account;
  `integration: 'youtube'` with no name picks the youtube row, not `connection_required`); `the same label on two integrations resolves by
  integration` (`name: 'work'`); `safe connections include integration`. `run.test.js`: the resolver receives `integration: tool.provider`.
- [ ] **Step 2: Run** `npm test --workspace=@gorihq/core` → FAIL.
- [ ] **Step 3: Implement**: filter `all` by `connection.provider === provider && connection.integration === integration`; `run.js`
  passes `integration: tool.provider`; add `integration` to `safe`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(core): resolve a tool's connection within its integration`

### Task 5: API surfaces

**Files:**
- Modify: `packages/core/src/app.js` (public `POST /v1/connections/start` at ~line 319, `PATCH /v1/connections/{id}`),
  `packages/core/src/admin/service.js` (`startConnection` ~562, connection PATCH/rename path, OAuth app list responses ~190-260),
  `packages/core/src/admin/http.js`, `packages/core/src/dashboard-api/http.js`, `packages/core/src/mcp.js` (`list_connections`),
  webhook connection payloads (`WEBHOOK_EVENTS` emitters, `emitConnectionEvent`), `packages/core/src/catalog.js` (`integrationInfo`)
- Test: `packages/core/test/app.test.js`, `admin-service.test.js`, `dashboard-workspace.test.js`, `mcp.test.js`, `webhooks.test.js`,
  `admin-oauth.test.js`, `admin-workspace-oauth-apps.test.js`, `integration-access.test.js`

**Interfaces:**
- Consumes: Task 3 `startAuthorization`, Task 1 `narrowConnectionScopes`, Task 2 `integrationScopes`.
- Produces (HTTP):
  - Start body `{ provider: <integration id | mcp:id>, scopes?: string[], label?, connection_id?, oauth_app? }`, same response.
    Access check: the named integration itself must be enabled (`integration_not_enabled` otherwise), no more "any integration using the
    provider".
  - `PATCH …/connections/{id}` accepts `scopes` (with or without `label`): every scope already held, at least one of
    `integrationScopes(integration)` left; else `400 invalid_input`. Saves `clipScopes` of the request plus held base scopes. Audit event
    `connection.scopes.set` with `{ scopes }`, named like the existing connection audits (builder: match `connection.rename`'s pattern).
  - Connection objects everywhere (`GET /v1/connections[/id]`, admin/member routes, MCP `list_connections`, webhook `connection.*`
    payloads) include `integration`.
  - `integrationInfo.integrations[id]` gains `scopes: integrationScopes(id)` (the dashboard groups app permissions and builds the picker
    from it). OAuth app routes keep `scopes` (the app's limit) unchanged.
- [ ] **Step 1: Write the failing tests** for each bullet above: start with `google` → 400; start `youtube` when only gmail is enabled →
  403 `integration_not_enabled`; PATCH narrowing → 200 and narrowed scopes; PATCH widening → 400; PATCH leaving only `openid email` →
  400; connection JSON and webhook payload contain `integration`; `/config.json` (or wherever `integrationInfo` is served) lists
  `scopes` for gmail.
- [ ] **Step 2: Run** `npm test --workspace=@gorihq/core` → FAIL.
- [ ] **Step 3: Implement** the bullets.
- [ ] **Step 4: Run** `npm test --workspace=@gorihq/core` and `npm test --workspace=@gorihq/server` → PASS, after switching
  `provider: 'google'` starts to `'gmail'` in `apps/server/test/admin.test.js` and `apps/server/test/oauth-server.test.js`.
- [ ] **Step 5: Update `docs/api.md`**: start (provider names, `scopes`, `google` rejected), connection shape, PATCH `scopes`, the app
  `scopes` as a limit, error table rows, webhook payload.
- [ ] **Step 6: Commit** `feat(core)!: connection API by integration with per-connection scopes`

### Task 6: Dashboard

**Files:**
- Modify: `apps/dashboard/public/js/views/providers.js` (`appForm`), `workspace-integration.js` (~line 165: filter and start),
  `workspace-connections.js` (`startConnection`, row menu), `apps/dashboard/public/js/locales/en.js`, `ko.js`, `apps/dashboard/public/css/app.css` if needed
- Test: `apps/dashboard/test/providers.test.js`, `workspace-integration.test.js`, `connections.test.js`, `workspace-oauth-apps.test.js`

**Interfaces:**
- Consumes: `integrationInfo.integrations[id].scopes` and `.oauth_provider`; connection `integration`; start body `scopes`; PATCH `scopes`.
- Produces: `openPermissions(ctx, { integration, allowed, held, onSave }) -> dialog` in `workspace-connections.js`, used by connect and
  edit.

- [ ] **Step 1: Write the failing tests**:
  - App form (platform and own app): checkboxes grouped per integration using the app (Gmail, YouTube headings), each row naming the
    tools it unlocks; a note element `[data-hint=app-scopes]` with a link whose `href` ends `docs/operations.md#oauth-connections`; saving
    still sends `scopes`.
  - Gmail integration page lists only connections with `integration: 'gmail'` (a youtube connection of the same account is absent).
  - Any list showing more than one integration's connections (builder: the workspace-wide connections list, if any, in
    `workspace-connections.js`) shows each row's integration name.
  - Connect from Gmail: a dialog with the gmail scopes the app allows, all checked; unchecking `gmail.send` and continuing posts
    `{ provider: 'gmail', scopes: [<the rest>] }`; scopes the app does not allow are not offered.
  - Edit permissions on a connection: only unticks → `PATCH` with the narrowed `scopes`, no start call; ticking a new one → `POST …/start`
    with `connection_id` and the ticked list.
- [ ] **Step 2: Run** `npm test --workspace=@gorihq/dashboard` → FAIL.
- [ ] **Step 3: Implement**; copy in `en` and `ko` (`connections.permissions.*`, `providers.scopes.hint`, …), following the existing key
  style. Permission labels: the tools it unlocks from `/tools` (title), with the scope's short name (`gmail.send`) as secondary text.
- [ ] **Step 4: Run** `npm test --workspace=@gorihq/dashboard` → PASS.
- [ ] **Step 5: Commit** `feat(dashboard): choose permissions per connection; app scopes as a limit`

### Task 7: Docs and full verification

**Files:**
- Modify: `docs/operations.md` (OAuth connections: the app list is a limit; connections choose within it; workspace own app paragraph;
  CLI `--scopes` wording), `docs/configuration.md` and `README.md` only where they describe app permissions or Google connections,
  `docs/agents.md` if it shows a `provider: "google"` start
- Create: nothing

- [ ] **Step 1: Write the upgrade notes** in `docs/operations.md` (and README "Releases"/upgrade section if that is where notes live):
  existing Google connections become Gmail connections unless they held only YouTube permissions; connect YouTube separately; callers of
  `POST /v1/connections/start` send `gmail` or `youtube`; a reconnect can hit a plugin connection limit.
- [ ] **Step 2: Run** `grep -rn "\"provider\": \"google\"\|provider: 'google'" docs README.md apps packages` → no start calls with `google`
  left (provider fields on stored rows and app routes are fine).
- [ ] **Step 3: Run** `npm test` and `npm run check` from the root → all pass. Record the counts for the PR.
- [ ] **Step 4: Commit** `docs: per-integration connections and the upgrade notes`
