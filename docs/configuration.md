# Configuration reference

Which integrations run, and who may use them, comes from the startup config file `gori.config.js` (below). Everything else is read from environment variables. The Node app (`apps/server`) reads `process.env`; root `npm run dev` and `npm start` load `.env` first. The Cloudflare Worker reads Wrangler secrets and bindings. Docker Compose maps `.env` to container variables in `compose.yaml`. Start from `.env.example` and never commit `.env`.

## Startup config (`gori.config.js`)

`gori.config.js` at the repository root lists the integrations a deployment runs and sets each one's access. The default lists Gori's built-in integrations, all public:

```js
import builtIn from '@gorihq/integrations';
import acme from 'gori-integration-acme';   // an integration package from npm
import mine from './integrations/mine.js';  // a local integration

export default {
  defaultAccess: 'public',                  // optional: 'public' (the default) or 'private'
  mcp: 'private',                           // optional: custom MCP servers; defaultAccess when omitted
  integrations: [...builtIn, { integration: acme, access: 'private' }, mine],
};
```

- **Access** is `public` (every workspace and the operator key may use it) or `private` (nobody may, the operator key included). Nothing about access is stored or set on the dashboard; the operator's Integrations page shows it read-only.
- **`defaultAccess`** applies to every entry without its own. An entry is an integration object, or `{ integration, access }` to override it for that one.
- **`mcp`** is the access of custom MCP servers (the built-in `mcp` integration, see [Custom MCP servers](api.md#custom-mcp-servers)); left out, it follows `defaultAccess`.
- **Integrations** follow the contract in [Development](development.md#adding-an-integration). The list is checked at startup, and a bad entry or an unknown key stops the server (or answers 503 on the Worker) with a message naming it.
- **Trust.** An integration runs inside Gori and sees the tokens, inputs and results of its calls, like any npm dependency. List one you have not read as `private` first.

A `public` own-key integration (OpenDART) is usable by every workspace as soon as it is listed, since each brings its own key; OAuth and platform-key integrations still need their OAuth app or platform key on the dashboard. A private integration's calls answer `403 integration_not_enabled` (see [Operations](operations.md#integration-access)).

How each runtime loads it:

- **Node** (`npm start`, `npm run dev`, the admin CLI) imports it at startup; restart after a change.
- **Cloudflare Workers.** Wrangler bundles it, and every package it imports, into the Worker on deploy. The Worker cannot load code at runtime, so adding an integration means installing or writing it, listing it, and redeploying.
- **Docker.** The image copies the repository's file to `/app/gori.config.js`. Mount your own file there to replace it, and mount a folder for local integrations beside it, for example `-v ./gori.config.js:/app/gori.config.js:ro -v ./integrations:/app/integrations:ro` with `import mine from './integrations/mine.js'`. A mounted config can import only packages installed in the image (`@gorihq/integrations` is); for an npm integration, build your own image.

## HTTP API

| Variable | Required | Used by | Notes |
| --- | --- | --- | --- |
| `GORI_API_KEY` | Yes | Node, Worker | Operator bearer token for every route except `/health` and `/ready`. Without it protected routes answer 503 `service_not_configured`. At least 32 characters; the server refuses to start otherwise, naming the variable but never its value. Generate with `openssl rand -hex 32`. |
| `GORI_ENCRYPTION_KEYS` | Yes | Node, Worker | Key ring for platform and workspace provider keys: comma-separated `id:base64key` entries (ids of 1–32 letters, digits, `_` or `-`; each key 32 bytes). The first entry encrypts new data; the others only decrypt. Whitespace and trailing commas are ignored. Generate an entry with `npm run admin -- encryption-key generate [id]`. Startup fails without it, and error messages never include key material. |
| `GORI_ADMIN_KEY` | To use integrations | Node, Worker | Enables the admin API (`/v1/admin/*`, see [API](api.md#admin-api)) and the dashboard, where platform keys and OAuth apps are entered. At least 32 characters, different from `GORI_API_KEY`, and not shaped like a workspace key (`gori_` plus 64 hex characters); the server refuses to start otherwise, naming the variable but never its value. Unset or empty keeps the admin API off: every `/v1/admin/*` path answers 404. The admin dashboard at `/admin/` is served exactly when the admin API is on (there is no separate setting). Generate with `openssl rand -hex 32`. |
| `GORI_DEFAULT_MONTHLY_CALLS` | No | Node, Worker (with storage) | Default monthly allowance of successful tool calls per workspace: an integer from 0 to 2 147 483 647. Unset or empty means no limit. A workspace's own limit overrides it (see [Free tier and quotas](operations.md#free-tier-and-quotas)); the operator key is never limited. Invalid values stop the server at startup. |
| `GORI_RATE_LIMITS` | No | Node, Worker (with storage) | Per-minute limit on each workspace's tool calls to each provider, as comma-separated `provider:limit` (providers `dart`, `gmail`, `instagram`, `kakao`, `kakao_search`, `naver`, `youtube`; `kakao` and `naver` limit the Kakao and Naver Login account tools, the search tool is `kakao_search`; `google`, Gmail's name before migration 0022, is still accepted and means `gmail`; `naver_search`, removed with its tool, is accepted and ignored; integers from 0 to 2 147 483 647), for example `kakao_search:30,gmail:20`. Unlisted providers get **60**; `0` turns a provider's limit off. An unknown provider or bad number stops startup with a message naming the variable, never its value. See [Rate limits](operations.md#rate-limits). |
| `GORI_APPROVAL_DEFAULT` | No | Node, Worker | `required` or `none` (for example `GORI_APPROVAL_DEFAULT=required`). The approval setting for built-in write tools that a workspace has not set. Order: the workspace's setting for the tool, the workspace's default for all tools, `GORI_APPROVAL_DEFAULT`, the tool's own default, else `required`. Reads and custom MCP tools never need approval. Unset or empty follows each tool's own default; any other value fails startup. A write that needs approval on a tool that cannot be approved is refused with `409 connection_not_approvable`. |
| `GORI_RETENTION_DAYS` | No | Worker (with storage) | Days to keep execution records and audit events: a whole number from 1 to 36500. Unset or empty (the default) keeps them forever. When set, the background job deletes older ones once a day, on Node and on the Worker (see [Operations](operations.md#background-job)); `usage prune` and `audit prune` still prune by hand. Invalid values stop the server, or make the Worker answer 503. |
| `GORI_PLATFORM_NAME` | No | Node, Worker | The name the admin dashboard shows in its sidebar and browser tab, for a deployment under its own name (for example `Acme Cloud`). Defaults to `Gori`. At most 40 characters, no control characters; an invalid value fails startup, naming the variable but not the value. The dashboard reads it from `/admin/config.json`, which needs no sign-in and holds nothing secret (besides the name, the installed integrations' names, kinds and key fields, and any plugin screens). To change the icon too, replace `apps/dashboard/public/favicon.svg`. |
| `GORI_PUBLIC_URL` | For OAuth connections, DCR OAuth custom MCP servers and write approvals | Node, Worker | The public origin of this deployment, for example `https://gori.example` (http or https, no path, query or credentials). The OAuth redirect URI to register with a provider is `<GORI_PUBLIC_URL>/v1/oauth/callback`, and a flow started from a dashboard returns the browser to that integration's page in it (`<GORI_PUBLIC_URL>/admin/` or `/dashboard/`) (flows started with a workspace key end on a plain result page and need no dashboard). Unset, OAuth flows answer `oauth_not_configured`. It also switches on the member dashboard: sign-in and invite links are built from it, and the session cookie is `Secure` when it is https (see below). An invalid value fails startup, naming the variable but not the value. Provider client IDs and secrets are not environment variables: an admin sets them in the dashboard. Also required for write approvals: without it a write that needs approval is refused with `409 connection_not_approvable`. |
| `GORI_ENV` | No | Node, Worker | `production` (the default) or `development`; anything else fails startup. In development with no email provider, sign-in codes and invite links are written to the log (see [Members](operations.md#members-and-sign-in)); production never logs them. |
| `GORI_EMAIL_PROVIDER` | No | Node, Worker | `resend` or `mailpit`: how member sign-in codes and invite links are emailed. Unset sends nothing. Any other value fails startup, as does a missing `GORI_EMAIL_FROM` (or `RESEND_API_KEY` with `resend`), naming the variable but never its value. |
| `GORI_EMAIL_FROM` | With a provider | Node, Worker | The sender: a bare address (`gori@example.com`) or a name and address (`Gori <gori@example.com>`). Anything else, including a control character, fails startup when a provider is set. |
| `RESEND_API_KEY` | With `resend` | Node, Worker | Resend API key, for example `re_placeholder`. Keep it a secret; it is never logged. |
| `GORI_MAILPIT_URL` | No | Node, Worker | Mailpit's address for `mailpit`, default `http://localhost:8025`. Compose sets `http://mailpit:8025` for the gori service. Development only. |
| `GORI_MCP_ALLOWED_ORIGINS` | No | Node, Worker | Comma-separated origins (for example `https://app.example.com`; case and a trailing slash are ignored) that may call `/mcp` from a browser. Empty or unset: requests with any `Origin` header are refused with 403; agents and IDEs send none and are always accepted. |
| `GORI_ACTOR` | No | Node CLI | Name recorded as the actor of admin actions in the audit log when `--actor` is not passed. Defaults to `cli:<operating system user>`. |
| `PORT` | No | Node | Listen port, default `3000`. Compose publishes it on `127.0.0.1` only. |

## Member dashboard

`/dashboard/` and `/v1/dashboard/*` exist only when storage and `GORI_PUBLIC_URL` are set, on Node and on the Worker. They do not need `GORI_ADMIN_KEY`: a deployment can serve members without the operator dashboard, and the reverse. Without both, every `/dashboard` and `/v1/dashboard` path answers 404 `not_found`. Sign-in codes and invite links reach people only through an email provider (`GORI_EMAIL_PROVIDER`); without one, the operator reads codes from the admin API, and `GORI_ENV=development` logs them (see [Operations](operations.md#members-and-sign-in)).

## Providers

Provider keys are never environment variables. An admin enters them on the dashboard's **Integrations** page (platform keys) or a workspace's Integrations tab, on each integration's page (a workspace's own keys, any number per provider, each a labelled connection that tools pick with `connection`; see [Key connections](api.md#key-connections)). Which integrations a workspace may use is set in [`gori.config.js`](#startup-config-goriconfigjs). The server ignores `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET`, `KAKAO_REST_API_KEY` and `OPENDART_API_KEY`, and logs `env_credentials_ignored` with the names (never the values) while any is set.

| Integration | Tools | Key |
| --- | --- | --- |
| Kakao Search | `kakao_search.search_places`, `kakao_search.search_address` | REST API key (`restApiKey`) of a Kakao application with the Local API enabled. Platform key or the workspace's own. |
| OpenDART | `dart.list_disclosures`, `dart.get_company`, and the report and holdings tools (`dart.get_financial_accounts`, `dart.get_financial_statements`, `dart.get_financial_ratios`, `dart.get_dividends`, `dart.get_executives`, `dart.get_employees`, `dart.get_largest_shareholders`, `dart.get_capital_changes`, `dart.get_treasury_stock`, `dart.get_major_holdings`, `dart.get_insider_holdings`) | The 40-character key (`apiKey`) from [opendart.fss.or.kr](https://opendart.fss.or.kr), one per member. OpenDART's terms forbid letting third parties use a key, so there is no platform key: each workspace enters its own. |
| Google | `gmail.search_messages`, `gmail.get_message`, `gmail.list_labels`, and the write tools `gmail.send_email`, `gmail.forward_message`, `gmail.create_draft`, `gmail.send_draft`, `gmail.delete_draft`, `gmail.modify_labels`, `gmail.trash_message` | The platform's OAuth app (client ID and secret), set on the Google integration page; workspaces connect accounts. The scopes ticked on the Google app are the limit; each Gmail connection chooses its own within it (default: all the app allows), and a connection adds one by reconnecting: `gmail.readonly` (restricted), `gmail.send` (sensitive), `gmail.compose` and `gmail.modify` (restricted: on a shared app Google requires verification plus a security assessment), `gmail.labels` (non-sensitive). A tool on a connection without its scope answers `409 connection_scope_missing`; `gmail.forward_message` needs both `gmail.send` and `gmail.readonly`. |
| YouTube | `youtube.*` (nine read tools, `youtube.list_comment_threads`, and the write tools `youtube.create_playlist`, `youtube.update_playlist`, `youtube.delete_playlist`, `youtube.add_playlist_item`, `youtube.delete_playlist_item`, `youtube.update_video`, `youtube.delete_video`, `youtube.rate_video`, `youtube.post_comment`, `youtube.reply_to_comment`, `youtube.delete_comment`, `youtube.moderate_comment`) | The Google app and accounts, connected to YouTube separately from Gmail: tick the `youtube.readonly` scope for the read tools and `youtube.force-ssl` (sensitive) for the write tools and comment reads on the Google app (the limit; each YouTube connection chooses within it, and adds a scope by reconnecting). Its own switch and `youtube` rate limit; YouTube's daily quota (10,000 units per app, 100 per search, 50 per write) is shared by every workspace on the Gori app, so use the workspace's own Google app for write-heavy use. A quota refusal is `429 provider_rate_limited`. |
| Kakao | `kakao.get_profile`, `kakao.list_calendars`, `kakao.list_calendar_events`, `kakao.list_friends`, and the write tools `kakao.send_to_me`, `kakao.send_to_friends`, `kakao.create_calendar_event`, `kakao.update_calendar_event`, `kakao.delete_calendar_event` | Kakao Login. The platform's Kakao app (REST API key as the client ID, and its client secret), set on the Kakao integration page; workspaces connect Kakao accounts. Consent items: `profile_nickname` (always), `profile_image`, `talk_calendar` (the calendar tools), `talk_message` (the message tools) and `friends` (`kakao.list_friends`, and with `talk_message` `kakao.send_to_friends`); the last three are restricted until Kakao reviews the app. Its own `kakao` rate limit. Step by step: [Setting up Kakao](operations.md#setting-up-kakao). |
| Naver | `naver.get_profile`, and the write tool `naver.create_calendar_event` | Naver Login. The platform's Naver app (client ID and secret), set on the Naver integration page; workspaces connect Naver accounts. No scopes: the profile items are chosen in the Naver Developers console, and the Calendar API must be enabled on the Naver app for the calendar tool. Its own `naver` rate limit. Step by step: [Setting up Naver](operations.md#setting-up-naver). |
| Instagram | `instagram.*` (thirteen read and write tools) | The platform's Meta app (Instagram App ID and secret, from the Instagram product of a Business-type Meta app using Instagram Login), set on the Instagram integration page; workspaces connect Business or Creator accounts. Permissions: `instagram_business_basic` (always), `instagram_business_manage_comments`, `instagram_business_manage_insights`, `instagram_business_content_publish` (publishing; needs Meta app review). Its own `instagram` rate limit; Meta's own limits are per app and account. Step by step: [Setting up Instagram](operations.md#setting-up-instagram). |

## Storage (Node)

| Variable | Required | Notes |
| --- | --- | --- |
| `GORI_STORAGE` | Yes | `sqlite` or `postgres`. Unset or any other value fails startup (`GORI_STORAGE is required (sqlite or postgres)`). |
| `GORI_SQLITE_PATH` | With `sqlite` | Database file path. The parent directory must exist and be writable. WAL mode creates `-wal` and `-shm` siblings. |
| `DATABASE_URL` | No | PostgreSQL connection string, for example `postgresql://user:password@host:5432/gori`. Takes precedence over `PG*`. |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSLMODE` | No | Standard libpq variables read by the `pg` driver when `DATABASE_URL` is unset. Compose sets these. |

The pool uses a 10 second connection timeout and at most 10 connections. The database user needs privileges to create tables for migrations. For remote databases configure verified TLS as your provider requires.

## Docker Compose only

| Variable | Required | Notes |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Yes | Password for the bundled PostgreSQL service and the app's `PGPASSWORD`. Compose refuses to start when it is empty; `.env.example` leaves it empty on purpose. |

## Cloudflare Workers

Set `GORI_API_KEY`, `GORI_ENCRYPTION_KEYS`, `GORI_ADMIN_KEY`, `RESEND_API_KEY` and, for OAuth and the member dashboard, `GORI_PUBLIC_URL` with `npx wrangler secret put` (`GORI_ENV`, `GORI_EMAIL_PROVIDER`, `GORI_EMAIL_FROM`, `GORI_DEFAULT_MONTHLY_CALLS`, `GORI_RATE_LIMITS`, `GORI_RETENTION_DAYS` and `GORI_MCP_ALLOWED_ORIGINS` may be plain `vars`). For local development put them in an ignored `.dev.vars` file.

Storage is the D1 binding `DB` in `wrangler.jsonc`, with `migrations_dir` pointing at `packages/storage/migrations`; replace the placeholder `database_id` with your own. The binding and `GORI_ENCRYPTION_KEYS` are required: without either, every request answers 503 `service_not_configured` and the log names what is missing. The dashboard comes from the `ASSETS` binding (`apps/dashboard/public`) and is served when `GORI_ADMIN_KEY` is set (the member dashboard, from the same assets, when `GORI_PUBLIC_URL` is set). The Worker checks its configuration on the first request in each isolate; if anything is invalid, every request answers 503 `service_not_configured` and the log names the variable, never its value. `GORI_STORAGE`, `GORI_SQLITE_PATH`, the PostgreSQL variables and `PORT` do not apply to the Worker.

## Tests

| Variable | Notes |
| --- | --- |
| `GORI_TEST_POSTGRES_URL` | Connection string of a disposable PostgreSQL database. When set, the storage suite runs the live PostgreSQL test in a uniquely named schema that it drops afterwards. Unset skips it. |

## Build-time

`NODE_ENV=production` is set in the Dockerfile. The application does not branch on it; development behavior is chosen with `GORI_ENV`.
