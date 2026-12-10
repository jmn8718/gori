# Per-integration connections and connection-level permissions

Status: draft, 2026-12-10. Decisions from the 2026-12-10 conversation are marked (Decided).

## Intent

Gmail and YouTube share one OAuth provider, `google`. Today the Google app form (the platform app and a workspace's own app) carries a
list of permission checkboxes (OAuth scopes), and every Google connection asks for that whole list and serves both integrations. Two
things are wrong with that:

- **The app form mixes setup with choice.** The scopes there should say what the app is set up for in Google Cloud (APIs and
  consent-screen scopes), and so what connections may ask for. Choosing what a connection gets is the wrong place: whether a connection
  may send mail is a property of that connection, not of the app.
- **A connection crosses integrations.** A person connecting from the Gmail page gets a connection that YouTube tools use too, and the
  Gmail page shows YouTube permissions (and the reverse).

After this change:

- The Google app form defines the app (client ID, secret, redirect URI) and the permissions it is set up for in Google Cloud, which is
  a limit, not a choice for connections. It tells the admin how to configure Google Cloud, linking to the setup docs.
- A connection belongs to one integration (`gmail` or `youtube`). Its permissions are chosen on the connection, from that integration's
  permissions only, and can be changed later.

## Goals

- A connection is owned by exactly one integration; tool calls of an integration only use that integration's connections.
- Permissions are chosen per connection, from the integration's permissions that the connection's app allows. Default: all of those.
- The dashboard shows, for a connection, only its integration's permissions, and lets a person change them.
- The OAuth app form (platform and workspace own app) keeps its permission list as the app's limit ("set up for"), defaulting to every
  allowed permission, and adds setup guidance and a docs link.
- The same model applies to every OAuth provider, so single-integration providers (Instagram, Kakao, Naver) keep working unchanged in
  behaviour.

## Non-goals

- Changing which OAuth app a connection uses (platform vs workspace own app, `oauth_app`), token refresh, or approvals sign-in.
- Hiding tools from `GET /v1/tools` / MCP `tools/list` based on a connection's permissions. A call with a connection lacking the tool's
  permission keeps failing with `409 connection_scope_missing`, as today. (My call: tool lists are per user, not per connection, and a
  user can hold several connections.)
- Custom MCP servers' connections (`mcp:<server id>`): their scopes come from the server's OAuth discovery and are not user-chosen. They
  get an integration value (below) but no picker.
- Incremental authorization across integrations (one grant serving both).
- Changing the plugin interface. Connection limits (`admit({ kind: 'connection' })` in `packages/core/src/plugins.js`) keep their shape
  and count connections, so one Google account connected to Gmail and YouTube counts twice. (Decided.) Existing users reconnecting
  YouTube after the upgrade can hit `connection_limit_reached`; the release notes say so.

## Anti-goals

- Existing saved tokens must keep decrypting. Connection tokens are sealed with `gori:oauth_connections:v1:<workspace>:<id>`
  (`connectionAad` in `packages/storage/src/index.js`): any table rebuild must keep each connection's `id`, and tokens must not be
  copied into new rows. (App secrets are sealed with the provider label, so `oauth_providers` / `workspace_oauth_apps` keep theirs.)
- Removing one integration's connection must not end another integration's access to the same Google account.

## Constraints

- Breaking API changes are accepted (release as `feat!:` per `AGENTS.md`).
- Never edit an applied migration: add `0002_...` in `packages/storage/migrations/`, and pass the shared storage contract tests for
  SQLite, PostgreSQL and D1.
- `packages/core` stays free of Node APIs.
- A Google revoke ends the grant for that client and account everywhere. `oauth/flow.js` already revokes only when no other connection
  uses the account; that check must keep looking across integrations (it is keyed by provider and account, which stays true under the
  chosen approach).

## Approaches

**A. Add `integration` to connections; `provider` stays `google`. (Chosen.)** OAuth apps, refresh, revoke, sealing and the "another
connection uses this account" check keep working by provider. Connection resolution filters by the tool's integration as well as its
scope. Smallest change to the OAuth code.

**B. Make the integration the connection's provider** (`provider = gmail`, resolve the app through the integration's `oauth`). Cleaner
model, but every place that reads provider as "which OAuth app" (apps, refresh, revoke, own-app choice, approval sign-in, the
"another connection uses this account" check) must change. Token sealing would not block it (it binds the connection id, not the
provider). Rejected as the larger change.

