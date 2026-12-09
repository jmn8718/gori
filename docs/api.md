# HTTP API

The same handler serves the Node server and the Cloudflare Worker. Responses are JSON. Successful executions return `{ "data": ... }`; failures return `{ "error": "<code>" }`.

Connecting an AI agent? See [Connecting agents](agents.md) for the tool-calling pattern and the [MCP server](#mcp).

## Authentication

Every route except `/health` and `/ready` requires `Authorization: Bearer <GORI_API_KEY>`. `/v1/admin/*` is separate and uses only `GORI_ADMIN_KEY` (see [Admin API](#admin-api)), and `/v1/dashboard/*` uses a member's session cookie (see [Member dashboard API](#member-dashboard-api)). On every other route, two kinds of bearer token are accepted:

- **Operator key** (`GORI_API_KEY`): deployment-level access that executes tools with the platform keys entered in the dashboard, for every public integration (see [integration access](operations.md#integration-access)), never a private one. It cannot use OpenDART, which has no platform key.
- **Workspace API key** (`gori_` followed by 64 hex characters): executes tools for the integrations its workspace may use (see [integration access](operations.md#integration-access)), with the workspace's own key or the platform key, never another workspace's. Revoked or unknown keys return 401. Create keys and credentials with the admin API or the dashboard, or on Node with the operator CLI (`npm run admin`).
- **Key scope and expiry.** A workspace key can be created with a `scope` (a list of tool IDs such as `kakao_search.search_places`, or `<prefix>.*` wildcards such as `gmail.*`) and an `expires_at`. A scoped key sees only its tools in `GET /v1/tools` and MCP `tools/list`, and calling any other tool answers 403 `tool_not_allowed`, recorded like any refused call. The connection routes (`GET /v1/connections`, `GET`, `PATCH` and `DELETE /v1/connections/{id}`, `POST /v1/connections/start`, MCP `list_connections`) need a scope that reaches a connected-account tool (Gmail, YouTube, Instagram, Kakao or Naver). After `expires_at` the key answers 401 `unauthorized`, like a revoked key. Neither can be changed after creation: create a new key instead. Keys without a scope or expiry can use every tool and never expire.

## Routes

### `GET /health`

Public liveness check. Always `200 {"name":"Gori","nameKo":"고리","status":"ok"}`, including when the API key or storage is not configured.

### `GET /ready`

Public readiness check for orchestrators. Calls `ping()` on the configured store.

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{"status":"ready"}` | Store reachable. |
| 503 | `{"error":"storage_unavailable"}` | `ping()` failed. |

The Worker serves the same route and pings D1.

### `GET /v1/tools`

Returns `{ "tools": [...] }`. Each tool has `id`, `provider`, `access` (`read` or `write`; the built-in write tools are `gmail.send_email`, `gmail.forward_message`, `gmail.create_draft`, `gmail.send_draft`, `gmail.delete_draft`, `gmail.modify_labels`, `gmail.trash_message`, `instagram.create_post`, `instagram.reply_to_comment`, `instagram.hide_comment`, `instagram.delete_comment`, `youtube.create_playlist`, `youtube.update_playlist`, `youtube.delete_playlist`, `youtube.add_playlist_item`, `youtube.delete_playlist_item`, `youtube.update_video`, `youtube.delete_video`, `youtube.rate_video`, `youtube.post_comment`, `youtube.reply_to_comment`, `youtube.delete_comment`, `youtube.moderate_comment`, `kakao.send_to_me`, `kakao.send_to_friends`, `kakao.create_calendar_event`, `kakao.update_calendar_event`, `kakao.delete_calendar_event` and `naver.create_calendar_event`, which need an `Idempotency-Key`, every other built-in tool is `read`, and a custom MCP tool is `read` only when its server marks it `readOnlyHint: true`), an English `title` and `summary`, a Korean `description`, a JSON Schema `inputSchema`, and an `outputSchema` describing the main fields of `data` (loose: extra fields may appear and none is required; MCP `tools/list` carries the same schema, and a custom MCP server's own `outputSchema` is passed through). Current tools: `kakao_search.search_places` (keyword search) and `kakao_search.search_address` (address to coordinates: `x` is longitude, `y` latitude; Kakao's results are returned as is and never stored), each taking `{ "query": string }` of 1 to 200 characters with no extra properties (`search_places` was `kakao.search_places` before the search integrations were renamed to make room for Kakao and Naver Login; Naver news search was removed because Naver's search API terms ban AI use), the Kakao and Naver Login tools `kakao.get_profile`, `kakao.list_calendars`, `kakao.list_calendar_events`, `kakao.list_friends`, `naver.get_profile` (read) and the write tools `kakao.send_to_me`, `kakao.send_to_friends`, `kakao.create_calendar_event`, `kakao.update_calendar_event`, `kakao.delete_calendar_event` and `naver.create_calendar_event` (see [OAuth connections](#oauth-connections)), and the read-only Gmail tools `gmail.search_messages` (`{ query, max_results 1–25, connection? }`) and `gmail.get_message` (`{ id, connection? }`), which run against a workspace's [OAuth connection](#oauth-connections). The read-only YouTube tools (integration `youtube`, on the same Google accounts, needing the `https://www.googleapis.com/auth/youtube.readonly` scope; all take an optional `connection`) are `youtube.search_videos` (`{ query, max_results 1–25 }`), `youtube.get_video` (`{ ids }`, 1 to 50 eleven-character video ids, with duration and view, like and comment counts, `null` when hidden), `youtube.list_my_videos` (`{ max_results 1–50 }`, the connected account's uploads, empty when it has no channel), `youtube.get_channel` (exactly one of `{ id }`, `{ handle }` or `{ mine: true }`), `youtube.list_channel_videos` (`{ channel_id, max_results }`), `youtube.list_playlists` (`{ channel_id }` or `{ mine: true }`, `max_results`), `youtube.list_playlist_items` (`{ playlist_id, max_results }`), `youtube.list_subscriptions` (`{ max_results }`) and `youtube.list_categories` (`{ region_code? }`, two letters, default `KR`). Lists return one page; an unknown video, channel or playlist is `404 no_data`. YouTube counts each call against the OAuth app's daily quota of 10,000 units: a search costs 100 and the other tools 1 to 3, so on the shared Gori app about a hundred searches a day are shared by every workspace. A refused quota is `429 provider_rate_limited`; set a `youtube` [rate limit](configuration.md) or use the workspace's own Google app to keep it in hand. The OpenDART tools search Korean corporate disclosures: `dart.list_disclosures` (`{ corp_code?, start_date?, end_date?, type?, market?, final_only?, page?, page_size? }`; dates `YYYY-MM-DD`, at most three months apart without `corp_code`) and `dart.get_company` (`{ corp_code }`, the 8-digit DART code from search results). They return OpenDART's JSON as is; a search with no results is an empty `list`, an unknown company is `404 no_data`, and OpenDART's daily limit (about 20,000 calls per key) is `429 provider_rate_limited`. The list holds only the tools of integrations the caller may use, narrowed further by a key's [scope](#authentication); whether a workspace has a key for a tool is decided when it is called. A workspace key without a scope also gets the tools of the workspace's [custom MCP servers](#custom-mcp-servers), with `provider` `mcp` and a `server` of `{ id, name }`.

### `POST /v1/tools/{id}/execute`

Body: a JSON object matching the tool's `inputSchema`. Tool IDs match `[A-Za-z0-9_.-]+`. Returns `200 { "data": <provider JSON> }` with the provider response unchanged. For a custom MCP tool, `data` is the remote server's result: `{ content, structuredContent?, isError? }`.

Every recorded call, successful or not, also returns `execution_id`: `{ "data": ..., "execution_id": "<id>" }` or `{ "error": "<code>", "execution_id": "<id>" }`. Find the call with it in the dashboard's Executions page, or with `GET /v1/admin/executions?id=<id>`. A call whose record could not be saved returns no `execution_id`.

**Idempotency.** A tool with `access: "write"` changes data at the provider, and retrying it could do the change twice, so a built-in write tool requires an `Idempotency-Key` header: 1 to 255 visible ASCII characters (`0x21` to `0x7E`), unique per intended action. Without one the call is `400 idempotency_key_required`; a malformed one is `400 invalid_input` (on any tool). Read tools ignore a well-formed key, and custom MCP tools never require one. Only workspace keys may call write tools; the operator key gets `403 tool_not_allowed`. Keys are scoped to the workspace and kept 24 hours.

- A key is checked against a SHA-256 fingerprint of the tool ID and its input (object key order does not matter). The same key with a different tool or input is `422 idempotency_key_reused`.
- A repeat of a finished call runs nothing and takes no rate-limit or quota unit. It returns the first call's status with the body `{ "replayed": true, "execution_id": "<first call's id>" }` (plus `"error": "<code>"` when the first call failed) and the header `Idempotent-Replayed: true`. The provider's response is never stored, so a replay carries no `data`.
- A repeat while the first call is unfinished, or after it broke off once the provider may have received the request, is `409 idempotency_in_progress` until the key expires. Check at the provider whether the change happened before using a new key.
- A call that sent no provider request (a refusal such as `rate_limited` or `quota_exceeded`, or a failure before sending) frees its key, so the same key can be retried. A call that reached the provider keeps it, failures included: a retry replays the failure, so use a new key to try again.

```sh
curl http://localhost:3000/v1/tools/kakao_search.search_places/execute \
  -H "Authorization: Bearer $GORI_API_KEY" \
  -H 'Content-Type: application/json' -d '{"query":"성수 카페"}'
```

**Write approvals.** A built-in write tool whose approval setting is `required` (the setting is the workspace's for that tool, else the workspace's default (`*`), else `GORI_APPROVAL_DEFAULT`, else the tool's own default, else `required`; see [operations](operations.md#write-approvals)) does not run when called. Gori stores the call and answers `202`:

```json
{ "status": "pending_approval", "approval_id": "apr_...", "approval_url": "https://gori.example/v1/approvals/apr_.../review?t=...", "approver": "owner", "expires_at": "2026-12-08T10:15:00.000Z" }
```

The account owner opens `approval_url`, reviews the exact call, signs in again at the provider and approves; Gori then runs the call once. Requesting the write spends one rate-limit unit (the held call); quota is spent only when the approved write runs, and the approved run takes no rate-limit unit. The held call is never recorded as an execution. `approval_url` is a bearer link (see below): give it only to the person who owns the connected account. The approval lasts 15 minutes. A repeat of the same `Idempotency-Key` while the approval exists answers the approval's state (`202` while pending, else `200`) with `Idempotent-Replayed: true`, never the stored call. Every built-in OAuth provider can have tools that require approval (Gmail, YouTube, Instagram, Kakao, Naver), and approvals need `GORI_PUBLIC_URL`: without it a write that needs approval is `409 connection_not_approvable`, as is a write on a connection that cannot be approved.

**Writes on saved keys.** A built-in write tool that runs on a workspace's saved provider key (or the platform key) has no account owner to sign in. A signed-in workspace member approves it on the dashboard instead, and `approval_url` is that dashboard page, `<GORI_PUBLIC_URL>/dashboard/#/workspaces/{workspace}?tab=approvals&approval={id}`. Only a signed-in member can open it, so it is not a bearer link. The approval records which saved key the call resolved to. If the call would resolve to another saved key, or to none, when a member approves (the key was deleted, renamed or replaced by a new one), nothing runs and the approval settles `failed` with `connection_not_approvable`. A key that cannot be resolved when the write is requested is refused at once, as an ordinary run would be (`403 provider_not_connected`, `404 connection_not_found` or `409 connection_required`). The lifecycle, polling and replay are the same.

### `GET /v1/approvals/{id}`

Workspace key (not the operator key; a key scope must allow connections). Returns the approval for the `Gori-User-Id` that asked, else `404 approval_not_found`:

```json
{ "approval_id": "apr_...", "status": "pending", "tool_id": "kakao.send_message", "approver": "owner", "expires_at": "...", "execution_id": "...", "error": "..." }
```

`approver` is `owner` (the account owner approves through the link) or `members` (a workspace member approves on the dashboard). `status` is `pending`, `approved`, `denied`, `expired` or `failed`. After the owner or a member approves, the run happens inside the approval, so `approved` means the write was sent: `execution_id` names its execution, and `error` holds the stable code when the provider failed. `failed` means the approved run never reached the provider and `error` is the refusal's code (for example `quota_exceeded`, `connection_expired` or `connection_not_found`); an unexpected server error gives `internal_error`. Polling is free (no quota, no execution record) and limited to 60 per minute per workspace (`429 rate_limited` with `Retry-After`). Over MCP the tool `get_approval` returns the same body.

### `GET /v1/approvals/{id}/review?t=...`, `POST /v1/approvals/{id}/approve`, `POST /v1/approvals/{id}/deny`

The account owner's pages. They take no API key; the link token `t` (the query on review, a form field on the posts) is the authority, and an unknown id or wrong token shows one generic page. They answer HTML with `Cache-Control: no-store`.

- `GET .../review` shows the tool, the connected account and the exact input, and sets a `gori_review_<id>` cookie (`SameSite=Strict`) that ties the approval to this browser.
- `POST .../deny` settles the approval as `denied`.
- `POST .../approve` needs that cookie and a matching hidden field, then answers `200` with a same-origin "continue" page (a meta refresh and a link to the provider's sign-in) and sets a `gori_verify_<id>` cookie (`SameSite=Lax`) holding the sign-in's OAuth state. The sign-in is a fresh provider login (Kakao `prompt=login`, Naver `auth_type=reauthenticate`, Instagram `force_reauth=true`; skipped when the connection's `approval_signin` is `quick`). Google documents no forced login, so a Google approval always sends `prompt=select_account`: the person picks the account, which must match, and `approval_signin` has no effect on it. The sign-in comes back to `/v1/oauth/callback`, the same redirect URI as connecting an account. Only the connection's own account may approve, and only the first caller to move the approval from `pending` to `approved` runs the write, so it runs at most once.

The owner must finish approving in the same browser where they opened the link. A callback from another browser, or one for another account, runs nothing and is audited as `approval.verify_failed`.

### `POST /mcp`

The [MCP server](#mcp). Same authentication as the routes above: a missing or wrong key is `401` with `WWW-Authenticate: Bearer realm="gori"` and a plain JSON body, before any JSON-RPC is read.

## MCP

`POST /mcp` speaks the Model Context Protocol over stateless Streamable HTTP: one JSON-RPC 2.0 message per request, always answered with `application/json`. There are no sessions (Gori never sends `Mcp-Session-Id`) and no streaming. Protocol versions `2025-11-25`, `2025-06-18` and `2025-03-26` are supported; a request without `MCP-Protocol-Version` is treated as `2025-03-26`. Only the `tools` capability exists.

| Request | Response |
| --- | --- |
| Any method except `POST` | `405`, `Allow: POST` |
| `Origin` header not listed in `GORI_MCP_ALLOWED_ORIGINS` | `403 { "error": "origin_not_allowed" }`; a request with no `Origin` is accepted |
| Unsupported `MCP-Protocol-Version` | `400`, JSON-RPC `-32600` |
| Body over 16 384 bytes | `413`, JSON-RPC `-32600` |
| Invalid JSON, a batch (array), or a malformed message | `400`, JSON-RPC `-32700` or `-32600` |
| A notification (no `id`), for example `notifications/initialized` | `202`, empty body |

Methods: `initialize`, `ping`, `tools/list` (every catalog tool in one page) and `tools/call`; any other method is JSON-RPC `-32601`.

**Tool names.** `.` becomes `_`: `kakao_search.search_places` is `kakao_search_search_places`, and the custom MCP tool `mcp.acme.list.items` is `mcp_acme_list_items`. The description combines the English summary, the Korean description (for a custom tool, its server's name) and the canonical ID.

**`tools/call`.** `params.name` is the MCP name and `params.arguments` an object (default `{}`). Success returns the provider JSON as one text item plus `structuredContent`; a custom MCP tool returns its server's `content`, `structuredContent` and `isError` unchanged. Tool failures are normal results with `isError: true` and one text item `<code>: <fixed sentence>`; provider response bodies, your arguments and secrets never appear in it. The codes are the [error codes](#error-codes) below (`invalid_input` includes the tool's input schema so the model can correct the call). An unknown tool name or a malformed `params` is a JSON-RPC `-32602` error.

**Write tools.** `tools/list` gives every tool MCP `annotations`: a read tool is `{ readOnlyHint: true, openWorldHint: true }`; a write tool is `{ readOnlyHint: false, destructiveHint, idempotentHint: false, openWorldHint: true }`; a custom tool carries the hints its server sent, as stored (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, booleans only), and without `readOnlyHint: true` counts as a write. `list_connections` is `{ readOnlyHint: true, openWorldHint: false }`: it reads only Gori's own records. A built-in write tool lists a required `idempotency_key` argument (string, 1 to 255 characters), which Gori removes before the input is validated and sends as the key above; without it the result is `idempotency_key_required`. Custom tools get an optional `idempotency_key` added to their schema, unless the remote tool declares that field itself, in which case it goes to the server like any argument and Gori sees no key. A replay of a finished call is a normal result with the text `already_done: this call already ran as execution <id>; the provider was not called again.` and `_meta` `"gori/execution_id"` and `"gori/replayed": true`; a replayed failure is `isError: true` with the usual text plus `(already ran as execution <id>; send a new idempotency_key to try again)`. `idempotency_key_reused` and `idempotency_in_progress` have their own texts.

**Usage.** Each `tools/call` is recorded like an HTTP execution, with the channel `mcp` instead of `http` (the `channel` field of [`GET /v1/admin/executions`](#admin-api)). The `client` field holds the call's `User-Agent` (trimmed, at most 200 characters, `null` when missing), on MCP and HTTP alike: the transport is stateless, so `initialize`'s `clientInfo` is not kept. It is untrusted display text, never authentication. `initialize`, `ping`, `tools/list`, notifications and rejected requests record nothing.

## Monthly quota

On deployments with storage, a workspace can have a monthly allowance of successful tool calls, counted per UTC calendar month and shared by the HTTP API and MCP. The limit is the workspace's own value, else the operator default `GORI_DEFAULT_MONTHLY_CALLS`, else none. The operator key and the admin API are never limited.

- One call counts when it succeeds (status 200). Failed calls (invalid input, missing credentials, provider errors) do not use up allowance.
- Over the limit, the call is refused before any provider is contacted: `429 { "error": "quota_exceeded" }` with `Retry-After` (seconds until the next UTC month). This is Gori's own limit; a provider's own limit is `provider_rate_limited`. Over MCP it is a tool error: `quota_exceeded: this workspace has used its monthly allowance of <n> calls; it resets on <date>.`
- Responses for a limited workspace key carry `X-Gori-Quota-Limit`, `X-Gori-Quota-Remaining` and `X-Gori-Quota-Reset` (ISO 8601 UTC). They are absent when no limit applies.
- A limit of `0` refuses every call. Calls made before a limit was set are not counted. Refused calls are recorded like any execution, with the error code `quota_exceeded`.

## Rate limits

On deployments with storage, each workspace's tool calls to each integration (`kakao_search`, `naver`, `kakao`, `dart`, `gmail`, `youtube`, `instagram`) are limited per UTC minute across all its keys. The limit is `GORI_RATE_LIMITS`, else 60 (`0` turns a provider's limit off). The operator key is never limited.

- A call counts when it is attempted, whether the provider succeeds or fails. Calls refused before that are not counted: `tool_not_allowed`, an invalid or oversized body, and for Gmail, YouTube, Instagram, Kakao and Naver account tools invalid input or a missing connection.
- Over the limit, the call is refused before any provider is contacted and before the monthly quota: `429 { "error": "rate_limited" }` with `Retry-After` (whole seconds until the next UTC minute, at least 1). It does not use up the monthly allowance and is recorded with the error code `rate_limited`.
- Over MCP the same refusal is a tool error: `rate_limited: too many calls to <provider> this minute; retry after <n> seconds.`

## Key connections

A workspace can save several keys for Kakao Search and OpenDART, each a connection with a label (for example one per team or per quota). They are added, renamed, replaced and removed on the integration's page in the dashboard, or through the [admin API](#admin-api); never through the workspace API. Their tools (every `kakao_search.*` and `dart.*` tool) accept an optional `connection`: the label or id of one of those keys. It is not sent to the provider.

- With one saved key, or none (then the platform key, where there is one), omit it.
- With several and none named, the call fails with `409 connection_required` and the labels: `{ "error": "connection_required", "connections": ["Team A", "Team B"] }`.
- A name that matches no saved key of that provider is `404 connection_not_found`. A workspace pinned to the platform key never uses its own keys, so a name is `connection_not_found` there too.

Keys saved before labels existed became one connection labelled `Default`.

## OAuth connections

On deployments with storage, a workspace can connect accounts through OAuth (Google, Instagram, Kakao and Naver) and let agents use them without handling tokens. An admin configures the provider's OAuth app once in the dashboard (see [Operations](operations.md#oauth-connections)); a workspace then connects one or more accounts, and a tool that needs an account takes an optional `connection` input.

- **End users.** An app that serves many people sends `Gori-User-Id: <id>` (1 to 128 printable ASCII characters, no spaces; your own id for the person, such as `user-42`) on the connection routes, tool calls and `/mcp`. Every connection belongs to one user, and those requests see and use only that user's connections. Without the header a request acts for the workspace's own accounts (user `''`), which is what the dashboard connects and what existing keys used before. Another user's connection answers exactly like a missing one. A header that does not match is `400 invalid_input` on those routes, `/mcp` included (an HTTP error, before JSON-RPC).
- **Tools that need a connection** (the Gmail, YouTube, Instagram, Kakao and Naver account tools; the Kakao and Naver write tools are listed below) accept `connection`: the label or id of one of the user's connections. Omit it when the user has exactly one usable (`active` or `needs_reauth`) connection for the provider. With several and none named the call fails with `409 connection_required`, listing the available labels: `{ "error": "connection_required", "connections": ["home", "work"] }`. Pending and failed connections are never chosen; naming a pending one is `409 connection_pending`, and naming a failed or expired one is `409 connection_expired`. The operator key has no connections and gets `403 provider_not_connected`.
- **Gmail write tools** (Google connection; each needs its scope on the connection, else `409 connection_scope_missing`): `gmail.send_email` and `gmail.create_draft` (`to` 1–50 addresses, optional `cc` and `bcc` up to 50, `subject` up to 250 characters, plain-text `body` up to 100,000, optional `thread_id` and `in_reply_to`, a Message-ID such as `<id@example.com>`; control characters in an address or the subject are `400 invalid_input`), `gmail.forward_message` (`id`, `to`, optional `note`; forwards the plain text, no attachments; needs `gmail.send` and `gmail.readonly`), `gmail.send_draft` and `gmail.delete_draft` (`draft_id`), `gmail.modify_labels` (`id`, `add_label_ids` and `remove_label_ids`, up to 20 each, at least one) and `gmail.trash_message` (`id`), plus the read tool `gmail.list_labels` (`{ labels: [{ id, name, type }] }`). Scopes: `gmail.send` (sensitive), `gmail.compose` and `gmail.modify` (restricted: on a shared Google app they need Google's security assessment), `gmail.labels` (non-sensitive). Sending, forwarding, drafting and sending a draft are not destructive in MCP annotations; deleting a draft, changing labels and trashing are. A Google quota or rate limit is `429 provider_rate_limited`.
- **YouTube write tools** (Google connection; each needs `youtube.force-ssl` on the connection, else `409 connection_scope_missing`; each costs 50 of the Google app's daily YouTube quota units, so a workspace doing many writes should use its own Google app): `youtube.create_playlist` (`title` 1–150, optional `description` up to 5,000, `privacy` `private` (default), `unlisted` or `public`), `youtube.update_playlist` (`id` and at least one of title, description, privacy), `youtube.delete_playlist`, `youtube.add_playlist_item` (`playlist_id`, `video_id`, optional `position`), `youtube.delete_playlist_item` (the playlist item `id`), `youtube.update_video` (`id` and at least one of `title`, `description`, `tags` up to 30, `category_id`, `privacy`; the current snippet is fetched first and merged), `youtube.delete_video`, `youtube.rate_video` (`like`, `dislike` or `none`), `youtube.post_comment` (`video_id`, `text` up to 10,000), `youtube.reply_to_comment` (`comment_id`, `text`), `youtube.delete_comment` and `youtube.moderate_comment` (`id`, `status` `heldForReview`, `published` or `rejected`, on the account's own channel). The read tool `youtube.list_comment_threads` (`video_id`, `max_results` 1–100 default 20, `order` `time` or `relevance`) also needs `youtube.force-ssl`. A quota refusal is `429 provider_rate_limited`.
- **Instagram** (`provider` `instagram`) connects Instagram Business and Creator accounts through Instagram Login; personal accounts cannot connect, and no Facebook Page is needed. Its nine read tools: `instagram.get_profile`, `instagram.list_media` (`max_results` 1–50, optional `since`/`until` days), `instagram.get_media` and `instagram.list_media_children` (a media `id`), `instagram.list_comments` (`media_id`) and `instagram.list_comment_replies` (`comment_id`), which need the `instagram_business_manage_comments` permission, and `instagram.get_media_insights` (`id`, 1–10 `metrics`) and `instagram.get_account_insights` (1–10 `metrics`, `since` and `until`, at most 30 days), which need `instagram_business_manage_insights`, and `instagram.get_publishing_limit` (`{ quota_usage, quota_total }`, the posts published in the last 24 hours and the cap). Days are `YYYY-MM-DD` in UTC, both ends included. Missing fields come back as `null`. Meta's rate limits answer `429 provider_rate_limited`, an unknown id `404 no_data`. Instagram write tools (approval and `Idempotency-Key` as for every built-in write): `instagram.create_post` (`instagram_business_content_publish`; exactly one of `image_url`, `video_url` (published as a Reel), `items` (a carousel of 2–10 `{ image_url }` or `{ video_url }`) or `container_id`, plus an optional `caption` up to 2200 characters, not with `container_id`; media URLs must be public `https:` URLs). It creates the media container, polls its status up to 5 times 2 seconds apart, and publishes: `{ "status": "published", "media_id" }` (a `container_id` that Instagram already published answers `{ "status": "published", "container_id" }` without a `media_id`, and nothing is published again). If Instagram is still processing the media, the answer is `{ "status": "in_progress", "container_id" }` and nothing is published: call the tool again, with a new `Idempotency-Key`, with `{ "container_id" }` to publish it. A container that failed or expired is `422 media_failed`; Meta's daily publishing limit is `429 provider_rate_limited`. Publishing needs Meta app review for `instagram_business_content_publish`; until the app is approved only testers can use it. `instagram.reply_to_comment` (`comment_id`, `message` 1–2200 characters) returns `{ id }`; `instagram.hide_comment` (`comment_id`, `hide` true or false) returns `{ hidden }`; `instagram.delete_comment` (`comment_id`) returns `{ deleted: true }`; all three need `instagram_business_manage_comments`. List tools return one page. The account's token lasts 60 days and Gori renews it when it has 30 days left; an account nobody uses for 60 days must be connected again. The connection's `account_ref` is the Instagram user id and its default label the username.
- **Kakao** (`provider` `kakao`, Kakao Login) connects a Kakao account with its nickname as the default label. Its read-only tools `kakao.get_profile` (`{ id, nickname, profile_image_url, scopes }`: the consent items the account agreed to), `kakao.list_calendars` (`{ calendars, subscribed }`, each `{ id, name, color }`) and `kakao.list_calendar_events` (`from` and `to`, RFC 3339 with an offset, `to` after `from` and at most 31 days later; optional `calendar_id` from `kakao.list_calendars`, default every calendar; `max_results` 1–100, default 50; returns one page of `{ id, calendar_id, title, start, end, all_day, location, description }`, where `location` and `description` are `null` because Kakao's list omits them). The calendar tools need the `talk_calendar` consent item; without it they answer `409 connection_scope_missing`. Kakao restricts `talk_calendar` until it reviews the app. Kakao also has `kakao.list_friends` (`{ max_results 1–100, offset }`; needs `friends`, returns `{ total_count, friends: [{ uuid, nickname, profile_image_url }] }`, only friends who also use the app) and these write tools (each needs an `Idempotency-Key`): `kakao.send_to_me` (`{ text 1–200, link_url?, button_title? 1–14 }`, `talk_message`, `{ sent }`), `kakao.send_to_friends` (`{ receiver_uuids 1–5, text, link_url?, button_title? }`, needs both `talk_message` and `friends`, `{ successful_receiver_uuids }`), `kakao.create_calendar_event` (`{ calendar_id? default primary, title 1–50, start_at, end_at, all_day?, description?, location? }`, `talk_calendar`, `{ event_id }`), `kakao.update_calendar_event` (`{ event_id, title?, start_at and end_at together, description?, location?, recur_update_type? }`, at least one field to change, `{ event_id }`) and `kakao.delete_calendar_event` (`{ event_id, recur_update_type? }`, `{ deleted }`). `link_url` must be https; times are RFC 3339 and sent to Kakao as `Asia/Seoul` events. Kakao restricts `talk_message`, `friends` and `talk_calendar` until it reviews the app, and the message tools count against Kakao's daily message quota. `naver.create_calendar_event` (`{ title 1–100, start_at, end_at, description?, location? }`, `{ created }`) adds an event to the account's default Naver calendar and needs the Calendar API enabled for the app. Writes default to no approval and can be held for the account owner's approval like other writes. A tool may need several consent items; the connection must have been granted all of them. Kakao's quota limit (`-532`) answers `429 provider_rate_limited`; Kakao `-10` and an HTTP 429 answer the same, `404 no_data` when the account is not a KakaoTalk user (Kakao `-501`). The connection's `account_ref` is the Kakao user id.
- **Naver** (`provider` `naver`, Naver Login) connects a Naver account. Its read tool `naver.get_profile` returns `{ id, nickname, name, email, gender, age, birthday, birthyear, profile_image, mobile }`: `id` always, the rest `null` unless the profile item is enabled on the app in the Naver Developers console and the person agreed. Naver connections have no scopes. The connection's `account_ref` is the Naver user id.
- `GET /v1/connections` (workspace key) returns `{ "connections": [{ id, provider, label, account_ref, status, status_reason, scopes, expires_at }] }` for the header's user, never tokens. `status` is `pending` (started, waiting for the person), `active`, `needs_reauth`, `failed` (`status_reason` `denied` or `exchange_failed`) or `expired` (pending past `expires_at`). A connection made with the workspace's own OAuth app becomes `needs_reauth` with `status_reason` `oauth_app_changed` when that app's client ID changes or the app is removed; reconnecting it restores it. Pending, failed and expired rows have `label` and `account_ref` null until the account is known. Over MCP the tool `list_connections` returns only `active` and `needs_reauth` connections, the ones an agent can name. Pending and failed rows older than 24 hours are removed when the workspace next starts a connection.
- `GET /v1/connections/{id}` (workspace key) returns one connection in the same shape, so an app can poll a flow it started. `DELETE /v1/connections/{id}` revokes the grant at the provider (best effort, and only when no other connection in any workspace uses the same account; Instagram offers no revocation, so the person removes Gori in Instagram's settings), deletes the connection, returns `{ id }`, and is audited as `connection.delete` with actor `api`. `PATCH /v1/connections/{id}` with `{ "label": "personal" }` renames the connection and returns `{ id, label }`; the label is 1–100 characters without control characters, unique among the user's connections to that provider (`409 label_taken` otherwise), and the call is audited as `connection.rename` with actor `api`. A pending connection cannot be renamed yet (`409 connection_pending`): the callback names it. All three answer `404 connection_not_found` for a connection of another user or workspace.
- `POST /v1/connections/start` (workspace key) with `{ "provider": "google", "label": "work" }` (`label` optional; `oauth_app` `"platform"` or `"own"` forces the Gori app or the workspace's own app for this connection, overriding the key source) returns `{ "connection_id", "authorize_url": "https://…", "expires_at" }`. The connection exists from this moment as `pending`, for the header's user. A person opens that URL, approves access at the provider, and is returned to Gori; the connection then becomes `active` (or `failed`). The URL is a bearer capability for 10 minutes: whoever approves with it connects their own account to this user, so hand it only to the person who should connect, and do not post it in shared places. The label defaults to the account's email (Instagram: its username). Connecting an account the same user already has refreshes its tokens and scopes and keeps its label; the connection that remains is the new `connection_id`, and the older one is removed. When a plugin's connection limit applies and the workspace is at it, a new connection is refused with `403 connection_limit_reached` before any state is made; to reconnect, add `"connection_id"` naming one of this user's `active` or `needs_reauth` connections to that provider (an unknown or mismatched id is `400 invalid_input`, and a custom MCP connection cannot be named: disconnect it, then connect again).
- For a workspace's [custom MCP server](#custom-mcp-servers) with `dcr_oauth`, `provider` is `mcp:<server id>` (the `provider` its admin listing shows) and `label` is required, because such a server does not say whose account signed in. A label the user already has for that server is `409 label_taken`. These connections have no `account_ref`, and connecting again always makes a new connection. Disconnecting revokes the grant at the server when it offers a revocation endpoint. Deleting the server deletes its connections.
- `GET /v1/oauth/callback` is where the provider sends the browser. It needs no key: a one-use `state` (random, valid for 10 minutes, bound to the workspace and PKCE) is the only authority. What it answers depends on who started the flow. A flow started with a workspace key (the URL is usually handed to a person who has no dashboard session) gets a small self-contained HTML page with a fixed message (`connected`, `reconnected`, `denied`, `failed` or `connection_limit_reached`, in English and Korean) and nothing from the request. A flow started from a dashboard (the admin or member route) gets `302` to that dashboard's page for the integration, `#/workspaces/<id>/integrations/<provider>?oauth=<result>`, where the result is shown once. `connection_limit_reached` means the sign-in would have added a connection while the workspace was at its connection limit (it filled after the flow started, or the person signed in with another account): the connection is `failed` with `status_reason` `connection_limit_reached`, and the new grant is revoked at the provider (best effort, and only when no other connection uses that account). A custom MCP flow is refused before any token is requested. A replayed, expired or unknown state is `400 { "error": "invalid_state" }`. It requires `GORI_PUBLIC_URL`.
- Renaming and disconnecting are admin actions (see the admin API); a workspace key cannot remove an account.
- Access tokens refresh automatically shortly before they expire. If the provider revokes the grant, the connection becomes `needs_reauth` and calls fail with `409 connection_expired` until someone connects the account again. A tool call whose token the provider refuses (the person removed Gori in the provider's settings, or changed their password) also marks the connection `needs_reauth`, with `status_reason` `token_rejected`, and is audited as `connection.reauth_required`.
- Quota: calls refused for a missing, unknown, expired or under-scoped connection do not use allowance; a successful call counts once, like any other.

## Custom MCP servers

Custom MCP servers are the `mcp` integration: like the others it is public unless `gori.config.js` makes it private (`mcp: 'private'`, see [Configuration](configuration.md#startup-config-goriconfigjs)). Where it is public, the workspace's admins and members add their own remote MCP servers on the dashboard (the **Custom MCP** page of the workspace's Integrations tab, where each server also has its own page) or through the [admin](#admin-api) and [member](#member-dashboard-api) APIs; there is no workspace-key route for it. Where it is private, adding or changing a server, and connecting an account to one, answer `403 integration_not_enabled`, its tools are left out of `GET /v1/tools` and `tools/list`, and calling one answers `403 integration_not_enabled`; the servers stay saved and can still be listed and removed. A server has a display name, an `https` URL that speaks Streamable HTTP, and an authentication method:

- `none`: no credentials are sent.
- `api_key`: one key, sent on every request as `<header_name>: <header_prefix> <key>`. The header defaults to `Authorization` and the prefix to `Bearer`; an empty prefix sends the key alone. The key is encrypted under `gori:custom_mcp_servers:v1:<workspace_id>:<server_id>`, write-only, shared by every caller in the workspace, and included in key rotation as `mcp_server`.
- `dcr_oauth`: each account signs in at the server's own authorization server. When the server is saved, Gori finds that server from the MCP server's protected resource metadata (the `resource_metadata` of its 401, else `/.well-known/oauth-protected-resource`; without it, the MCP server's origin) and its metadata (`/.well-known/oauth-authorization-server`, else OpenID Connect discovery). It then registers itself as a client (dynamic client registration) with the redirect URI `<GORI_PUBLIC_URL>/v1/oauth/callback`. The server must offer a registration endpoint and S256 PKCE, and every endpoint must pass the same public `https` check as the URL; otherwise saving answers `502 mcp_server_unavailable`. `GORI_PUBLIC_URL` must be set (`409 oauth_not_configured`). The registered client's secret, if any, is encrypted like an API key. Accounts are then connected like Google accounts, with the provider `mcp:<server id>` (see [OAuth connections](#oauth-connections)).

Saving a server connects to it (`initialize`, then `tools/list`, up to 200 tools) and caches its tools, so a wrong URL or key is refused with `502 mcp_server_unavailable` and nothing is stored. A `dcr_oauth` server's tools need an account's token, so they are listed when an account connects, and again at every new connection. Until then it has none. Renaming it keeps its registration, tools and connections. A new URL registers it again and keeps the cached tools, and its existing connections answer `409 connection_expired` until reconnected. The tools change only when the server is saved again; an edit with an empty body refreshes them. Each tool becomes `mcp.<slug>.<remote name>`, where the slug comes from the display name when the server is added (letters and digits only, with a number added if another server has it) and never changes, so renaming a server keeps its tool IDs. A tool is left out (counted in `skipped`) when its name is not a valid MCP name, its Gori MCP name would pass 64 characters, or it repeats another's.

Calls work like any tool call, through `POST /v1/tools/{id}/execute` or MCP `tools/call`, with these differences:

- A server belongs to the workspace that added it. Other workspaces never see it.
- Keys with a [scope](#authentication) do not see custom tools and are refused with `403 tool_not_allowed`; use a key without a scope.
- Each call counts toward the [monthly quota](#monthly-quota). There is no per-minute [rate limit](#rate-limits).
- A `dcr_oauth` server's tools act as a connected account, chosen like Gmail's: their input schema gains an optional `connection` (a label or id), which is not sent to the server, and with several accounts and none named the call is `409 connection_required` with the labels. If the remote tool has its own `connection` argument, Gori adds none and the account is chosen implicitly. The token is refreshed with the registered client when the server issued a refresh token. Without one, an expired token makes the connection `needs_reauth`. A token without `expires_in` is used until the server refuses it.
- Every call opens a session (`initialize`, `notifications/initialized`, `tools/call`) with a 30-second timeout. Responses may be JSON or an event stream and are capped at 1 MiB. Redirects are never followed.
- A server that cannot be reached is `502 provider_unavailable`; any other failure (an HTTP error, a JSON-RPC error, or a reply that is not MCP) is `502 provider_error`. The server's own error body is never forwarded. A tool result with `isError: true` is a successful call that returns the server's result.

The URL must use `https` and name a public host: IP addresses and local names (`localhost`, `*.local`, `*.internal`, names without a dot) are refused. Hostnames that resolve to private addresses are not checked, so on a self-hosted Node deployment keep Gori's outbound network away from internal services. Local servers started by a command (stdio) are not supported.

## Webhooks

A workspace can have one webhook: an `https` URL that Gori sends signed events to, so an app learns that a connection became usable or expired, or that an approval was decided, without polling. Its admins and members set it on the dashboard (the **Webhook** tab) or through the [admin](#admin-api) and [member](#member-dashboard-api) APIs; there is no workspace-key route for it.

### Events

| Event | When |
| --- | --- |
| `connection.activated` | An OAuth sign-in connected or reconnected an account (`POST /v1/connections/start`, a dashboard, or a custom MCP server). |
| `connection.expired` | A connection became `needs_reauth`: the provider refused its token on a call, the refresh grant was gone (`invalid_grant`, no refresh token), or the workspace's own OAuth app was changed or removed (one event per connection it ended). |
| `approval.approved` | An approved write ran. `execution_id` names the execution and `http_status` is the provider's answer (200 included); `error` is set when the provider failed. |
| `approval.failed` | An approved write never reached the provider (`error` is the refusal's code). |
| `approval.denied` | The owner denied the approval. |
| `approval.expired` | The approval reached its 15 minutes without a decision. |
| `webhook.test` | Sent only by the test action. It cannot be subscribed to. |

The body is JSON:

```json
{ "type": "approval.denied", "timestamp": "2026-12-09T10:00:00.000Z", "data": { "workspace_id": "...", "approval_id": "apr_...", "tool_id": "kakao.send_to_me", "user_id": "", "status": "denied" } }
```

`timestamp` is when the event happened. `data` holds ids and statuses only, never tokens, secrets, the held input or a provider's answer:

- `connection.*`: `workspace_id`, `connection_id`, `provider`, `user_id` (`""` for a workspace account), `label`, `status`, and `status_reason` when set (for example `oauth_app_changed`). Never `account_ref`.
- `approval.*`: `workspace_id`, `approval_id`, `tool_id`, `user_id`, `status`, and when present `execution_id`, `http_status` and `error`. These are the facts [`GET /v1/approvals/{id}`](#get-v1approvalsid) returns plus `user_id` and `http_status`, which is sent on every settled run that produced one (a successful 200 too).
- `webhook.test`: `workspace_id` only.

### Signing

Gori signs with [Standard Webhooks](https://www.standardwebhooks.com/), so its libraries verify Gori's requests as they are. Each request is a `POST` with these headers:

- `webhook-id`: the delivery id (`msg_...`), the same on every retry: use it to drop duplicates.
- `webhook-timestamp`: this attempt's time in Unix seconds. Refuse old ones (for example more than 5 minutes off) to stop replays.
- `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of `<webhook-id>.<webhook-timestamp>.<body>`, keyed with the secret's bytes: the base64 after `whsec_`, decoded.
- `content-type: application/json` and `user-agent: Gori-Webhooks`.

The signing secret is `whsec_` and 32 random bytes in base64. It is shown once, when the webhook is created and when it is rotated, and is stored encrypted under `gori:webhook_subscriptions:v1:<workspace_id>` (included in key rotation as `webhook_secret`). Rotating replaces it at once: requests signed with the old secret stop, so update the receiver right after.

Verifying in Node (no library):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, headers, body) {
  const id = headers['webhook-id'], timestamp = headers['webhook-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const expected = Buffer.from(createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64'));
  return headers['webhook-signature'].split(' ').some(part => {
    const given = Buffer.from(part.replace(/^v1,/, ''));
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

Verify the raw body exactly as received, before parsing it.

### Delivery and retries

Events go through an outbox: the request that produced one only stores it, so a slow or failing receiver never slows or breaks it. A background job sends the outbox every minute (the Worker's cron, a timer on Node; see [Operations](operations.md#background-job)), up to 20 deliveries a run. Delivery is at least once, and events can arrive out of order.

- A `2xx` answer delivers. Anything else (a redirect, which is never followed, any other status, a network error, or no answer within 10 seconds) is a failed attempt. The response body is never read or stored.
- After a failed attempt Gori waits 1 minute, then 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours and 24 hours. After the 8th failed attempt the delivery is `failed`.
- A delivery whose webhook is disabled or gone when it is due is `failed` with `subscription_disabled`. Deleting the webhook drops its pending deliveries; events are only stored while it is enabled and lists them.
- Finished deliveries are kept 7 days.

A delivery's `last_error` is a code: `http_<status>`, `timeout`, `network_error`, `subscription_disabled`, or `internal_error` when Gori could not prepare the request (for example its stored secret could not be read); an `internal_error` attempt is retried on the same schedule.

The URL must use `https`, have no user name or password, be at most 2048 characters, and not name `localhost` (a trailing dot included) or a non-public IP address: loopback, private, link-local, unspecified, carrier-grade NAT (`100.64.0.0/10`), multicast, reserved or broadcast, or an IPv6 address that embeds one of those IPv4 addresses (IPv4-mapped, IPv4-compatible, `::ffff:0:a.b.c.d`, NAT64 `64:ff9b::/96`). Hostnames that resolve to private addresses are not checked, so on a self-hosted Node deployment keep Gori's outbound network away from internal services.

## Limits

- Tool-call request bodies above 262144 bytes (256 KiB) are rejected, on the execute route and on `/mcp`. On the HTTP routes the Node server closes with an empty 413 while reading (on `/mcp` it answers a JSON-RPC `-32600` body); the shared handler counts streamed bytes and cancels reading as soon as the limit is exceeded, returning 413 `payload_too_large`.
- Provider calls time out after 10 seconds and do not follow redirects.
- Gori's own limits are the per-minute [rate limits](#rate-limits) and the optional [monthly quota](#monthly-quota). Every provider rate or quota limit, on a read or a write (a provider 429, Kakao `-10` and `-532`, Meta's rate codes, OpenDART's daily-limit status `020`), is `429 provider_rate_limited`; the provider's body is never forwarded.

## Error codes

| Status | Code | Cause |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not valid JSON. |
| 400 | `idempotency_key_required` | A built-in write tool was called without an `Idempotency-Key` header (MCP: `idempotency_key` argument). |
| 400 | `invalid_input` | A malformed idempotency key (not 1 to 255 visible ASCII characters), or the arguments do not match the tool's `inputSchema` (for Kakao Search: a missing or empty `query`, over 200 characters, or extra properties; for `kakao.list_calendar_events` a `from` or `to` that is not RFC 3339 with an offset, an end not after the start, a span over 31 days or a bad `max_results`; for OpenDART also an impossible date, a start after the end or after today, a range over three months without `corp_code`, or a report `year` before 2015 or after the current year). On `PATCH /v1/connections/{id}`, a missing or invalid `label`. |
| 401 | `unauthorized` | Missing, wrong, revoked or expired bearer token. |
| 403 | `connection_limit_reached` | `POST /v1/connections/start`: a plugin's connection limit refused a new connection (core sets none; see [plugins](development.md#plugins)). Send `connection_id` to reconnect an existing one. |
| 403 | `integration_not_enabled` | The tool's integration is private in `gori.config.js` (custom MCP tools belong to `mcp`). Also on `POST /v1/connections/start` for such a provider, including `mcp:<server id>`. |
| 403 | `tool_not_allowed` | The workspace key's scope does not include this tool, or the operator key called a write tool (or, on the connection routes, any tool that uses a connection). |
| 404 | `not_found` | Unknown route. |
| 404 | `unknown_tool` | Tool ID not in the catalog. |
| 404 | `no_data` | The provider found nothing for the request (for example an unknown `corp_code`). |
| 400 | `invalid_state` | OAuth callback with a replayed, expired or unknown state. |
| 404 | `connection_not_found` | The named `connection`, or the `{id}` on `GET`, `PATCH` or `DELETE /v1/connections/{id}`, is not one of this user's connections in this workspace. For a Kakao Search or OpenDART tool: no saved key of that provider has that label or id, or the workspace is pinned to the platform key. |
| 409 | `idempotency_in_progress` | A call with this key has not finished, or broke off. Check the provider before using a new key. |
| 409 | `connection_required` | The tool needs an OAuth connection and none was named (with several) or none exists; or the workspace saved several keys for a Kakao Search or OpenDART tool and none was named. The body lists the labels. |
| 404 | `approval_not_found` | `GET /v1/approvals/{id}` (or MCP `get_approval`): no approval with that id for this workspace and the `Gori-User-Id`. On the dashboard approval routes: no member approval with that id in the workspace (an account owner's approval is not listed there). |
| 409 | `approval_settled` | Dashboard approve or deny: the approval was already decided by another member, or it expired. Read it again for its status. |
| 409 | `connection_not_approvable` | A write that needs approval cannot be held (`GORI_PUBLIC_URL` unset, the provider cannot force a fresh sign-in, or the connection is not a built-in account), or an approved run found the connection's account (or the saved key a member approved) changed. Nothing ran. |
| 409 | `connection_pending` | The named connection is still waiting for the person to approve it at the provider. Also on `PATCH /v1/connections/{id}` for such a connection. |
| 409 | `label_taken` | `PATCH /v1/connections/{id}`, or `POST /v1/connections/start` for a custom MCP server: another of the user's connections to that provider already has the label. |
| 409 | `connection_expired` | The connection's access was revoked or expired; connect the account again. |
| 409 | `connection_scope_missing` | The connection was not granted the permission the tool needs. |
| 409 | `provider_disabled` | The provider's OAuth app is not configured or not enabled on this deployment. |
| 409 | `oauth_app_not_configured` | `POST /v1/connections/start`: the workspace is set to use its own OAuth app for the provider (or the request sent `oauth_app: "own"`) and has none. |
| 409 | `oauth_not_configured` | `GORI_PUBLIC_URL` is not set, so OAuth flows are unavailable. |
| 422 | `idempotency_key_reused` | The key was already used for a different tool or input. |
| 413 | `payload_too_large` | Body over 262144 bytes. |
| 429 | `rate_limited` | The workspace reached its per-minute limit for this provider; wait `Retry-After` seconds. |
| 429 | `quota_exceeded` | The workspace has used its monthly call allowance (Gori's own limit, not the provider's). |
| 422 | `media_failed` | `instagram.create_post`: Instagram could not process the media (container status `ERROR` or `EXPIRED`); check the URL and format, then create the post again. |
| 429 | `provider_rate_limited` | The provider refused the call, a read or a write, because of a quota or rate limit: a provider `429`, Gmail `rateLimitExceeded`, Kakao `-10` or `-532`, Instagram's rate codes and publishing limit, or OpenDART's daily-limit status `020`. Retry later. |
| 500 | `internal_error` | Unhandled failure in the Node adapter. |
| 403 | `provider_not_connected` | Workspace key with no key to use for the tool's provider: no own key and no platform key, or the key source pinned to one that is missing. |
| 500 | `credential_unavailable` | Stored credentials cannot be decrypted (missing or wrong encryption key). |
| 502 | `provider_error` | Provider returned any other non-2xx status, a body that is not JSON, or (OpenDART) an error status in an HTTP 200 body, including an unregistered or expired key. |
| 502 | `provider_unavailable` | Network error, timeout, or redirect from the provider. |
| 503 | `service_not_configured` | Neither `GORI_API_KEY` nor storage is available, or (Worker) the `DB` binding or another setting is missing or invalid. |
| 503 | `provider_not_configured` | Operator key: no platform key is stored for the tool's provider. |
| 503 | `storage_unavailable` | `/ready` could not reach the store. |

Provider error bodies are never forwarded to clients. Error codes are stable identifiers; translate them in presentation layers rather than changing them.

## Admin API

The admin API manages integrations, workspaces, API keys, provider credentials, members and history over HTTP, for the dashboard and for scripts. It is off unless `GORI_ADMIN_KEY` is set; with it unset every `/v1/admin/*` path answers `404 {"error":"not_found"}`.

Authenticate with `Authorization: Bearer <GORI_ADMIN_KEY>`. This key is separate from the tool-call key: `GORI_API_KEY` and workspace keys do not work here, and the admin key does not work on `/v1/tools`. Missing or wrong tokens return `401 {"error":"unauthorized"}`. Responses are JSON with `Cache-Control: no-store`. Writes need `Content-Type: application/json` (415 otherwise), valid JSON (400 `invalid_json`), and at most 4096 bytes (413 `payload_too_large`). There are no CORS headers: serve the dashboard from the same origin.

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /v1/admin/me` |  | `{ kind, actor, role }` |
| `GET /v1/admin/providers` |  | `[{ id, fields }]`: providers and the secret fields each needs |
| `GET /v1/admin/tools` |  | `[{ id, provider, title, summary, description, inputSchema }]`: the tool catalog, for choosing a key's scope and for a workspace integration's Tools section |
| `GET /v1/admin/workspaces?limit&cursor` |  | `{ items: [{ id, name, created_at }], next_cursor }` |
| `POST /v1/admin/workspaces` | `{ "name" }` | 201, the workspace |
| `GET /v1/admin/workspaces/{id}` |  | the workspace (`{ id, name, created_at, quota, rate_limits, integrations }`) with its `integrations` (`[{ id, kind, oauth_provider?, allowed, key_source, uses, platform_available }]`: `kind` `platform_key`, `own_key_only`, `oauth` or `custom_mcp`; `key_source` `platform`, `own` or null for automatic; `uses` is the key a call would use now, or for an OAuth integration the app a new connection would use: `own`, `platform` or `none`; `platform_available` is whether the operator has set the platform key, or a Gori app that grants a scope the integration's tools need), its `rate_limits` (`{ [provider]: { limit, used, source } }`, `used` counting this UTC minute, `limit` 0 meaning off, `source` `env` or `builtin`), and its `quota`: `{ limit, source, period, used, remaining, resets_at }` (`limit` is null without a limit; `source` is `workspace`, `env` or null) |
| `PATCH /v1/admin/workspaces/{id}` | `{ "name" }` | `{ id, name }`. Renames the workspace. Audited as `workspace.rename` with `{ from, to }`. |
| `PUT /v1/admin/workspaces/{id}/quota` | `{ "monthly_call_limit": 100 }` | the new `quota`. An integer from 0 to 2 147 483 647 sets the workspace limit; `null` follows the operator default. Audited as `quota.set`. |
| `PUT /v1/admin/workspaces/{id}/integrations/{provider}` | `{ "key_source": "platform" \| "own" \| null }` | `{ provider, key_source }`. `null` goes back to automatic (own key if set, else the platform key). For an OAuth integration it picks the app for new connections that do not send `oauth_app`: the workspace's own, the Gori app, or automatic (own app if set); `gmail` and `youtube` share Google's choice. `platform` not for `dart`. Audited as `workspace.integration.set` with `{ from, to }`. |
| `GET /v1/admin/integrations` |  | `[{ id, kind, oauth_provider?, access, platform_configured }]` for `kakao_search`, `naver`, `kakao`, `dart`, `gmail`, `youtube`, `instagram` and `mcp` (custom MCP servers). `kind` is `platform_key`, `own_key_only`, `oauth` or `custom_mcp` (no platform key, and no key source: `PUT .../integrations/mcp` is `400 invalid_input`); `access` is `public` or `private`, from `gori.config.js` (read-only: no route sets it). `oauth_provider` appears only on an integration that borrows another provider's app (`gmail` and `youtube`: `google`). For an `oauth` integration, `platform_configured` is true when its provider's app is stored with a scope one of its tools needs, so Google's app without `youtube.readonly` leaves `youtube` false. |
| `GET /v1/admin/integrations/{id}` |  | the same, for one integration |
| `PUT /v1/admin/integrations/{id}/key` | `{ "secrets": { … } }` | `{ id, platform_configured, updated_at }`, never the secret. Fields as for workspace credentials; only `kakao_search`. Audited as `integration.key.set`. |
| `DELETE /v1/admin/integrations/{id}/key` |  | `{ deleted: true }`; 404 `not_found` when none is stored. Audited as `integration.key.delete`. |
| `GET /v1/admin/workspaces/{id}/keys` |  | `[{ id, name, created_at, revoked_at, scope, expires_at, token_last4 }]` (`scope` null means all tools; `expires_at` null means never; `token_last4` is the token's last four characters, null for keys created before it was stored) |
| `POST /v1/admin/workspaces/{id}/keys` | `{ "name", "scope"?, "expires_at"? }` | 201, `{ id, name, created_at, scope, expires_at, token }`. The token appears only here. `scope`: a non-empty list of catalog tool IDs or `<prefix>.*`, no repeats; `expires_at`: a future ISO-8601 date (`2027-06-01`, read as UTC) or date-time with `Z` or an offset (`2027-06-01T09:00+09:00`), up to year 9999, stored in UTC. Anything else is 400 `invalid_input`. Audited as `api_key.create` with the scope and expiry. |
| `DELETE /v1/admin/workspaces/{id}/keys/{keyId}` |  | `{ id, revoked_at }`; repeating it succeeds |
| `GET /v1/admin/workspaces/{id}/credentials` |  | `[{ id, provider, label, key_id, created_at, updated_at }]`, never secrets. Each row is one key connection; a workspace may save any number per provider. |
| `POST /v1/admin/workspaces/{id}/credentials` | `{ "provider", "label", "secrets": { … } }` | 201, `{ id, provider, label, created_at, updated_at }`. `label` is 1–100 characters and unique per provider in the workspace (409 `label_taken`). Every key counts as a connection: `403 connection_limit_reached` when a plugin's limit refuses it; renaming or replacing one is never refused. Audited as `credential.set`. |
| `PATCH /v1/admin/workspaces/{id}/credentials/{credentialId}` | `{ "label"?, "secrets"? }` (at least one) | `{ id, provider, label, created_at, updated_at }`. Renames the connection, replaces its key, or both; secrets are checked against the connection's provider. 404 `not_found` for another workspace's id. Audited as `credential.set`. |
| `DELETE /v1/admin/workspaces/{id}/credentials/{credentialId}` |  | `{ id }`; 404 `not_found` when there is no such connection. Audited as `credential.delete`. |
| `POST /v1/admin/credentials/rotate` |  | `{ rotated, failed: [{ kind, workspace_id, provider, key_id }] }` (`kind` is `credential`, `platform_credential`, `oauth_provider`, `workspace_oauth_app`, `mcp_server`, `connection`, `sign_in_code` or `workspace_invite`; `workspace_id` is null for platform keys and provider apps); rotates credentials, platform keys, OAuth provider apps, workspace OAuth apps, connections, pending sign-in codes and open invite links; 200 even when some rows cannot be decrypted |
| `GET /v1/admin/oauth/providers` |  | `[{ id, title, configured, enabled, client_id, scopes, allowed_scopes, redirect_uri }]` for every built-in provider, never the secret. `redirect_uri` is what to register with the provider (null without `GORI_PUBLIC_URL`). |
| `PUT /v1/admin/oauth/providers/{provider}` | `{ "client_id", "client_secret"?, "scopes"? }` | the provider as listed. `client_secret` is required the first time and write-only (omitted keeps the stored one); `scopes` must be allowed for the provider (`openid` and `email` are always added). Audited as `oauth_provider.set` without the secret. `enabled` is ignored: whether workspaces can use the app is the Google integration's access. |
| `DELETE /v1/admin/oauth/providers/{provider}` |  | `{ provider }`; existing connections stop working until the app is configured again |
| `GET /v1/admin/workspaces/{id}/connections` |  | `[{ id, user_id, provider, label, account_ref, status, status_reason, scopes, last_error_code, expires_at, oauth_app, approval_signin, created_at }]`, every user's (`user_id` `''` for workspace accounts; `oauth_app` `platform` or `workspace`, null for connections made before workspace apps existed, which use the Gori app) |
| `GET /v1/admin/workspaces/{id}/oauth-apps` |  | `[{ id, title, configured, client_id, scopes, allowed_scopes, redirect_uri, connections }]`: the workspace's own OAuth app per provider, never the secret. `connections` counts the active connections made with it. |
| `PUT /v1/admin/workspaces/{id}/oauth-apps/{provider}` | `{ "client_id", "client_secret"?, "scopes"? }` | the app as listed, plus `reconnect`. Same rules as the Gori app. A different `client_id` marks the connections made with the old one `needs_reauth` (`status_reason` `oauth_app_changed`); `reconnect` says how many. Audited as `workspace.oauth_app.set` with `{ client_id, scopes, secret_changed, reconnect }`. |
| `DELETE /v1/admin/workspaces/{id}/oauth-apps/{provider}` |  | `{ provider, reconnect }`; its connections are marked `needs_reauth`. `404 not_found` without an app. Audited as `workspace.oauth_app.delete`. |
| `GET /v1/admin/workspaces/{id}/mcp-servers` |  | `[{ id, slug, name, url, auth, header_name, header_prefix, has_key, tools: [{ id, name, title, description }], created_at, updated_at }]`: the workspace's [custom MCP servers](#custom-mcp-servers), never the key |
| `POST /v1/admin/workspaces/{id}/mcp-servers` | `{ "name", "url", "auth"?, "api_key"?, "header_name"?, "header_prefix"? }` | `201`, the server as listed plus `skipped`. `auth` is `none` (default), `api_key`, which needs `api_key`, or `dcr_oauth`, which registers Gori with the server's authorization server and adds `provider` (`mcp:<id>`, for connecting accounts) and `oauth_client_id` to the listing (`409 oauth_not_configured` without `GORI_PUBLIC_URL`). Connects and lists the tools first: `502 mcp_server_unavailable` stores nothing; `409 name_taken` for a name another of the workspace's servers has. Audited as `workspace.mcp_server.create` with `{ name, host, auth, tools }` (the host only, never the URL's path or query) |
| `PATCH /v1/admin/workspaces/{id}/mcp-servers/{serverId}` | any of the fields above | the server as listed plus `skipped`. Omitted fields keep their value, an omitted `api_key` keeps the stored key, and `auth` `none` deletes it. Always reconnects and refreshes the tools, so `{}` is a refresh. Audited as `workspace.mcp_server.set` |
| `DELETE /v1/admin/workspaces/{id}/mcp-servers/{serverId}` |  | `{ id }`; its tools are gone at once (calls answer `404 unknown_tool`). Audited as `workspace.mcp_server.delete` |
| `GET /v1/admin/workspaces/{id}/webhook` |  | `{ url, events, enabled, created_at, updated_at }`: the workspace's [webhook](#webhooks), never the secret; `404 webhook_not_found` when it has none |
| `PUT /v1/admin/workspaces/{id}/webhook` | `{ "url", "events", "enabled"? }` | Creates or updates the webhook. `events` is a non-empty list of the event names above (not `webhook.test`); `enabled` defaults to `true` (an update keeps the current value). Creating answers the webhook plus `secret`, the only time it is shown; an update never returns it. Audited as `webhook.set` with `{ host, events, enabled, created }` (the host only) |
| `POST /v1/admin/workspaces/{id}/webhook/rotate-secret` |  | `{ secret }`: a new secret, replacing the old one at once. Audited as `webhook.rotate` |
| `POST /v1/admin/workspaces/{id}/webhook/test` |  | `{ delivery_id, status, last_status, last_error }`: stores a `webhook.test` delivery and sends it at once. A failed test is retried like any delivery (`status` `pending`); a disabled webhook gives `failed` with `subscription_disabled` |
| `GET /v1/admin/workspaces/{id}/webhook/deliveries?limit` |  | `[{ id, event_type, status, attempts, next_attempt_at, last_status, last_error, created_at, delivered_at }]`, newest first, `limit` 1–100 (default 20). No payloads |
| `DELETE /v1/admin/workspaces/{id}/webhook` |  | `204`; pending deliveries are dropped. Audited as `webhook.delete` |
| `POST /v1/admin/workspaces/{id}/connections/start` | `{ "provider", "label"?, "connection_id"?, "oauth_app"? }` | `{ connection_id, authorize_url, expires_at }`, as for a workspace key, for the workspace accounts (`connection_id` may only name a workspace account; `403 connection_limit_reached` when a plugin's limit refuses it). `403 integration_not_enabled` when the workspace may not use the provider; `409 oauth_app_not_configured` when its key source is `own` and it has no OAuth app |
| `PATCH /v1/admin/workspaces/{id}/connections/{connectionId}` | `{ "label" }` | `{ id, label }`; audited as `connection.rename` |
| `DELETE /v1/admin/workspaces/{id}/connections/{connectionId}` |  | `{ id }`; revokes the grant at the provider (best effort), then deletes; audited as `connection.delete` |
| `GET /v1/admin/workspaces/{id}/tool-policies` |  | `{ policies: [{ tool_id, default, approval, approver }], workspace_default, instance_default }` for the built-in write tools: `default` is what applies without a setting for the tool (workspace default, else `GORI_APPROVAL_DEFAULT`, else the tool's own), `approval` the effective one (`required` or `none`), `approver` who would approve it (`owner`, `members`, or `null` when it cannot be approved); `workspace_default` and `instance_default` are `required`, `none` or `null`. Action `workspace.approval_policy.read`. |
| `PUT /v1/admin/workspaces/{id}/tool-policies/{toolId}` | `{ "approval": "required" \| "none" \| null }` | `{ tool_id, approval }`. `null` follows the tool's default; anything else is `400 invalid_input`. Audited as `approval_policy.set`. Action `workspace.approval_policy.set`. |
| `PUT /v1/admin/workspaces/{id}/approval-default` | `{ "approval": "required" \| "none" \| null }` | `{ approval }`. The default for every write tool without its own setting; `null` clears it; anything else is `400 invalid_input`. Audited as `approval_policy.set` with `tool_id` `*`. Action `workspace.approval_policy.set`. |
| `PUT /v1/admin/workspaces/{id}/connections/{connectionId}/approval-signin` | `{ "approval_signin": "restricted" \| "quick" }` | `{ id, approval_signin }`. `restricted` (the default) forces a fresh provider login on every approval; `quick` lets the provider's existing session approve. A custom MCP connection is `400 invalid_input`. Audited as `connection.approval_signin.set`. Action `connection.approval_signin.set`. |
| `GET /v1/admin/workspaces/{id}/members` |  | `{ members: [{ user_id, email, name, role, added_by, created_at, last_sign_in_at, code }], invites: [{ id, email, name, url, expires_at, code }] }`. `name` is the person's display name, or null; show it in place of the email when set. `code` is the email's current sign-in code as `{ code, expires_at }`, or null when none is pending: for the operator only, so it can be passed on when email is off. |
| `POST /v1/admin/workspaces/{id}/members` | `{ "email", "name"? }` | 201 `{ user_id, email, name }`. Adds the person at once, with no invite. `name` is optional: trimmed, at most 100 characters, no control characters; anything else is `400 invalid_input`. The name is stored only when the person has none yet; a name they set is never replaced. Audited as `workspace.member.add` when the person was not already a member. A plugin's people limit may refuse the person (`member_limit_reached`, 403, nothing stored). |
| `DELETE /v1/admin/workspaces/{id}/members/{userId}` |  | `{ user_id }`. The operator may remove the last member; 404 `not_found` for a non-member. |
| `POST /v1/admin/workspaces/{id}/invites` | `{ "email", "name"?, "lang"? }` | `{ id, email, name, url, expires_at }`. `name` is optional: trimmed, at most 100 characters, no control characters; anything else is `400 invalid_input`; the email greets the invitee by it, and accepting gives it to a person who has no name yet. Replaces the email's open invite and emails the link when a provider is set. A plugin's people limit may refuse the email (`member_limit_reached`, 403, nothing stored). `409 public_url_not_configured` without `GORI_PUBLIC_URL`, and nothing is stored. |
| `DELETE /v1/admin/workspaces/{id}/invites/{inviteId}` |  | `{ id }`; 404 `not_found` when the invite is not open. |
| `GET /v1/admin/usage?workspace&since&until&by` |  | `[{ key, count, success, error, avg_duration_ms }]`; `by` is `day` (default), `tool`, `outcome`, `workspace` or `client` (no client is `unknown`) |
| `GET /v1/admin/executions?workspace&since&until&limit&cursor&id` |  | `{ items, next_cursor }`, newest first; each item has a `channel` (`http` or `mcp`) and a `client` (the caller's `User-Agent`, at most 200 characters, or `null`). `id` (an `execution_id` from a tool response) finds that one call whatever its age: `since` and `until` are ignored with it |
| `GET /v1/admin/audit?workspace&since&until&limit&cursor` |  | `{ items, next_cursor }`, newest first |

- `workspace` omitted means every workspace; `workspace=operator` selects operator rows.
- `since` and `until` accept `<n>d`, `<n>h`, a date (`2026-11-08`, UTC midnight) or a time with a zone (`2026-11-08T10:00:00Z`). `since` is inclusive and `until` exclusive.
- `limit` is 1–200 (default 50). Pass a response's `next_cursor` as `cursor` for the next page; it is opaque and stays valid as new rows arrive. A malformed cursor is `400 invalid_input`.
- A wrong method on a known path returns `405` with `Allow`.

Admin errors use `{ "error": code, "message": … }`; the message never includes secrets.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input` | A field, id, date, limit or cursor failed validation. |
| 403 | `forbidden` | Not returned to the operator. In the member dashboard: an action the member may not take (for example one a plugin refuses). |
| 404 | `not_found` | Unknown workspace, key, invite, member or path, or the admin API is off. |
| 409 | `credentials_not_configured` | The server has no `GORI_ENCRYPTION_KEYS`. |
| 409 | `provider_disabled` | The provider's OAuth app is not configured or not enabled. |
| 409 | `oauth_not_configured` | `GORI_PUBLIC_URL` is not set. |
| 409 | `public_url_not_configured` | `POST …/invites`: `GORI_PUBLIC_URL` is not set, so no invite link can be built. Nothing is stored. Listing members still works; invites then have a null `url`. |
| 409 | `label_taken` | Another connection of that provider in the workspace already has the label. |
| 409 | `workspace_limit_reached` | A plugin's workspace limit refused a new workspace (core sets none). |
| 403 | `connection_limit_reached` | Starting a connection or adding a key: a plugin's connection limit refused it (core sets none). |
| 403 | `member_limit_reached` | Inviting someone or adding a member: a plugin's people limit refused it (core sets none). Nothing is stored. |
| 409 | `name_taken` | Another custom MCP server in the workspace already has the name. |
| 404 | `webhook_not_found` | The workspace has no webhook. |
| 502 | `mcp_server_unavailable` | Saving a custom MCP server: it could not be reached, refused the key (401 or 403), answered with an error, or did not answer as MCP. The message says which, in fixed words; the server's own answer is never shown. |
| 500 | `credential_unavailable` | Stored credentials cannot be decrypted. |
| 500 | `internal_error` | Unexpected failure; no detail is returned. |

Example:

```sh
curl -X POST http://localhost:3000/v1/admin/workspaces \
  -H "Authorization: Bearer $GORI_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Acme"}'
```

## Member dashboard API

`/v1/dashboard/*` serves the member dashboard at `/dashboard/`, whose sign-in page is the site root: `GET /` and `HEAD /` return it when the member dashboard exists (other methods on `/`, and `/` without the member dashboard, behave as before). It exists only with storage and `GORI_PUBLIC_URL`, and needs no `GORI_ADMIN_KEY`; otherwise every path answers `404 {"error":"not_found"}`. A member signs in with an emailed code and gets a session cookie (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age=2592000`, no `Domain`). When `GORI_PUBLIC_URL` is https it is named `__Host-gori_session` and is `Secure`, so another subdomain cannot set one in its place; on http (local development) it is `gori_session`. Only the name for the current scheme is read, and a request carrying that cookie more than once counts as signed out (`401`). A session ends after 14 days without use or 30 days in all, whatever the cookie's age. Responses are JSON with `Cache-Control: no-store`; a missing or expired session is `401 unauthorized`.

Every state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`, sign-in included) needs `Content-Type: application/json` (415 `unsupported_media_type`) and an `Origin` header equal to the origin of `GORI_PUBLIC_URL` (403 `forbidden`). Bodies are capped at 4096 bytes.

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /v1/dashboard/sign-in` | `{ "email", "lang"? }` | `202 { "sent": true }` whether or not the email is known, so it does not reveal who is a member. A malformed email, or one with a control character, is `400 invalid_input`. A code is created and emailed only for a member of some workspace or an email with an open invite (or one a plugin lets in), and at most 5 requests per email per fixed 15-minute window (starting on the hour and every 15 minutes after) and 20 per UTC day are served (later ones are answered the same and send nothing). Requests for unknown emails are not counted. |
| `POST /v1/dashboard/sign-in/verify` | `{ "email", "code" }` | `{ user: { id, email, name }, workspaces }` and the session cookie. The code is 6 digits, valid 10 minutes, with at most 5 attempts; a wrong, expired or used-up code is `400 invalid_code`. |
| `POST /v1/dashboard/sign-out` |  | `204`, session deleted, cookie cleared. |
| `GET /v1/dashboard/me` |  | `{ user: { id, email, name }, workspaces: [{ id, name }] }`. `name` is the display name, or null. `workspaces` are the ones the person is on. A plugin may add fields and workspaces. |
| `PATCH /v1/dashboard/me` | `{ "name" }` | `{ id, email, name }`. Sets the signed-in person's display name: trimmed, at most 100 characters, no control characters. `""` or null clears it; a missing or invalid `name` is `400 invalid_input`. Audited as `user.name.set` with `{ name }`. |
| `GET /v1/dashboard/invites/{token}` |  | `{ workspace: { id, name }, email }` for an open invite addressed to the signed-in email. `404 invite_not_found` for an unknown, expired, revoked or used token; `403 invite_email_mismatch` for another email's. |
| `POST /v1/dashboard/invites/{token}/accept` |  | `{ workspace }`; the person becomes a member. Same errors. Audited as `workspace.invite.accept`. |
| `GET /v1/dashboard/providers`, `tools`, `oauth/providers` |  | The provider and tool catalogs (tools as in `GET /v1/admin/tools`) and the OAuth providers (without client ids). |
| `GET /v1/dashboard/workspaces/{id}` |  | The member's overview: `{ id, name, quota, rate_limits, integrations }`, with only the integrations the workspace may use. |
| `keys`, `credentials`, `oauth-apps`, `integrations/{provider}`, `connections`, `tool-policies`, `approval-default`, `connections/{connectionId}/approval-signin`, `mcp-servers`, `webhook` (and its `rotate-secret`, `test` and `deliveries`) under `/v1/dashboard/workspaces/{id}/` |  | The same operations, bodies and results as the matching [admin routes](#admin-api): API keys, workspace credentials, the workspace's own OAuth apps, its key source, OAuth connections, [custom MCP servers](#custom-mcp-servers) (adding one answers `200`, not `201`) and the [webhook](#webhooks). |
| `GET /v1/dashboard/workspaces/{id}/members` |  | `{ members, invites }` as for the admin route, without `code`. Invite `url`s are included. |
| `GET /v1/dashboard/workspaces/{id}/approvals?status=pending\|all&limit=&cursor=` |  | `{ approvals: [{ approval_id, status, tool_id, tool_title, approver, connection_id, connection_label, created_at, expires_at, decided_by, execution_id?, error? }], next_cursor }`: writes on the workspace's saved keys that wait for a member, newest first, never with their input. `pending` (the default) leaves out expired ones. Signed-in members only: the admin key has no approval routes. Action `workspace.approval.read`. |
| `GET /v1/dashboard/workspaces/{id}/approvals/{approvalId}` |  | One approval as above, plus `input` (the exact call) while it is pending. An expired one is settled `expired` on read. |
| `POST /v1/dashboard/workspaces/{id}/approvals/{approvalId}/approve` |  | Runs the write once, at once, with the API key that asked and on the saved key it pinned, then answers the approval (`approved` with `execution_id`, or `failed` with `error`). `409 approval_settled` when another member decided first or it expired. Audited as `approval.approved` with the member as actor and `decided_by`. Action `workspace.approval.decide`. |
| `POST /v1/dashboard/workspaces/{id}/approvals/{approvalId}/deny` |  | Settles it `denied`; nothing runs. `409 approval_settled` as above. Audited as `approval.denied`. |
| `DELETE /v1/dashboard/workspaces/{id}/members/{userId}` |  | `{ user_id }`. `409 last_member` when it would leave the workspace with none; the operator can still do that. |
| `POST /v1/dashboard/workspaces/{id}/invites` | `{ "email", "name"?, "lang"? }` | `{ id, email, name, url, expires_at }`, `name` as for the admin route. At most one open invite exists per workspace and email: a new one replaces the old. `403 member_limit_reached` when a plugin's people limit refuses it, as for the admin route. It is valid 7 days; its link is `<GORI_PUBLIC_URL>/dashboard/#/invite/<token>`, emailed when a provider is set. |
| `DELETE /v1/dashboard/workspaces/{id}/invites/{inviteId}` |  | `{ id }` |
| `GET /v1/dashboard/workspaces/{id}/usage?by&since&until` |  | The workspace's usage summary, the same rows as [`GET /v1/admin/usage`](#admin-api) (`by` is `day`, `tool`, `outcome`, `workspace` or `client`), for that workspace only. The dashboard's activity heatmap reads `by=day&since=365d`. |
| `GET /v1/dashboard/workspaces/{id}/executions?since&until&limit&cursor&id` |  | `{ items, next_cursor }`, newest first: the workspace's tool calls, the same items, paging and `id` lookup as [`GET /v1/admin/executions`](#admin-api). Only the path picks the workspace; a `workspace` query value is ignored, and an id from another workspace finds nothing. |

Members reach only workspaces they belong to: any other workspace, and one that does not exist, answer the same `404 workspace_not_found`. Operator-only routes (quota, renaming, integration access, platform keys, usage, audit, adding members directly) are not available to members. Errors use `{ "error": code, "message"? }` (`message` is optional: rely on `error`) and the admin codes where they apply, plus:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_code` | The sign-in code is wrong, expired or out of attempts. |
| 403 | `invite_email_mismatch` | The invite is for a different email than the signed-in one. |
| 404 | `invite_not_found` | The invite token is unknown, expired, revoked or already used. |
| 404 | `workspace_not_found` | The workspace does not exist or the member does not belong to it. |
| 409 | `last_member` | A member tried to remove the workspace's last member. |
