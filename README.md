# Gori (고리)

![Gori 고리 — Korean services. Connected to your agents. AI 에이전트를 현실 세계와 잇는 고리.](docs/assets/banners/readme-banner.png)

**Korean services. Connected to your agents.**

[Docs](docs/) · [Connecting agents](docs/agents.md) · [API](docs/api.md) · [Writing an integration](docs/integrations.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/NYT87/gori)

*The integration loop for autonomous agents.*

## Why Gori?

In Korean, **고리** (*go-ree*) means a ring or a link: a small piece that connects things into something larger. It is an everyday word with a familiar shape in software—hooks that catch events, chains of tools, and agents that observe, act, and loop again.

Gori takes its name from that connection. An agent can decide what to do, but carrying out that decision means reaching real services: finding a place through Kakao, adding an event to a Naver calendar, or eventually working with the tools a Korean business uses every day. Each integration is another link between intent and action.

The idea is simple: developers should be able to assemble those links and run them on infrastructure they control. Korean services are the starting point; an English-first interface with Korean localization makes the platform approachable to developers working across languages.

> AI 에이전트를 현실 세계와 잇는 고리.  
> A link between AI agents and the real world.

## What is Gori?

The tool layer for AI agents that need Korean services. Gori exposes Naver, Kakao, and more as typed tools with JSON Schemas and stable error codes, so an agent can discover and call them directly; the same HTTP API also works without an agent. Agents connect through an MCP server (`/mcp`) or tool calling over HTTP (see [Connecting agents](docs/agents.md)). Self-hosting first, with an English-first operator dashboard (Korean supported). A future managed SaaS offering will use the same integration core.

## Product direction

Gori is an open-source platform that developers can deploy on their own Cloudflare account or Docker infrastructure. The shared core will include integrations, connections, API keys, usage reporting, and the dashboard. Hosted subscriptions and billing will remain optional modules; self-hosted deployments will not require a Gori cloud account.

Execution, usage metering, quota policy, and billing have separate responsibilities, initially within one application. See [the architecture](docs/architecture.md) for the boundaries and roadmap. The repository is licensed under the [Apache License 2.0](LICENSE).

## Core, Vault, and Hub

The planned platform has three complementary capabilities, delivered together as a self-hostable application rather than three required services:

| Module | Purpose | Status |
| --- | --- | --- |
| **Gori Core** | Discover tools, validate inputs, authorize execution, and call provider APIs. | Initial runtime implemented in `packages/core`. |
| **Gori Vault** | Manage encrypted credentials and OAuth connections, including refresh and revocation. | Per-workspace provider keys (several labelled keys per provider, picked per call with `connection`) and OAuth connections (several accounts per workspace, each connection belonging to one integration with its own permissions within its OAuth app's; Google accounts connected to Gmail and to YouTube separately (YouTube writes cost 50 quota units each; use the workspace's own Google app), Instagram Business and Creator accounts with Instagram read, publishing and comment tools, and Kakao and Naver Login accounts with profile, KakaoTalk calendar, messages and friends, and Naver calendar tools) are stored encrypted (Node deployments), with provider apps configured in the dashboard; token refresh is automatic and connections can be revoked. |
| **Gori Hub** | Organize versioned connectors, tool schemas, setup instructions, and compatibility information. | Planned; two tool definitions currently live in the core. |

Usage reporting and configurable quotas belong in the shared platform. Future SaaS billing will consume usage records through an optional module, keeping payment services out of connector execution.

## Current scope

An initial API with Kakao place search, OpenDART disclosures, financial statements, dividends, people and shareholdings, and Kakao and Naver Login account tools (profile, friends, calendar reads; KakaoTalk message, Kakao calendar and Naver calendar writes). Shared Web Fetch code runs in Cloudflare Workers and a standalone Node Docker container. No build step; npm workspaces link the shared core. PostgreSQL support uses the `pg` driver, a locked dependency of the Node server.