**C. One Google connection, permissions grouped per integration in the view.** Keeps one connection per account; contradicts the request
that Gmail and YouTube have separate connections. Rejected.

## Design

### Data

New migration `0002_connection_integration.sql`:

- `oauth_connections` gains `integration TEXT NOT NULL`.
- The unique keys move from `(workspace_id, user_id, provider, label)` and `(workspace_id, user_id, provider, account_ref)` to the same
  with `integration` added, so one Google account can have a Gmail connection and a YouTube connection. SQLite and D1 cannot alter
  constraints: rebuild the table (create new, copy, drop, rename, recreate indexes) in a way PostgreSQL also accepts, or however the
  existing migration loader handles dialect differences (builder: check `packages/storage/src/migrations.js`).
- `oauth_states` gains `integration TEXT` and `scopes TEXT` (the integration the flow was started for, and the scopes it asked the
  provider for), carried through to the connection on callback. The callback builds the request and the fallback from these, not from
  the app: when a token response carries no `scope` (Naver; Instagram without `permissions`), the connection saves the state's
  `scopes`. States in flight during the upgrade (at most 10 minutes old) may fail; acceptable. (My call, from the builder check.)
- The `scopes` columns on `oauth_providers` and `workspace_oauth_apps` stay and keep their meaning: the permissions the app is set up
  for, now used as a limit (below). No change to those tables.

Backfill of existing connections, in SQL (my call; the migration cannot read `gori.config.js` or plugins, so it does not try to):

- Provider `google`: `gmail` if `scopes` contains any `gmail.*` scope; else `youtube` if it contains any `youtube` scope; else `gmail`.
  A connection that holds both keeps all its scopes and becomes `gmail`; the release notes say to connect YouTube separately. Tokens are
  not copied.
- Provider `mcp:<server id>`: `mcp` (the integration custom MCP tools belong to; `tool.provider` is `mcp`).
- Every other provider: `integration` = the provider id. That is right for Instagram, Kakao and Naver (one integration each, same id).
- A connection whose `integration` matches no installed integration (a YouTube-only deployment's old Google connections, or an outside
  integration whose id differs from its provider) is simply never chosen for a tool call; the person reconnects it from the integration's
  page. The release notes say so. Accepted cost of the breaking change.

### An integration's permissions

An integration's permissions are the union of its tools' `scope` values (a tool's scope may be a string or an array), plus the
provider's base scopes (`openid`, `email` for Google), which are always requested and never shown as choices. Derived from the catalog in
`packages/core/src/catalog.js`; no new integration-kit field. For dashboard display, each permission lists the tools it unlocks, from the
same data.

Gmail: `gmail.readonly`, `gmail.send`, `gmail.compose`, `gmail.modify`, `gmail.labels`. YouTube: `youtube.readonly`,
`youtube.force-ssl`.

Saved scopes are clipped to the integration's permissions plus base scopes on every save (callback and PATCH), so a Google response
that reports scopes granted to the same client for another integration never shows Gmail permissions on a YouTube connection. (My call.)

### The app limit

The app's `scopes` (platform app, or the workspace's own app, whichever the connection uses) is a limit. (Decided.) A connection may ask
for a permission only if it is in its integration's permissions **and** in the app's list. The default for a new connection (API without
`scopes`, and the dashboard's pre-ticked boxes) is that intersection. For Instagram, Kakao and Naver (integration = provider) the default
equals the app's list, so their behaviour is unchanged. New apps default to every permission the provider allows (today's form decides the
default; builder: keep or set it to all). Narrowing the app's list later does not touch existing connections (they keep what the provider
granted, as today); it applies to new connects and reconnects.

