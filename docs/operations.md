# Operations

How the Node deployment behaves in production. For the Worker, see [Cloudflare Workers](#cloudflare-workers) at the end.

## Startup sequence

1. `openStore(process.env)` runs before the HTTP server listens. With `GORI_STORAGE` unset the server refuses to start: provider keys and OAuth apps live in storage. If any of `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET`, `KAKAO_REST_API_KEY` or `OPENDART_API_KEY` is still set, it logs one `env_credentials_ignored <names>` line (never values).
2. Opening a store applies pending migrations. SQLite wraps each file in `BEGIN IMMEDIATE`; PostgreSQL wraps the whole batch in one transaction and takes a transaction-scoped advisory lock, so several replicas starting at once apply the schema exactly once.
3. Every applied migration's SHA-256 checksum is compared with the recorded one. A mismatch aborts startup with `Applied migration changed: <file>`.
4. Any storage failure exits the process with `Storage initialization failed (GORI_STORAGE=...)` and the driver error attached as `cause`, so the log shows the real reason: missing driver, refused connection, authentication, or checksum.
5. The server listens on `0.0.0.0:$PORT` and starts the [background job](#background-job).

## Health and readiness

- `/health` is liveness. It never touches storage and needs no credentials.
- `/ready` is readiness. It pings the store and returns 503 `storage_unavailable` while the database is unreachable. Point load balancers and the Compose healthcheck at `/ready`.

Idle pool errors from PostgreSQL are logged as `PostgreSQL idle connection failed: <message>` and do not crash the process. The next request obtains a fresh connection.

## Shutdown

On `SIGINT` or `SIGTERM` the server stops the background job's timer, stops accepting connections, waits for in-flight requests, closes the store, and exits 0. If that takes more than 10 seconds the process exits 1. Give the container at least that long before a kill signal.

## Docker Compose

```sh
docker compose up --build -d     # build the image, start PostgreSQL, then Gori
docker compose logs -f gori      # follow application logs
docker compose down              # stop; the database volume survives
docker compose down -v           # stop and delete the database volume
```

`docker compose --profile dev up` also starts Mailpit, which catches the sign-in and invite emails; read them at `http://127.0.0.1:8025`. It is for development only and not started by a plain `up`.

The stack publishes only `127.0.0.1:${PORT:-3000}`; PostgreSQL has no published port. Put HTTPS termination in front of Gori for remote use. The app waits for the PostgreSQL healthcheck before starting and restarts unless stopped.

## Workspace credentials

Each workspace's provider credentials (Kakao Search, OpenDART) are encrypted at rest with the key ring in `GORI_ENCRYPTION_KEYS`, which is required. Manage them with `npm run admin -- <command>` (or `docker compose exec gori node apps/server/src/admin.js <command>`): `workspace create|list|quota`, `key create|list|revoke`, `credential add|list|delete|rotate` (`credential add <workspaceId> <provider> [--label <name>]` reads the secrets from stdin and adds a key connection, labelled `Default` without `--label`; `credential delete` takes the connection id that `credential list` prints), `oauth provider list|set|delete`, `connection list`, `encryption-key generate`. API key tokens and secrets are shown or read once and never logged.

Rotating the encryption key:

1. `npm run admin -- encryption-key generate k2` and put the new entry **first** in `GORI_ENCRYPTION_KEYS`, keeping the old one.
2. Restart the server, then run `credential rotate`. It re-encrypts workspace credentials, platform keys, OAuth provider apps, workspace OAuth apps, OAuth connections, pending sign-in codes and open invite links, prints `rotated <n>`, and exits 1, naming the kind (and workspace and provider where there is one), for any row that cannot be decrypted.
3. Run `credential list <workspaceId>` for each workspace; when every `key` shows the new id, wait 15 minutes, then remove the old entry. Held writes waiting for approval and sign-ins in progress are not re-encrypted: they stay sealed with the old key until they expire, at most 15 minutes later.

Losing every key that encrypted a row makes those credentials unrecoverable: re-enter them with `credential add`. Requests for such a workspace return 500 `credential_unavailable` and the server logs the workspace id, provider and key id, never secrets.

## Integration access

Who may use each integration (Kakao Search, OpenDART, Gmail, YouTube, Instagram, Kakao, Naver, and Custom MCP for a workspace's own MCP servers) is set in the startup config, [`gori.config.js`](configuration.md#startup-config-goriconfigjs), not on the dashboard:

- **Public** (the default): every workspace may use it, and so may the operator key.
- **Private**: nobody may, the operator key included.

`defaultAccess` sets it for every listed integration, an entry can override it, and `mcp` sets it for custom MCP servers. A change applies when the server restarts (Node and Docker) or on the next deploy (Worker). The dashboard's **Integrations** page shows each integration's access, read-only.

A call to an integration a workspace may not use answers `403 integration_not_enabled` before any quota, rate limit or provider is touched, and is recorded. `GET /v1/tools` and MCP `tools/list` leave those tools out.

**Keys.** Kakao Search can have a platform key, entered on the integration's page and encrypted like workspace credentials. A workspace uses its own key if it has one, otherwise the platform key; on the workspace page an admin can pin it to **Platform** or **Own** instead (a pinned source never falls back to the other: without that key the call answers `403 provider_not_connected`). OpenDART never has a platform key. Google's platform credential is its OAuth app. Custom MCP has no key at all: each server carries its own authentication. The operator key (`GORI_API_KEY`) uses only platform keys, so it cannot call OpenDART. Changes are audited as `integration.key.set`, `integration.key.delete` and `workspace.integration.set`, never with a secret.

## Usage and audit

Every authenticated `POST /v1/tools/<id>/execute` request that reaches the handler is recorded once, including ones rejected for `payload_too_large`, `invalid_json`, `unknown_tool` or `invalid_input` (a tool name outside the catalog is recorded as `unknown`): principal (operator or workspace), workspace and key ids, tool id, outcome, error code, HTTP status, provider attempts, duration, start time, and the client: the request's `User-Agent`, trimmed and cut to 200 characters, or null when none was sent. The client is whatever the caller says it is, kept only to tell clients apart (Claude, Cursor, VS Code and so on): it is never used for authentication. MCP calls record it too: `/mcp` is stateless, so the `clientInfo` an MCP client sends on `initialize` cannot be tied to its later `tools/call` requests, and the `User-Agent` of each call is used instead. Every admin action (workspace create, API key create/revoke, credential set/delete/rotate, quota set) is recorded as an audit event with the actor, a target id and non-secret details.

Every write call that reached a provider also records a `tool.write` audit event (actor `api`, target the execution id) with the tool ID, API key ID, HTTP status, error code, the connection ID when one was used and the app end user's ID from the `Gori-User-Id` header, when one was sent. Replays and calls refused before the provider are not audited. A failure to audit is logged as `audit_record_failed tool=<id>` and changes nothing. No input, output or idempotency key is in the event.

Idempotency keys (`Idempotency-Key`) are stored per workspace, as the key itself with a SHA-256 fingerprint of the tool ID and input, the first call's execution id, status and error code: never the request, the response or the provider's data. They expire after 24 hours and expired ones are deleted when the next key is claimed in that workspace (no separate job), and with the workspace. A replay is recorded as an execution with the error code `idempotent_replay` and is left out of usage summaries (it still appears in activity) and quota.

Never recorded: requests that fail on a storage error before the handler finishes (they return 500), search text, request bodies, provider responses, tokens, secrets, IP addresses, authentication failures, and catalog reads. A recording failure is logged as `usage_record_failed tool=<id>` and never changes the response. Without storage (Node without `GORI_STORAGE`, or the Worker without its `DB` binding) nothing is recorded.

Group usage by client with `--by client` (no client is counted as `unknown`). Query with `npm run admin -- usage|executions|audit` (add `--json` for scripting; see the README for flags). Date-only values such as `2026-11-08` mean UTC midnight.

By default execution rows and audit events are kept forever. Set `GORI_RETENTION_DAYS` and the [background job](#background-job) deletes both once a day (from 03:17 UTC), on Node and on the Worker, once they are older than that many days, logging `retention_pruned executions=<n> audit_events=<n>`; without the variable nothing is deleted. You can also prune by hand with `usage prune --before <date>` (executions) and `audit prune --before <date>` (audit events).

## Background job

One job does Gori's background work. On the Worker it is the cron trigger in `wrangler.jsonc`, every minute (`* * * * *`); on Node a 60-second timer that never keeps the process alive and skips a tick while the previous run is still going. Both call `runBackgroundTasks` in `@gorihq/core/background`. Each run:

1. once a day, at the first run at or after 03:17 UTC (recorded in the `background_runs` table, so a missed minute never skips a day and only one instance runs it): deletes pending and failed connection rows older than 24 hours in every workspace, deletes delivered and failed webhook deliveries older than 7 days, and applies `GORI_RETENTION_DAYS` when it is set. The day is claimed before this work, and each of these is separate: one that fails is logged as `background_task_failed task=daily.<name> error=<name>`, the others still run, and the failed one runs again the next day;
2. sends due [webhook](api.md#webhooks) deliveries, up to 20 (each row is claimed with a compare-and-set, so several Node replicas or Worker invocations sharing one database never send it twice);
3. settles up to 50 pending approvals past their expiry as `expired` (audited as `approval.expired`, actor `system`, and sent as the `approval.expired` event);
4. polls the due [triggers](#triggers), within 25 provider requests.

A failing task is logged as `background_task_failed task=<name> error=<name>` and the others still run. Nothing else is logged unless retention deleted rows. The webhook tables and `background_runs` hold this state.

## Webhooks

Each workspace can have one signed webhook (see [api.md](api.md#webhooks)). Audit actions: `webhook.set` (details `{ host, events, enabled, created }`, the URL's host only), `webhook.rotate` and `webhook.delete`; never the secret. Admin actions `webhook.read`, `webhook.set`, `webhook.delete`, `webhook.rotate` and `webhook.test` are available to admins and members of the workspace. Without `GORI_ENCRYPTION_KEYS` a webhook cannot be saved (`409 credentials_not_configured`), as for credentials. Receivers see `user-agent: Gori-Webhooks`; on a self-hosted deployment keep Gori's outbound network away from internal services, because hostnames are not resolved before sending.

## Triggers

A trigger watches a provider and sends each new item as a `trigger.fired` [webhook event](api.md#events). Triggers poll; there are no provider push subscriptions. The first one is `dart.new_disclosures`: new OpenDART filings by up to 10 companies (`config: { "corp_codes": ["00126380"] }`), on the workspace's own OpenDART key.

- **Instances.** A trigger instance belongs to a workspace and the end user it serves, and is bound to one saved key or OAuth connection. It polls every `interval_minutes` (5 to 1440). Instances live in the `trigger_instances` table.
- **Baseline.** An instance's first poll records where the provider is and sends nothing, so it never sends a backlog. Enabling a disabled instance takes a new baseline.
- **State.** Only the trigger's cursor is stored (for `dart.new_disclosures`, the newest `rcept_no` seen). No provider response is stored, logged or sent; a failed poll records a stable code in `last_error_code` and retries at the next interval without moving the cursor. The same holds when an event cannot be added to the webhook outbox (`webhook_enqueue_failed`): the next poll sends the items again, so a receiver may see an item twice and should dedupe on the provider's id. A poll that fails inside Gori (for example the instance's key cannot be decrypted) records `internal_error`, is logged as `trigger_instance_failed trigger=<id> error=<name>` and also waits for its next interval; the other instances are still polled.
- **Disabling.** At each poll the instance's key or connection is checked. When it is gone or expired, or the integration is no longer available to the workspace, the instance is disabled with a reason and a `trigger.disabled` event is sent once.
- **Limits.** One background run spends at most 25 provider requests on triggers (a `dart.new_disclosures` instance costs one per company), oldest due first, so with the webhook sends it stays within the Workers free plan's 50 per run; instances past that wait for a later run. Two replicas sharing a database never poll the same instance twice (each is claimed with a compare-and-set).

Apps create and manage an end user's instances through [`/v1/triggers`](api.md#triggers); admins and members see every instance of a workspace on its **Triggers** tab in the dashboard and turn them off or on there, or through the admin and member APIs. Audit actions: `trigger.create` and `trigger.delete` (actor `api`), `trigger.enable` and `trigger.disable` (the caller); an automatic disable is not audited, it sends `trigger.disabled`. Triggers are internal to Gori's built-in integrations for now: they are not part of the integration contract, and an outside integration that declares them is refused at startup.

## Write approvals

A built-in write tool whose approval setting is `required` is held until the owner of the connected account approves it; every built-in write defaults to `none`, so nothing is held until a setting below says so (design: [architecture](architecture.md#write-approvals), API: [api.md](api.md#get-v1approvalsid)). It needs `GORI_PUBLIC_URL`; without it such a write is refused with `409 connection_not_approvable`.

- **Policy switch.** On a workspace's page (and `PUT /v1/admin/workspaces/{id}/tool-policies/{toolId}`) each built-in write tool is `required` or `none`, or follows the default. `none` runs the write at once, as for any write. Changing it is audited as `approval_policy.set`.
- **Workspace default.** Settings (and `PUT /v1/admin/workspaces/{id}/approval-default`, body `{ "approval": "required" | "none" | null }`) sets one default for every write tool without a setting of its own, stored as the `*` policy. `null` removes it. It is audited as `approval_policy.set` with `tool_id` `*`. Order: the tool's setting, the workspace default, `GORI_APPROVAL_DEFAULT` (`required` or `none`, instance-wide; see [configuration](configuration.md)), the tool's own default, else `required`.
- **Approval sign-in.** Each connection has `restricted` (default: every approval forces a fresh provider login) or `quick` (the provider's existing session may approve). Warning: with `quick`, anyone using the owner's signed-in browser can approve without entering the password again; use it only where that is acceptable. Changes are audited as `connection.approval_signin.set`. Instagram forces re-login like Kakao and Naver. Google cannot: its approvals always ask the person to pick the account (`prompt=select_account`, the account must match), so `restricted` is not available on Google and the dashboard shows a note instead of the switch.
- **Verify sign-in.** Approving signs the owner in at the provider with the connection's own OAuth app, base scopes only, and creates no connection. It returns to the same redirect URI as connecting an account (`<GORI_PUBLIC_URL>/v1/oauth/callback`), so nothing new needs registering with the provider.
- **Audit actions.** `approval.requested` (actor `api`), `approval.approved`, `approval.denied` and `approval.verify_failed` (actor `link`, with `reason` `browser_mismatch` when the sign-in came from another browser than the review page), `approval.expired` (actor `system`). Details hold ids, tool id and status only, never input or tokens.
- **Writes on saved keys.** A write tool that runs on a workspace's saved provider key (or the platform key) is approved by a workspace member, not an account owner. Pending ones are listed on the member dashboard's **Approvals** section, each with the exact input, and any member of the workspace can approve or deny. When email is configured, every member of the workspace is emailed the tool's id and the link to that page as soon as the write is held (in English and Korean, never the input), but only when no older member approval is still waiting in that workspace: several writes held in a row give one email, and the Approvals section lists them all; a failure to send is logged as `approval_email_failed` or `email_failed` and never changes the call's answer. An account owner's review link is never emailed: the app that asked passes it on. Approving runs the write at once. The operator dashboard and the admin key cannot see or decide them. The policy switch for such a tool reads "Ask a workspace member before running". Decisions are audited as `approval.approved` and `approval.denied` with the member as actor and `decided_by`.
- **Admin actions.** `workspace.approval_policy.read`, `workspace.approval_policy.set` and `connection.approval_signin.set`, available to admins and members; `workspace.approval.read` and `workspace.approval.decide` (member approvals), available to signed-in members only.
- **Retention and storage.** Approvals live in the `approvals` table (`account_ref` is empty for member approvals; `approver` and `decided_by` say who decides and who did). A held call's input is stored encrypted and erased once the approval settles; the row (ids and outcome) is deleted 24 hours later, when the workspace next holds a write.
- **Manual check.** The forced re-login and the "continue" page have not been tried against live Kakao or Naver. Do one real approval on your deployment before relying on it.

## Admin API

`GORI_ADMIN_KEY` turns on `/v1/admin/*` (see the [API](api.md#admin-api)). Treat it like a root credential: it can create keys and replace provider credentials. It is separate from `GORI_API_KEY` so a leaked agent key cannot manage the platform. Rotating it means setting a new value (at least 32 characters) and restarting; there is no overlap period, so update the dashboard and scripts together. Unset it to switch the admin API off.

Give each agent its own key with only the tools it needs (`scope`) and an expiry, so a leaked key reaches less and stops working on its own. Create keys in the dashboard (Tools and Expires in the create form), the admin API or `npm run admin -- key create <workspace> <name> --scope 'gmail.*' --expires 2027-06-01`. Scope and expiry cannot be changed later; replace the key instead.

The admin API has no rate limiting and no CORS. Put HTTPS and, for internet-facing deployments, request limiting or an IP allow-list in front of it, and serve any browser dashboard from the same origin. Admin actions are audited with the actor `admin-key`.

## Free tier and quotas

To cap what a workspace can do for free, set `GORI_DEFAULT_MONTHLY_CALLS` (for example `1000`): every workspace then gets that many successful tool calls per UTC month, and further calls get `quota_exceeded` (429) until the month rolls over. When a workspace starts paying, raise its own limit in the dashboard (workspace page, "Set limit"), with `admin workspace quota <workspaceId> --set <n>`, or through `PUT /v1/admin/workspaces/{id}/quota`; `--clear` returns it to the default. Each change is audited (`quota.set`). Usage is counted only while a limit applies. Gori does no billing: you decide the numbers and when to raise them.

## Rate limits

Each workspace's tool calls to each provider are limited per UTC minute across all its keys, so a leaked key or a looping agent cannot burn through the workspace's own provider allowance. The default is 60 calls a minute per provider; change it for every workspace with `GORI_RATE_LIMITS` (for example `kakao_search:60,gmail:20`; `naver` and `kakao` limit the Naver and Kakao Login account tools, and `0` turns a provider's limit off). Every attempted call counts, including ones the provider fails, and units are never given back. A refused call answers 429 `rate_limited` with `Retry-After`, shows in executions, and does not use the monthly quota. The operator key and the admin API are not limited. The counter is one database row per workspace and provider, exact across Node processes and Worker isolates. The workspace page in the dashboard shows each limit and this minute's use.

## OAuth connections

OAuth connections let a workspace connect accounts (Google for Gmail and YouTube tools, Instagram for Instagram tools, Kakao and Naver for account tools, reads and approved writes) and let agents use them. It needs storage, `GORI_ENCRYPTION_KEYS` and `GORI_PUBLIC_URL`, on Node and on the Worker alike.

1. Set `GORI_PUBLIC_URL` to the address people reach the dashboard on (for example `https://gori.example`) and restart.
2. In the provider's console, create the OAuth client and add the redirect URI shown on the dashboard's Google **Integration** page (`<GORI_PUBLIC_URL>/v1/oauth/callback`). For Google, in one Google Cloud project:
   - **Enable the APIs** under APIs & Services → Library: **Gmail API** for the Gmail tools, **YouTube Data API v3** for the YouTube tools. A tool whose API is off fails with `502 provider_error`.
   - **Consent screen**: set it up, then under Data Access add the scopes you will tick in Gori: `.../auth/gmail.readonly` and `.../auth/youtube.readonly`, plus `.../auth/gmail.send`, `.../auth/gmail.compose`, `.../auth/gmail.modify` and `.../auth/gmail.labels` for the Gmail write tools and `.../auth/youtube.force-ssl` for the YouTube write tools and comment reads.
   - **Client**: an OAuth client of type "Web application" with the redirect URI above.
   - **Who can connect**: for an External app, while it is in testing mode, only the accounts listed as test users can connect, and Google expires their grants after 7 days, so those connections show "Needs reconnecting" weekly. For anyone else, publish the app and have Google verify it: `youtube.readonly` and `youtube.force-ssl` (the YouTube write tools and comment reads) are sensitive scopes (app verification), `gmail.readonly` a restricted one (verification plus a security assessment). The Gmail write tools add `gmail.send` (sensitive), `gmail.compose` and `gmail.modify` (restricted, same assessment) and `gmail.labels` (non-sensitive); tick only what you use. An Internal app (one Google Workspace organization) has none of these limits and needs no verification.
   - **YouTube quota**: 10,000 units a day per Cloud project, shared by every workspace that connects through this app (a search costs 100 units, each write 50, most other calls 1 to 3; a refusal for quota is `429 provider_rate_limited`). See it under the YouTube Data API v3's Quotas tab; limit calls per workspace with `GORI_RATE_LIMITS=youtube:<n>` (see [configuration](configuration.md)), or let a workspace use its own app and quota (below).

   **Instagram.** Set up a Meta app as described in [Setting up Instagram](#setting-up-instagram).

   **Kakao and Naver.** Register an app as described in [Setting up Kakao](#setting-up-kakao) and [Setting up Naver](#setting-up-naver).

3. On that page (or `npm run admin -- oauth provider set google --client-id <id> --scopes https://www.googleapis.com/auth/gmail.readonly,https://www.googleapis.com/auth/youtube.readonly`, with the secret on stdin or at a hidden prompt), enter the client ID and secret and choose the permissions the app is set up for, grouped by integration (Gmail, YouTube). This list is the limit of what connections may ask for: each connection then chooses its own permissions within it (step 4), and a permission left off here cannot be asked for by any connection made through this app. `--scopes` sets the same list from the CLI (without it, a new app allows only the base `openid` and `email`, so no connection could be made; on a later save, leaving it out keeps the stored list). Workspaces can use Gmail and YouTube while they are public in `gori.config.js` (the default; see [Integration access](#integration-access)). YouTube uses Google's app and accounts: it has no app of its own. Narrowing the list later does not change existing connections (they keep what Google granted); it applies to new connects and reconnects. Changes apply immediately without a restart. The secret is write-only: it is never shown again, and an empty field on later saves keeps the stored one.

   **A workspace's own OAuth app.** By default every workspace connects through the Gori app above. A workspace can use its own instead, for its own name on the consent screen, its own permissions and its own provider quota: open Gmail or YouTube from the workspace's **Integrations** tab and choose Configure your own credentials on the row for its own Google app, then enter its client ID, secret and permissions; as on the Gori app, its permissions are the limit for connections made through it. Register the same redirect URI (`<GORI_PUBLIC_URL>/v1/oauth/callback`) in that app, and give its Cloud project the same setup as step 2: the APIs enabled and the scopes added on its consent screen. On the dashboard, the header's Connect account always uses the Gori app and the own-app row's Connect account always uses the workspace's app. A connection started through the API uses the workspace's Google key choice unless it sends `oauth_app`: Automatic (its own app if it has one, else the Gori app), Gori app, or Own app. Each connection keeps the app it was made with. Changing the workspace app's client ID, or removing it, marks the accounts connected through it "Needs reconnecting" at once (the dashboard asks first and says how many); changing only the secret or permissions keeps them. Replacing or removing the Gori app behaves as before. Audited as `workspace.oauth_app.set` and `workspace.oauth_app.delete`.

4. On the workspace's **Integrations** page, open Gmail (or YouTube, Instagram, Kakao or Naver), choose Connect account, tick the permissions this connection gets (each names the tools it unlocks; only those the app allows are offered, all ticked; an integration with at most one permission, such as Naver, skips this step), approve access at the provider, and the account appears under Connected accounts. The permissions ticked on the app are the limit; each connection chooses among them. Connecting one Google account to Gmail and to YouTube makes two connections, each on its own page. Repeat for more accounts; agents pick one with the `connection` input. Rename, edit permissions or disconnect from the same page: removing permissions saves at once, while adding one sends you to the provider to approve it. Members and admins alike can narrow a connection's permissions; Gori saves the shorter list without contacting the provider. A connection lacking a permission fails calls to its tools with `409 connection_scope_missing` until the permission is added. Instagram, Kakao and Naver have one integration each, so their connections behave as before: by default they get every permission their app allows.

Tokens are encrypted like workspace credentials and refresh automatically; if the provider revokes access the connection shows "Needs reconnecting" and calls fail with `connection_expired` until the account is connected again. Switching the integration off or deleting its app stops its tools immediately without deleting connections. Instagram has no refresh token: its 60-day token renews itself once it has 30 days left, and an account unused for 60 days must be connected again. A tool call whose token the provider refuses also marks the connection "Needs reconnecting" (`status_reason` `token_rejected`). Disconnecting revokes the grant at the provider on a best-effort basis (Instagram has no revocation: the person removes Gori in Instagram's settings); Google revokes a grant per user and OAuth client, so if the same Google account is connected in two workspaces of this deployment, disconnecting it in one can send the other to "Needs reconnecting" at its next refresh. Provider setup, renames and disconnects are audited (`oauth_provider.set`, `oauth_provider.delete`, `connection.rename`, `connection.delete`), as are connects and reconnects (`connection.create`, `connection.reconnect`, actor `oauth`) and a grant found revoked (`connection.reauth_required`); no audit event contains a token, code or client secret. Logs carry only the provider and an HTTP status for a failed exchange or refresh.

### Setting up Instagram

Instagram uses the Instagram API with Instagram Login. It works only with Instagram **Business** and **Creator** accounts (a personal account can switch to one in the Instagram app's settings, free); no Facebook Page is needed. Meta renames console menus from time to time: if a label below has moved, look for the same setting under the Instagram product.

**What you need first:** a deployment with storage, `GORI_ENCRYPTION_KEYS` and `GORI_PUBLIC_URL` set (step 1 above), and a Meta developer account at [developers.facebook.com](https://developers.facebook.com).

1. **Create the Meta app.** In the Meta developer console, create an app and choose the type **Business**. Add the **Instagram** product and choose **API setup with Instagram login**.
2. **Register the redirect URI.** Under the Instagram product's **Business login settings**, add the redirect URI shown on Gori's Instagram **Integration** page: `<GORI_PUBLIC_URL>/v1/oauth/callback`, exactly, with `https`. A different scheme, host or path makes the sign-in fail with Meta's "invalid redirect URI" page.
3. **Copy the app's credentials.** The same page shows the **Instagram app ID** and **Instagram app secret**. These are Gori's client ID and secret. They are not the Meta app's own App ID and secret, which do not work with Instagram Login.
4. **Choose the permissions.** Gori uses four. `instagram_business_basic` is always requested (profile and posts). `instagram_business_manage_comments` enables the five comment tools (two reads, reply, hide and delete). `instagram_business_manage_insights` enables the two insights tools. `instagram_business_content_publish` enables `instagram.create_post` and needs Meta app review. Leave a permission out and its tools answer `409 connection_scope_missing`.
5. **Enter the app in Gori.** Open the dashboard's **Integrations** page, then **Instagram**, and choose Configure. Enter the Instagram app ID and secret and tick the extra permissions you chose. From a shell, `npm run admin -- oauth provider set instagram --client-id <instagram app id> --scopes instagram_business_manage_comments,instagram_business_manage_insights,instagram_business_content_publish` does the same; it reads the secret from a hidden prompt or stdin. The secret is write-only.
6. **Check its access.** Instagram is public unless `gori.config.js` makes it `private` (see [Integration access](#integration-access)).
7. **Test with your own account.** Until Meta approves the app (step 9), only people with a role on the Meta app can connect. In the Meta app's **App roles**, add the Instagram account as an **Instagram tester**; the account owner accepts the invitation in the Instagram app or on instagram.com (settings, **Apps and websites**, **Tester invites**). Then, on a workspace's Instagram page, choose Connect, sign in to Instagram and approve. The account appears with its username as its label.
8. **Check from an agent.** With a workspace key, call `instagram.get_profile` (`POST /v1/tools/instagram.get_profile/execute` with `{}`, or the MCP tool `instagram_get_profile`). A `200` with the username means the setup works.
9. **Go live for everyone.** For accounts without a role on the app, Meta requires **Advanced Access** for each permission, through **App Review**, and **Business Verification** of the business behind the app. Review takes days to weeks, so start it early. Meta asks for a privacy policy URL, a data-deletion URL or callback (instructions for how a person asks you to delete their data are accepted), an app icon, and a screencast of each permission in use: record signing in through Gori, then an agent calling the profile, comments and insights tools. Once approved, switch the Meta app to **Live**.

**A workspace's own Meta app.** A workspace can bring its own Instagram app, for its own name on the consent screen and its own review, the same way as Google: open Instagram from the workspace's **Integrations** tab and, under OAuth apps, enter its Instagram app ID, secret and permissions. Register the same redirect URI in that app.

**Running it.**

- Tokens last 60 days. Gori renews one when a call finds fewer than 30 days left, so an account in use never expires. An account no agent uses for 60 days must be connected again.
- When a person removes Gori in Instagram's settings (**Apps and websites**) or changes their password, the next call fails with `409 connection_expired` and the connection shows "Needs reconnecting" (`status_reason` `token_rejected`). Connecting the account again restores it.
- Disconnecting in Gori deletes the connection only: Instagram has no way for an app to revoke access. To end it at Instagram too, the person removes Gori under **Apps and websites**.
- Meta limits calls per app and account over 24 hours, in proportion to the account's reach. A refused call, a read or a write (including the publishing limit), answers `429 provider_rate_limited`; Gori's own per-minute limit is `instagram` in `GORI_RATE_LIMITS`.
- Insights can lag up to 48 hours, and not every metric exists for every kind of post.

**Troubleshooting.**

| What you see                                                   | Cause                                                                                      | Fix                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Meta's page says the redirect URI is invalid                   | The URI in Business login settings differs from Gori's                                     | Copy it from Gori's Instagram page, exactly                                         |
| Meta says the app is not available or the user is not a tester | The app is not approved and the account has no role                                        | Add the account as an Instagram tester (step 7), or finish App Review (step 9)      |
| The sign-in returns "failed"                                   | Wrong credentials (the Meta App ID instead of the Instagram app ID), or a personal account | Re-enter the Instagram app ID and secret; switch the account to Business or Creator |
| `409 connection_scope_missing` on comment or insights tools    | The permission was not ticked, or the account connected before it was                      | Tick it on the Instagram page, then connect the account again                       |
| `403 integration_not_enabled`                                  | Instagram is private                                                                       | Make it public in `gori.config.js` and restart or redeploy                          |

### Setting up Kakao

Kakao Login connects a person's Kakao account for the profile and KakaoTalk calendar tools. Kakao renames console menus from time to time: if a label below has moved, look for the same setting under the app's Kakao Login product.

**What you need first:** a deployment with storage, `GORI_ENCRYPTION_KEYS` and `GORI_PUBLIC_URL` set (step 1 above), and a Kakao Developers account at [developers.kakao.com](https://developers.kakao.com). This is separate from the Kakao Search integration, which uses a REST API key for place search.

1. **Create the app.** In Kakao Developers, create an application (or open an existing one).
2. **Turn on Kakao Login.** Under **Kakao Login**, switch it on.
3. **Register the redirect URI.** Under Kakao Login's redirect URIs, add the one shown on Gori's Kakao **Integration** page: `<GORI_PUBLIC_URL>/v1/oauth/callback`, exactly. A different scheme, host or path makes the sign-in fail.
4. **Turn on the client secret.** Under **Kakao Login** security settings, generate a client secret and set it to **Enabled**. Gori's client ID is the app's **REST API key**; its client secret is that secret.
5. **Choose the consent items.** Under **Consent items**, set the nickname (`profile_nickname`) and, if you want it, the profile image (`profile_image`). For the KakaoTalk calendar tools (reads and event writes) set `talk_calendar`; for `kakao.send_to_me` set `talk_message`; for `kakao.list_friends` set `friends`, and `kakao.send_to_friends` needs both `talk_message` and `friends`. Kakao restricts `talk_calendar` and the friends and message items until it reviews the app, so request that review (with a screencast of the use) before relying on them. Consent items the app does not have cannot be granted: those calls answer `409 connection_scope_missing`.
6. **Enter the app in Gori.** Open the dashboard's **Integrations** page, then **Kakao**, and choose Configure. Enter the REST API key as the client ID, the client secret, and tick `profile_image`, `talk_calendar`, `talk_message` and `friends` as needed (`profile_nickname` is always requested). From a shell, `npm run admin -- oauth provider set kakao --client-id <rest api key> --scopes profile_image,talk_calendar,talk_message,friends` does the same; it reads the secret from a hidden prompt or stdin. The secret is write-only.
7. **Check its access.** Kakao is public unless `gori.config.js` makes it `private` (see [Integration access](#integration-access)).
8. **Test.** Until Kakao approves the app, only the app's team members can sign in. On a workspace's Kakao page, choose Connect, sign in to Kakao and approve. The account appears under its nickname. With a workspace key, call `kakao.get_profile` (`POST /v1/tools/kakao.get_profile/execute` with `{}`, or the MCP tool `kakao_get_profile`); a `200` with the nickname means the setup works.

**Running it.** Tokens refresh automatically. When a person revokes access, or Kakao rejects the token, calls fail with `409 connection_expired` and the connection shows "Needs reconnecting"; connecting again restores it. Disconnecting in Gori unlinks the app from the person's Kakao account (best effort). Kakao's limits answer `429 provider_rate_limited`; Gori's own per-minute limit is `kakao` in `GORI_RATE_LIMITS`.

### Setting up Naver

Naver Login connects a person's Naver account for the profile tool and the calendar event tool. The Naver Developers console is at [developers.naver.com](https://developers.naver.com).

**What you need first:** a deployment with storage, `GORI_ENCRYPTION_KEYS` and `GORI_PUBLIC_URL` set (step 1 above).

1. **Register an application.** In Naver Developers, choose **Application**, then **Register Application**, and add the **Naver Login** API, plus the **Calendar** API for `naver.create_calendar_event` (without it that tool fails with `502 provider_error`).
2. **Choose the profile items.** Naver has no scope parameter: the items `naver.get_profile` can return (name, email, nickname, gender, age, birthday, birth year, profile image, mobile number) are set here, as required or optional. The account id is always returned. An item you leave out comes back as `null`.
3. **Register the callback URL.** Add the one shown on Gori's Naver **Integration** page: `<GORI_PUBLIC_URL>/v1/oauth/callback`, exactly. Under the app's service environment, add the web service URL (`GORI_PUBLIC_URL`) too.
4. **Enter the app in Gori.** Open the dashboard's **Integrations** page, then **Naver**, and choose Configure. Enter the application's Client ID and Client Secret; there are no permissions to tick. From a shell, `npm run admin -- oauth provider set naver --client-id <client id>` does the same; it reads the secret from a hidden prompt or stdin.
5. **Check its access.** Naver is public unless `gori.config.js` makes it `private` (see [Integration access](#integration-access)).
6. **Test.** While the app is in development status, only the members listed on the app can sign in; ask Naver to review it to open it to everyone. On a workspace's Naver page, choose Connect, sign in to Naver and approve. With a workspace key, call `naver.get_profile` (or the MCP tool `naver_get_profile`); a `200` with the account id means the setup works.

**Running it.** Tokens refresh automatically. When a person removes the app from their Naver account or Naver rejects the token, calls fail with `409 connection_expired` and the connection shows "Needs reconnecting". Disconnecting in Gori revokes the grant at Naver (best effort). Gori's own per-minute limit is `naver` in `GORI_RATE_LIMITS`.

## Dashboard

The operator dashboard is a set of static files served by the Node server at `/admin/`, on the same port as the API, and only when the admin API is enabled (`GORI_ADMIN_KEY` set); otherwise every `/admin` path answers 404. Members use a separate dashboard at `/dashboard/` (see [Members and sign-in](#members-and-sign-in)). Signing in asks for the admin key, which the browser keeps in `sessionStorage` for the life of the tab and sends only as a bearer token to `/v1/admin`. Signing out or closing the tab discards it. There is no throttling of failed sign-ins (the key is at least 32 characters): put request limiting in front of the server on public networks, as for the admin API.

Every dashboard response carries `Content-Security-Policy` (`default-src 'none'`, scripts, styles, images and connections only from the same origin, no framing), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. If a reverse proxy strips or replaces these headers, the dashboard still works but loses that protection.

The design system under `apps/dashboard/public/vendor/` is a pinned, committed copy, so building and running Gori needs no private package token. The copy carries the design system's MIT licence and the notices for the icon artwork (`LICENSE`, `THIRD-PARTY-NOTICES.md`); keep both with it. To update it, a maintainer edits `apps/dashboard/vendor/versions.json`, runs `NODE_AUTH_TOKEN=<GitHub token with read:packages> npm run vendor:dashboard`, and commits the changed files; a test fails if the files and the pinned versions disagree or a vendored file was edited by hand.

## Members and sign-in

Workspace members use their own dashboard at `/dashboard/` (the Node server serves it from disk, the Worker from Static Assets) and sign in with an emailed code, with no key to hold. It exists when storage and `GORI_PUBLIC_URL` are set, whether or not `GORI_ADMIN_KEY` is. A member sees and manages only their workspaces: API keys, credentials, OAuth apps and connections, the key source, and other members. Quota, integration access, platform keys, usage and audit stay with the operator. The site root (`/`) is the members' sign-in page: a visitor with a session goes on to `/dashboard/`, a signed-out visit to `/dashboard/` comes back to `/` (keeping the page it asked for, such as an invite, for after sign-in), and signing out returns to `/`. An invite link opens a page of its own, like sign-in, and accepting it opens that workspace in the dashboard. A member with a single workspace goes straight into it; with several, they pick one. A workspace's sections (Overview, Integrations, API keys, Members, Activity, Connect agents) are listed in the sidebar. Integrations shows a box per integration with whether it is ready (the key in use, or how many accounts are connected); each opens the integration's page with its connected accounts and its tools. Above them are two rows, each with its own +. The header's + uses the platform side and appears only when the operator has set it: on an OAuth integration it connects an account through the Gori app, on a key integration it switches the workspace to the platform key (marked In use). The row below is always offered: the workspace's own app (configured in a modal, then its own Connect account) or its own keys (+ adds one; adding the first while on the platform key goes back to automatic, so the new key is used). The account menu at the foot of the sidebar shows who is signed in and the workspace in view; it switches workspace (with a search box from six workspaces), opens the Account page, and signs out.

- **Inviting.** The operator (Members tab of a workspace in the admin dashboard, or `POST /v1/admin/workspaces/{id}/invites`) or any member invites an email. The invite is valid 7 days, and there is one open invite per workspace and email: inviting again replaces it. The link is `<GORI_PUBLIC_URL>/dashboard/#/invite/<token>` and is shown on the Members tab, so it can be passed on by hand. Without `GORI_PUBLIC_URL` no link can be built: inviting answers `409 public_url_not_configured` and stores nothing, and invites made earlier are listed with a null `url`. The invitee signs in with the invited email and accepts; another email cannot (`invite_email_mismatch`). The operator can also add a member directly (`POST /v1/admin/workspaces/{id}/members`), with no invite.
- **Names.** Both dashboards show a person by name, else by email (the admin dashboard puts the email in a tooltip on a name). A member sets or clears their own name on the Account page (`PATCH /v1/dashboard/me`). An invite or a direct add may carry a name; it is given to the person only when they have none, so it never replaces one they chose. Sign-in and invites still match on the email.
- **Sign-in.** A person asks for a code by email. An 8-digit code is created, and sent, only for a member of some workspace or an email with an open invite; the answer is the same `202` either way. A code is valid 10 minutes and takes 5 attempts; while an email's code is still live, a new request is answered the same and sends nothing, so nobody else can replace it. Each client address may ask 20 times per 15-minute window (every request counts, known email or not): on the Worker the address is `CF-Connecting-IP`, on Node it is the connection's address, so behind a reverse proxy all visitors share one address and one limit unless you set `GORI_TRUST_PROXY=true`, which counts the last `X-Forwarded-For` entry (the one your single proxy appended) instead; `X-Forwarded-For` is otherwise not trusted, since a client can set it, so leave the setting off when Gori is reachable directly. Each eligible email may ask 5 times per fixed 15-minute window (:00, :15, :30, :45) and 20 times per UTC day, and later requests are answered the same and send nothing. Requests for unknown emails are not counted against the email limits. Expired codes, sessions and request counters are deleted on later writes. Sessions end after 14 days idle or 30 days in all; the session cookie (`__Host-gori_session` when `GORI_PUBLIC_URL` is https, `gori_session` on http) carries `Max-Age=2592000` (30 days) so the browser drops it too. A request that carries the cookie twice is treated as signed out. Limit requests in front of the server on public networks as well.
- **Lockout.** Because the limits are per email, anyone who knows a member's address can keep that member out: 5 requests stop new codes until the next 15-minute window and 20 until the next UTC day, and 5 wrong guesses use up the code already sent. Gori does not know who is asking, so it cannot tell that person from the member. On a public network, limit `POST /v1/dashboard/sign-in` and `POST /v1/dashboard/sign-in/verify` per client address in front of the server (a rate limiting rule on the Worker's zone, the reverse proxy's limit for Node) to fewer than 5 requests per 15 minutes each; this stops one address, not someone who has several. While a member is locked out, the admin Members tab shows a code only if an unused one is still valid, so the operator may have none to pass on. The member's API keys and agents keep working, and the operator can manage the workspace from the admin dashboard until the limit resets.
- **Removing.** A member can remove any member, but not the last one (`last_member`); the operator can. Removing a person ends their access to that workspace, not their account or sessions.
- **Email.** Set `GORI_EMAIL_PROVIDER` (`resend` in production, `mailpit` in development), `GORI_EMAIL_FROM` and, for Resend, `RESEND_API_KEY` (see [Configuration](configuration.md#http-api)). A failed send is logged as `email_failed provider=<p> status=<n>` (`status` is `network` when no response came) and nothing else: no recipient, body or key. The person can simply ask again. Related lines, each naming only the error class: `sign_in_failed error=<name>` (the background work after a sign-in request failed), `invite_email_failed error=<name>` (sending an invite email failed after the invite was created) and `dashboard_request_failed method=<m> route=<pattern> error=<name>` (an unexpected error in a `/v1/dashboard` route, answered 500).
- **No email.** Members never see sign-in codes. With no provider the operator reads the current code of a member or invitee from `GET /v1/admin/workspaces/{id}/members` (the `code` fields, also shown on the Members tab) and passes it on. A sign-in code is removed once used or replaced; invitees' codes appear once they ask.
- **Development.** With `GORI_ENV=development` and no provider, the server logs `sign_in_code email=… code=…` and `invite_link email=… url=…`. Production (the default) never logs either, so do not rely on logs there. These lines hold secrets: do not ship development logs anywhere shared.
- **Keys.** Pending sign-in codes and open invite links are stored encrypted with the key ring, and `credential rotate` re-encrypts them (`sign_in_code` and `workspace_invite` in its `failed` list).

## Schema changes and upgrades

Gori 1.0.0 starts from the initial migration `packages/storage/migrations/0001_initial.sql`; later releases add numbered files after it (today `0002_connection_integration.sql`), applied in order. A database created by a pre-1.0 build cannot be upgraded: recreate it (and the D1 database on the Worker) and enter its settings again.

Migrations run automatically at startup, so an upgrade is: back up, deploy the new image, confirm `/ready`. There is no manual migrate command. If startup reports a checksum mismatch, a committed migration file was edited after it was applied; restore the original file and add a new numbered migration instead.

Rollback of application code is safe only while the newer schema is still compatible with the older code. Write migrations additively where possible.

### Upgrading to per-integration connections (`0002_connection_integration.sql`)

This release makes every OAuth connection belong to one integration, with its own permissions (see [OAuth connections](#oauth-connections)). The migration rebuilds the connections table and is not additive: back up first, and do not roll back to older code afterwards without restoring that backup. On the Worker, the old version runs against the new schema for a moment between `migrations apply` and `deploy`, and connecting accounts fails until the new version is live.

- **Existing Google connections become Gmail connections**, keeping their tokens, label and permissions, unless they held only YouTube permissions, in which case they become YouTube connections. A Gmail connection is not used by the YouTube tools: to keep using YouTube with that account, connect it to YouTube separately (from YouTube's page on the dashboard, or the API below). Instagram, Kakao and Naver connections are unchanged; custom MCP connections belong to the `mcp` integration. A connection whose integration is not installed is no longer used by any tool: connect the account again from the integration's page. This happens on a deployment that runs YouTube but not Gmail, whose old Google connections (unless YouTube-only) become Gmail connections, and to an outside integration whose id differs from its OAuth provider's.
- **API callers** of `POST /v1/connections/start` (and the admin and member dashboard start routes) send the integration, `gmail` or `youtube`, instead of `google`, which is now `400 invalid_input`. Connection objects and `connection.*` webhook payloads gain `integration`; `provider` stays `google`.
- **Connection limits.** Connecting one account to Gmail and to YouTube makes two connections, and each counts toward a plugin's connection limit. On a workspace at its limit, connecting YouTube separately, or a reconnect that ends up adding a connection (for example signing in with another account), is refused with `connection_limit_reached`.
- **Sign-ins in flight.** An OAuth sign-in started before the upgrade and finished after it fails; start it again.

## Backups

- **PostgreSQL:** `docker compose exec postgres pg_dump -U gori gori > backup.sql`, or snapshot the `postgres_data` volume while the service is stopped.

**PostgreSQL 18.** Compose runs `postgres:18-alpine` with the volume mounted at `/var/lib/postgresql` (PostgreSQL 18 images keep data in a versioned folder there). A volume made by an older PostgreSQL major version cannot be opened by 18: dump it with `pg_dump` while the old image still runs, start 18 on a new volume (`docker compose down`, then `docker volume rm` the old `postgres_data` volume), and restore with `docker compose exec -T postgres psql -U gori gori < backup.sql`.

- **SQLite:** stop the app or use `sqlite3 <path> ".backup <dest>"`. Copying the file alone is not enough in WAL mode; the `-wal` and `-shm` files must go with it.

Backups contain only token hashes, never tokens, but they do contain workspace and key names.

## Capacity notes

- The PostgreSQL pool holds at most 10 connections per process with a 10 second connect timeout.
- SQLite runs in WAL mode with a 5 second busy timeout and is suitable for a single process on a persistent volume. It uses `synchronous = NORMAL`: a crash of the app loses nothing, but a power cut or operating system crash can lose the last few commits, including the record that a write tool call already ran. Use PostgreSQL where that matters.
- Tool-call request bodies are capped at 262144 bytes and provider calls at 10 seconds; see [api.md](api.md).

## Verification status

The Docker image and Compose stack with PostgreSQL have been verified locally: health, readiness, migrations, restart, database outage recovery, and startup failure reporting. Cloudflare deployment remains unverified against a live D1 database. These are recorded development checks, not a guarantee for a new deployment; verify the stack in your staging environment before production use.

## Cloudflare Workers

The Worker runs the same handler, admin API and dashboard as Node, storing data in D1 (the `DB` binding in `wrangler.jsonc`). It differs from Node in these ways:

- **Startup.** There is no process start. On the first request in each isolate, the Worker checks its configuration and loads the encryption key ring. It opens a new D1 session for every request, so a read never comes from a replica that has not caught up (a revoked key stops working at once). If a check fails, every request answers 503 `service_not_configured` and the log line (`worker_setup_failed: ...`) names the variable, never its value. A failed setup is not cached; the next request tries again.
- **Readiness.** `/ready` pings D1 and answers 503 `storage_unavailable` when it cannot.
- **Migrations.** Wrangler applies them, not the Worker: run `npx wrangler d1 migrations apply DB --remote` before deploying a version that adds one. Never edit an applied migration.
- **Dashboard.** The dashboard is served from Workers Static Assets (`apps/dashboard/public`) at `/admin/` and `/dashboard/`, with the same security headers and path checks as Node. The operator dashboard is at `/admin/` and exists only when D1 and `GORI_ADMIN_KEY` are configured; the member dashboard is at `/dashboard/` and exists when D1 and `GORI_PUBLIC_URL` are configured. Sign-in and invite emails are sent after the response through `waitUntil`.
- **Admin and keys.** There is no operator CLI on the Worker. Use the admin API or the dashboard to manage workspaces, keys, credentials and OAuth apps, and to re-encrypt everything after an encryption-key change (`POST /v1/admin/credentials/rotate`). To rotate keys, put the new key first in the `GORI_ENCRYPTION_KEYS` secret, keep the old one after it, call the rotate route, then remove the old key.
- **Background job.** The cron trigger runs the [background job](#background-job) every minute (webhook deliveries, approval expiry, and the daily cleanups and retention). Retention deletes execution records and audit events older than `GORI_RETENTION_DAYS` only when that variable is set (see [Usage and audit](#usage-and-audit)). Each run is a Worker invocation, so the free plan's daily request allowance counts them (1,440 a day).
- **Backups.** Use D1 Time Travel or `npx wrangler d1 export`.