This is a foundation: a typed SDK and billing are not implemented; workspace members (signing in with an emailed code to their own dashboard), OAuth connections (Google: Gmail with write tools (send, forward, drafts, labels, trash) and YouTube with write tools (playlists, videos, comments); Instagram: reads, publishing and comment moderation (publishing needs Meta app review); Kakao and Naver Login, with read tools and a few write tools: KakaoTalk messages, Kakao and Naver calendar events) and limits (a monthly call quota per workspace, set in the dashboard or by an environment default, and per-minute provider limits) are. Built-in write tools can be held for the account owner's approval (a fresh provider sign-in in their own browser) before they run. They run at once by default: turn approval on per tool or per workspace in the dashboard, or for the whole instance with `GORI_APPROVAL_DEFAULT=required`; see [Write approvals](docs/operations.md#write-approvals). Agents and IDEs connect over MCP (`/mcp`, stateless Streamable HTTP) with the same keys as the HTTP API. Each workspace can have one signed webhook (Standard Webhooks) for connection and approval events, delivered with retries by a background job that runs every minute (see [Webhooks](docs/api.md#webhooks)). Where the Custom MCP integration is public (the default), a workspace's admins and members can also add its own remote MCP servers (no authentication, an API key, or OAuth with dynamic client registration, where each user connects their own account) in the dashboard, and their tools appear next to the built-in ones (see [Custom MCP servers](docs/api.md#custom-mcp-servers)). Storage is required (SQLite or PostgreSQL on Node/Docker, D1 on Cloudflare): `gori.config.js` lists the integrations and makes each public or private, an admin enters platform keys in the dashboard, workspace API keys authenticate requests (optionally limited to chosen tools and given an expiry), each workspace has its own encrypted provider credentials, and an operator dashboard and admin API manage them.

## Local development

Requires Node.js 24 or later.

```sh
npm ci
cp .env.example .env
mkdir -p data
# Set GORI_API_KEY and GORI_ADMIN_KEY (each at least 32 characters: openssl rand -hex 32) and
# GORI_ENCRYPTION_KEYS (npm run admin -- encryption-key generate) in .env. It already uses SQLite in ./data.
npm run dev
npm test
npm run check
```

Then open `http://localhost:3000/admin/`, sign in with `GORI_ADMIN_KEY`, and on the **Integrations** page enter an integration's platform key. Which integrations run, and whether each is `public` (every workspace, the default) or `private`, is set in [`gori.config.js`](docs/configuration.md#startup-config-goriconfigjs); provider keys are never read from the environment. Use your Kakao application's REST API key for Kakao Search; enable the Local API in the Kakao console. OpenDART has no platform key: each workspace enters its own, because OpenDART's terms forbid sharing a key.

```sh
curl http://localhost:3000/health
curl http://localhost:3000/v1/tools -H "Authorization: Bearer $GORI_API_KEY"
curl http://localhost:3000/v1/tools/kakao_search.search_places/execute \
  -H "Authorization: Bearer $GORI_API_KEY" \
  -H 'Content-Type: application/json' -d '{"query":"성수 카페"}'
```

These examples assume `GORI_API_KEY` is also set in your shell. Execution returns `{ "data": <provider JSON> }`. Errors return `{ "error": <code> }`. The catalog includes JSON input schemas and Korean descriptions.

## Docker

```sh
docker build -t gori .
docker run --rm --env-file .env -p 3000:3000 gori
```

The container runs as a non-root user. Put HTTPS termination in front of it for remote use. It needs storage: mount a volume for the SQLite file (`-v gori-data:/app/data` with `GORI_SQLITE_PATH=/app/data/gori.sqlite`), or use Docker Compose with PostgreSQL below. The image reads `/app/gori.config.js`; mount your own file there to change the integrations or their access (see [Configuration](docs/configuration.md#startup-config-goriconfigjs)).

## Docker Compose with PostgreSQL

Set `GORI_API_KEY` (at least 32 characters), `POSTGRES_PASSWORD` and `GORI_ENCRYPTION_KEYS` in `.env` (start from `.env.example`), then run:

```sh
docker compose up --build -d
docker compose logs -f gori
docker compose down
```

Compose runs PostgreSQL 18 with a named persistent volume and no published database port. Gori waits for database health, applies checksum-checked migrations, and exposes port 3000 on localhost. `/ready` checks database connectivity; `/health` remains a liveness endpoint. Database data survives `docker compose down`; adding `-v` deletes the volume.

The Node app selects storage with `GORI_STORAGE`: `sqlite` (requires `GORI_SQLITE_PATH`; the parent directory must exist) or `postgres`. It is required: without it the server refuses to start. For PostgreSQL, use `DATABASE_URL` for an external database, or standard `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSWORD` settings; `npm ci` installs the driver. Startup fails with the underlying error if storage cannot be opened. Configure verified TLS for remote database connections as required by your provider.

Storage also requires `GORI_ENCRYPTION_KEYS` (generate with `npm run admin -- encryption-key generate`). With storage enabled, workspace API keys authenticate requests and use that workspace's own provider credentials. Manage them with the operator CLI:

```sh
npm run admin -- workspace create "Acme"
npm run admin -- key create <workspaceId> agent          # the token is shown once
echo '{"restApiKey":"..."}' | npm run admin -- credential add <workspaceId> kakao_search
npm run admin -- credential list <workspaceId>
npm run admin -- credential rotate                        # after adding a new first key to GORI_ENCRYPTION_KEYS
```

Usage and history are recorded for every authenticated tool call and admin action:

```sh
npm run admin -- usage --by tool --since 30d              # counts, successes, errors, average ms
npm run admin -- executions --workspace <workspaceId> --limit 20
npm run admin -- audit --since 7d
npm run admin -- usage prune --before 2026-01-01          # deletes old execution rows
npm run admin -- audit prune --before 2026-01-01          # deletes old audit events
```

In Docker Compose, run `docker compose exec gori node apps/server/src/admin.js <command>`. Secrets are read from stdin or a hidden prompt, never from arguments, and are never printed.

The same operations are available over HTTP for the dashboard and scripts, and the dashboard is served at `/admin/` on the same port (see below). Set `GORI_ADMIN_KEY` (at least 32 characters, different from `GORI_API_KEY`) to enable `/v1/admin/*`; leave it unset to keep it off. See the [admin API reference](docs/api.md#admin-api).

### Dashboard

With `GORI_ADMIN_KEY` set, open `http://localhost:3000/admin/` and sign in with that key. The dashboard manages integrations (their platform keys; who may use each is set in `gori.config.js`), workspaces, API keys and provider credentials, and shows usage, executions and the audit log, in English or Korean, in light or dark. It is served by the same Node server (no extra service or build step) and is off whenever the admin API is off. The key is kept only for the life of the browser tab.

### Members

With storage and `GORI_PUBLIC_URL` set, workspace members get their own dashboard at `/dashboard/` (no admin key needed). They sign in with a code emailed to them, accept invites, and manage their workspace's API keys, credentials, connections and members; quota and platform settings stay with the operator. Set `GORI_EMAIL_PROVIDER` (`resend`, or `mailpit` with `docker compose --profile dev up`) to send the emails; without one, the operator reads codes from the admin API, and `GORI_ENV=development` logs them. See [operations](docs/operations.md#members-and-sign-in).

The `pg` driver and its transitive dependencies are pinned in `package-lock.json`. The Docker image and Compose stack have been verified locally: health, readiness, migrations, restart, database outage recovery, and startup failure reporting.

## Cloudflare Workers

**Deploy to Cloudflare.** The button above copies this repository into your GitHub account, creates the D1 database from
`wrangler.jsonc` (it writes the new `database_id` into your copy), and builds with Workers Builds. It asks for the Worker's
secrets, listed in `.dev.vars.example`:

| Secret | Value |
| --- | --- |
| `GORI_API_KEY` | At least 32 characters: `openssl rand -hex 32` |
| `GORI_ADMIN_KEY` | At least 32 characters, different from `GORI_API_KEY`: `openssl rand -hex 32` |
| `GORI_ENCRYPTION_KEYS` | `id:base64key` with a 32-byte key: `echo "k1:$(openssl rand -base64 32)"`. Keep a copy: without it saved credentials cannot be read. |

The deploy command is the root `npm run deploy` (`npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`), so every
push to your copy applies new migrations before it deploys; keep it when the setup page shows it. If the setup page also lists
the variables of `.env.example`, those are for Node and Docker: leave them empty. After the first deploy, add `GORI_PUBLIC_URL`
(your Worker's origin, such as `https://gori.<account>.workers.dev`) as a secret or variable before connecting OAuth accounts or
inviting members, and the email settings from [Configuration](docs/configuration.md) for member sign-in.

**By hand.** Install the Cloudflare Wrangler CLI and authenticate. Create the D1 database and put its id into `wrangler.jsonc` (replacing the placeholder `database_id`), then:

```sh
npx wrangler d1 create gori
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put GORI_API_KEY           # at least 32 characters: openssl rand -hex 32
npx wrangler secret put GORI_ENCRYPTION_KEYS   # generate with: npm run admin -- encryption-key generate
npx wrangler secret put GORI_ADMIN_KEY         # at least 32 characters: openssl rand -hex 32
npx wrangler deploy
```

Apply migrations before every deploy that adds one. Gori 1.0.0 starts from the initial migration `packages/storage/migrations/0001_initial.sql`, and later releases add numbered files after it; a database (D1, SQLite or PostgreSQL) created by a pre-1.0 build has no upgrade path and must be recreated. The admin dashboard is at `/admin/`, where provider keys are entered; Wrangler bundles `gori.config.js`, so redeploy after changing it. Set `GORI_PUBLIC_URL` too before connecting OAuth accounts. The D1 binding is required: without it every request answers 503.

### Updating your deployment

Updates never arrive on their own: a deployment runs the code in its own repository until you bring a new release in.

- **Deployed with the button.** The button made a copy of this repository in your account, not a fork, so it has no link back here. Bring a release in and push it; Workers Builds then runs `npm run deploy`, which applies new migrations before deploying:

  ```sh
  git remote add upstream https://github.com/NYT87/gori.git
  git pull upstream main     # add --allow-unrelated-histories the first time if your copy started without this history
  git push
  ```

  Your copy changed `database_id` in `wrangler.jsonc`; keep your value if a pull conflicts on that line.
- **Want easy updates? Fork instead.** Fork this repository, create the D1 database once (`npx wrangler d1 create gori`, then put its id in your fork's `wrangler.jsonc`), and connect the fork to Workers Builds in the Cloudflare dashboard with `npm run deploy` as the deploy command. Updating is then GitHub's **Sync fork** button.
- **Deployed by hand.** `git pull`, then `npm run deploy` (or the `migrations apply` and `deploy` commands above).
- **Docker and Node.** Pull the new image (`ghcr.io/nyt87/gori:<version>` or `:latest`) or the new code and restart; see below.

**How migrations run.** Migrations are numbered SQL files in `packages/storage/migrations/`, and each database records the ones it has applied, so an update applies only the new ones, in order, once.

- **D1 (Workers):** `wrangler d1 migrations apply DB --remote` (part of `npm run deploy`) applies them and tracks them in D1's `d1_migrations` table. It runs before the new Worker deploys, so for a moment the old Worker runs against the new schema. Gori writes migrations additively where it can so the old code keeps working; a release whose migration cannot be additive says so in its notes. If the migration step fails, nothing deploys.
- **SQLite and PostgreSQL (Node, Docker):** the server applies new migrations at startup, before it serves requests, and checks each applied file's checksum. An edited migration stops startup with a checksum error.
- **Release notes:** a release that needs more than a deploy says so in [Schema changes and upgrades](docs/operations.md#schema-changes-and-upgrades), for example per-integration connections (`0002`), which turns existing Google connections into Gmail connections and changes `POST /v1/connections/start`.
- **Back up first:** D1 has Time Travel (`npx wrangler d1 time-travel info DB`) to restore to a point before the update; for PostgreSQL and SQLite see [Operations](docs/operations.md).

For local Workers development, copy `.dev.vars.example` to `.dev.vars` (ignored), fill it in and run `npx wrangler dev`. Wrangler is not pinned in this repository. The Worker bundles with Wrangler 4 (`npx wrangler deploy --dry-run`); it has not been verified against a live D1 database in this environment.

## Structure and development

- `packages/storage/` (`@gorihq/storage`): workspace and hashed API-key persistence, shared migrations, SQLite, D1, and PostgreSQL adapters. See [storage setup and limitations](packages/storage/README.md).
- `packages/core/` (`@gorihq/core`): shared HTTP API, the integration contract and tool catalog, and tool execution; tests live in `test/` within this package.
- `packages/integrations/` (`@gorihq/integrations`): the built-in integrations (Kakao Search, OpenDART, Gmail, YouTube, Instagram, Kakao, Naver), one folder each.
- `packages/integration-kit/` (`@gorihq/integration-kit`): the kit for writing an integration in its own package: core's contract checks, a fake `fetch` and a Web-APIs-only check. See [writing an integration](docs/integrations.md).
- `apps/server/` (`@gorihq/server`): standalone Node HTTP adapter used by Docker.
- `apps/worker/` (`@gorihq/worker`): Cloudflare entry point (D1 store, admin API, dashboard) and its tests.
- `apps/dashboard/` (`@gorihq/dashboard`): the operator and member dashboards, plain static files.
- `docs/`: [connecting agents](docs/agents.md), [architecture and roadmap](docs/architecture.md), [HTTP API](docs/api.md), [configuration reference](docs/configuration.md), [operations](docs/operations.md), and the [development guide](docs/development.md).
- Root `gori.config.js`: the startup config (the integrations and their access). Root `Dockerfile` and `wrangler.jsonc`: deployment configuration.

Run commands from the repository root. `npm ci` installs workspace links from the lockfile; `npm test`, `npm run check`, `npm run lint` and `npm run format:check` run checks across workspaces. To target one package, use `npm test --workspace=@gorihq/core`. Root `npm run dev` and `npm start` load the root `.env` file and run the Node app.

Both apps import `@gorihq/core` through its public exports. Keep shared code independent of deployment apps. The dashboard lives in `apps/dashboard` (plain static files, English with Korean localization). Usage and billing modules will be separated when implemented, without requiring separate deployments.

Use ES modules, two-space indentation, and descriptive names. Keep provider calls behind the shared runtime boundary. Test error paths and credential isolation when adding integrations. Real provider calls require credentials and are not exercised by the automated suite.

## Provider references

- [Kakao Local API](https://developers.kakao.com/docs/en/local/dev-guide)
- [OpenDART guide](https://opendart.fss.or.kr/guide/main.do)
- [Cloudflare Fetch handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/fetch/)

## Releases

CI (`.github/workflows/ci.yml`) runs two jobs on every push to `main` and every pull request, forks included: `lint` (`npm run lint` and `npm run format:check`) and `test` (`npm run check` and `npm test` against PostgreSQL 18). A repository ruleset on `main` requires a pull request with both checks passing and blocks direct and force pushes. Release-please's pull requests get no CI run (they are opened with the workflow's own token), so a repository admin merges them with the ruleset's pull-request bypass.

Every package has its own semver version, all starting at 1.0.0. `.github/workflows/release.yml` runs release-please on every push to `main`; the npm and Docker jobs run only when that push created a release, that is the merge of a release pull request:

- **npm.** After `npm ci`, `npm run check` and `npm test`, each published package whose `package.json` version is not on npm yet is published with provenance, in dependency order: `@gorihq/core`, `@gorihq/storage`, `@gorihq/integrations`, `@gorihq/integration-kit`, `@gorihq/dashboard`. Only what the release bumped is published. It uses npm trusted publishing, with no token: each package's trusted publisher on npmjs.com allows `npm publish` from `NYT87/gori`'s `release.yml`, and the job's `id-token: write` permission lets npm exchange the run's identity for a one-time credential. A fork that opts in with `GORI_RELEASE` publishes under its own npm scope and trusted publishers.
- **Docker.** When `@gorihq/server` was released and `ghcr.io/nyt87/gori:<@gorihq/server version>` is not in ghcr yet, the image is built and pushed with that tag and `:latest`. `@gorihq/server` is not published to npm.
- **release-please** ([release-please](https://github.com/googleapis/release-please), manifest mode, `release-please-config.json` and `.release-please-manifest.json`, `node-workspace` plugin) reads Conventional Commits and opens a release pull request; merging it bumps the versions, changelogs and dependency ranges between the packages (and core's `SERVER_VERSION` in `src/mcp.js`) and tags each package (`core-v1.1.0`). That merge is the push that publishes. `@gorihq/worker` is not published; it is versioned only so the plugin keeps its dependency on core in step.

The manifest records 1.0.0 for every package, so release-please bumps from there. No `bootstrap-sha` is set: the history starts with one initial commit, which is not a Conventional Commit, so release-please finds nothing to release in it, and a commit cannot name its own hash anyway. Release jobs run only in `NYT87/gori` unless a fork sets the `GORI_RELEASE` variable (and its own registry credentials). A breaking change to the plugin interface or the integration contract is a major version of `@gorihq/core`; a breaking change to the integration contract also raises its `CONTRACT`.

## License

Gori is licensed under the **Apache License 2.0** (`Apache-2.0`), copyright NYT87. See [LICENSE](LICENSE) for the full terms. This applies to the repository's original code and documentation unless explicitly noted otherwise; third-party components retain their own licenses.