### Connection resolution

`connections.resolve({ provider, scope, name })` becomes `resolve({ provider, integration, scope, name })` and considers only
connections of that integration. The tool's integration is `tool.provider` in the catalog (the integration id). Labels are unique per
integration, so `connection: "<label>"` on a tool call stays unambiguous.

### API (breaking)

- `POST /v1/connections/start`: `provider` is an integration id with an OAuth provider: `"gmail"`, `"youtube"`, `"instagram"`, `"kakao"`,
  `"naver"`, or `"mcp:<server id>"`. `"google"` is rejected with `400 invalid_input`. Optional `scopes`: a list of that integration's
  permissions; omitted means all of them that the app allows (above). A scope outside the integration's list, or not allowed by the
app, is `400 invalid_input`. With `connection_id`
  (reconnect), `scopes` is what the reconnect asks Google for.
- Connection objects (`GET /v1/connections`, `GET /v1/connections/{id}`, MCP `list_connections`, admin and member dashboard routes) gain
  `integration`. `provider` stays as is (`google`).
- `PATCH /v1/connections/{id}` accepts `scopes`: it may only narrow (a subset of the connection's current `scopes`); Gori stores the
  narrowed list and Google is not contacted. Asking for a scope the connection does not hold is `400 invalid_input`; adding one is done by
  a reconnect (`POST /v1/connections/start` with `connection_id` and `scopes`). Audited (builder: name it like the other connection
  audits).
- Admin and member OAuth app routes (`.../oauth-apps`, platform provider routes) and the admin CLI's `--scopes` keep `scopes`, now
  documented as the app's limit. Their responses gain, per integration that uses the app, that integration's permissions (builder: shape
  it so the app form can group them), so the dashboard needs no Google-specific code.
- Webhook payloads that describe a connection gain `integration` (builder: check `WEBHOOK_EVENTS` payload shapes).

### Dashboard

- **OAuth app form** (`apps/dashboard/public/js/views/providers.js`, platform and workspace own app): the scope checkboxes stay, relabelled
  as what this app is set up for, grouped by integration (Gmail, YouTube), each with the tools it unlocks. Add a short note: "Add these
  permissions to your app's consent screen in Google Cloud and enable the APIs; connections can only ask for what is ticked here", with a
  link to the setup docs (`docs/operations.md#oauth-connections` on GitHub). Same for other providers, with their single integration.
- **Connect account** (from an integration's page, `workspace-integration.js` / `workspace-connections.js`): the connection is created
  for that integration. Before redirecting to Google, show that integration's permissions that the app allows as checkboxes, all
  ticked, each with the tools it unlocks; permissions the app does not allow are not offered (builder: may show them disabled with a
  hint pointing at the app form). The person can untick before continuing. Single-permission integrations may skip the step (builder's call).
- **Existing connection**: an "Edit permissions" action shows the same checkboxes, ticked as the connection holds them. Saving with only
  unticks calls `PATCH` (no Google round trip). Saving with a newly ticked box starts a reconnect for that connection with the full
  ticked list.
- Connection lists show the integration where a page lists more than one integration's connections.
- Copy in `en` and `ko`.

### Docs

`docs/api.md` (start, connection shape, PATCH, OAuth app routes, errors), `docs/operations.md` (OAuth connections: the app's list is a
limit; connections choose within it; the upgrade notes on existing Google connections and connection limits), `docs/configuration.md` if anything there names
app scopes, `README.md` if it does, and the dashboard docs link target must exist.

## Left to the builder

- How the migration expresses the table rebuild for all three adapters.
- Exact audit event names and webhook payload placement, following existing patterns.
- Whether single-permission integrations skip the permission step on connect.
- Layout and wording of the permission picker and the app-form note, following the dashboard's existing components.
