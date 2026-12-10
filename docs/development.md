# Development guide

Node 24 or later. Run everything from the repository root.

```sh
npm ci                       # install workspace links from the lockfile
npm run dev                  # Node server with --watch, loads .env
npm test                     # all workspace test suites (node --test)
npm run check                # syntax check every entry point
npm run lint                 # ESLint across every workspace
npm run format               # rewrite JS files with Prettier
npm run format:check         # report unformatted files without changing them
npm test --workspace=@gorihq/storage
```

No build step or bundler. Prettier formats every `.js` and `.mjs` file (`.prettierrc.json`: single quotes, two-space indentation, 80 columns) and ESLint (`eslint.config.js`) checks them; both are root dev dependencies, and CI fails on any lint error or unformatted file. ESLint also rejects `node:*` and `pg` imports in `packages/core/src`, `packages/integrations/src`, `apps/worker/src`, the storage modules the Worker loads and `gori.config.js`. Vendored files in `apps/dashboard/public/vendor/` are left alone. Use ES modules and descriptive names.

`npm ci` (or `npm install`) also points git at `.githooks/`, whose pre-commit hook runs Prettier and ESLint on the staged `.js` and `.mjs` files and blocks the commit if either fails. It checks the working-tree copy of each staged file. The hook is a convenience: `git commit --no-verify` skips it, and CI's `lint` job is the check that counts.

The one-time reformat is listed in `.git-blame-ignore-revs`. To skip it in `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs` once; GitHub's blame view skips it already.

## Layout

| Path | Package | Role |
| --- | --- | --- |
| `packages/core` | `@gorihq/core` | Portable request handler, the integration contract and catalog (`src/catalog.js`), OAuth styles, tool execution, custom MCP servers. Web APIs only. |
| `packages/integrations` | `@gorihq/integrations` | The built-in integrations, one folder each (`kakao_search`, `dart`, `gmail`, `youtube`, `instagram`, `kakao`, `naver`): an `index.js` with the integration object and, where there is one, the provider calls in `api.js`. Web APIs only. |
| `packages/integration-kit` | `@gorihq/integration-kit` | The kit for writing an integration in its own package: core's contract checks (`defineIntegration`, `checkIntegration`, `CONTRACT`), and for tests a recording `fakeFetch` and `checkWebOnly`. See [Writing an integration](integrations.md). |
| `packages/storage` | `@gorihq/storage` | Store contract, migrations, SQLite, PostgreSQL, and D1 adapters. |
| `apps/server` | `@gorihq/server` | Node HTTP adapter used by Docker. Opens storage, adds `/ready`, handles signals. |
| `apps/worker` | `@gorihq/worker` | Cloudflare Worker entry point: D1 store, admin API, dashboard from Static Assets. |
| `apps/dashboard` | `@gorihq/dashboard` | Operator dashboard (`/admin/`) and member dashboard (`public/member/`, served at `/dashboard/`, with its sign-in page `public/signin/` at `/`): static files in `public/` (plain ES modules, no build step), a vendored design-system copy in `public/vendor/`, and its tests. |
| `gori.config.js` | | The startup config: the integrations a deployment runs and their access, imported by the server, the admin CLI and the Worker. |
| `docs/` | | Architecture, API, configuration, operations, this guide. |

Shared packages never import application code. Applications import packages only through their `exports` map.

## Test matrix

| Suite | What it covers | Needs |
| --- | --- | --- |
| `packages/core/test` | Routing, auth, validation, execution with a fake `fetch`, error redaction, and the integration startup checks (`catalog.test.js`). `npm test` preloads `test/setup.js`, which installs the built-in integrations | Nothing |
| `packages/integrations/test` | Each integration's input parsing and provider calls with a fake `fetch`, error mapping, and its catalog entries | Nothing |
| `packages/integration-kit/test` | The kit's checks against a fixture integration (the README's), core's errors reaching the author, `fakeFetch`, `checkWebOnly` | Nothing |
| `apps/worker/test` | Worker on a D1 double: admin, workspace keys, quotas, executions, fail-closed setup, `/ready`, dashboard assets, and that nothing it imports uses `node:` modules | Nothing |
| `packages/core/test` (members) | `dashboard-account.test.js` and `dashboard-workspace.test.js` (member API: sign-in, sessions, CSRF, invites, tenant boundary), `admin-members.test.js` (admin member routes), `email.test.js` (mailer, messages, `checkEmailConfig`) | Nothing |
| `packages/storage/test/members.test.js` | Members, invites, sign-in codes, sessions and their rotation, on every adapter | Nothing |
| `apps/dashboard/test` | Router, API client, i18n catalogs (en and ko have identical keys, every `t('…')` key exists), the no-`innerHTML` scan, the vendored design-system manifest, and every view against a fake admin API with `jsdom` (a dev-only dependency) | Nothing |
| `apps/server/test/static.test.js` | The `/admin` and `/dashboard` static handlers: content types, security headers, ETags, path-traversal attempts, symlinks, and that it is off without the admin key | Nothing |
| `packages/storage/test/storage.test.js` | Real SQLite persistence, D1 contract double, migration loader, `openStore` selection | Nothing |
| `packages/storage/test/postgres.test.js` | Placeholder translation, migration transaction and rollback with a mock pool | Nothing |
| `packages/storage/test/postgres.integration.test.js` | Live migrations and persistence | `GORI_TEST_POSTGRES_URL` |
| `packages/core/test/plugins.test.js`, `apps/dashboard/test/plugins.test.js` | A test plugin per plugin point, on real SQLite and the dashboard in `jsdom` | Nothing |
| `packages/storage/test/extension.test.js` | Store extension and extra migration folders on SQLite, `assemble-migrations` output; live PostgreSQL case | `GORI_TEST_POSTGRES_URL` for the live case |

Real provider calls are never made by the suite, and neither are real emails: the mailer takes an injected `fetch`. For manual runs, `docker compose --profile dev up` starts Mailpit and `GORI_ENV=development` logs codes and links when no provider is set (see [operations](operations.md#members-and-sign-in)).

## Adding an integration

An integration is one object, exported by default from its own module. A deployment lists its integrations in the startup config, `gori.config.js` at the repository root (see [Configuration](configuration.md#startup-config-goriconfigjs)), which also sets each one `public` or `private`. Core checks the config at startup (`useIntegrations` in `packages/core/src/catalog.js`, called by `createHandler(env, { integrations })` and by the server, Worker and admin CLI, which all import `gori.config.js`, before their configuration checks) and refuses to start on the first problem.

```js
export default {
  id: 'acme',                              // lower-case letters, digits and _; not mcp
  contract: 1,                             // optional: the contract major it was written for (CONTRACT in catalog.js)
  kind: 'platform_key',                    // oauth | platform_key | own_key_only
  name: { en: 'Acme', ko: '애크미' },
  description: { en: 'Read things from Acme.', ko: '애크미의 물건을 읽습니다.' },  // optional
  // hint: { en, ko }                      // optional: own_key_only, a note on the operator's integration page
  credentials: [{ name: 'apiKey', label: { en: 'API key', ko: 'API 키' }, hint: { en: 'From the Acme console.', ko: '애크미 콘솔에서 발급합니다.' } }],
                                           // key kinds: the secret fields of a key; a field is a name, or { name, label?, hint? }
  // oauth: { id?, title, authUrl, tokenUrl, userinfoUrl?, revokeUrl?, allowedScopes, baseScopes?, scopeSeparator?, pkce?,
  //          style?, authParams?, reauthParams?, approvalParams?, name?, hint? }  (oauth kind instead of credentials)
  tools: [{
    id: 'acme.get_thing', access: 'read',  // writes add approval: 'required' | 'none', and destructive: false when they are not
    title: 'Acme thing', summary: 'Read one thing.', description: '물건 조회',
    input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    output: { type: 'object', properties: { id: { type: 'string' } } },
    parse: input => (typeof input.id === 'string' ? { id: input.id } : null),
    run: async ({ input, secrets, fetch }) => ({ status: 200, data: {}, providerAttempts: 1 }),
  }],
};
```

- **Contract.** `CONTRACT` in `catalog.js` is the contract major this core supports. An integration declaring another `contract` is refused at startup; one declaring none is taken as the current one. Outside this repository, write and test an integration with `@gorihq/integration-kit`; see [Writing an integration](integrations.md) for the rules and the trust model.
- **Tools.** `id` is `<integration id>.<action>`, unique across every integration (and so is its MCP name, the id with `.` as `_`, at most 64 characters). `summary` is one English sentence, `description` Korean. `input` is a strict object schema without `connection`: core adds the optional `connection` input to every tool and splits it off before `parse`. `output` names the main top-level fields and stays open (no `required`, extra fields allowed). A write declares `approval`; `required` is allowed on a key integration (workspace members approve) or on an OAuth provider with `reauthParams` or `approvalParams` (the owner signs in again).
- **parse and run.** `parse(input)` returns the validated input or `null` (`invalid_input`). `run` receives only `{ input, fetch }` plus the resolved connection's `token` (oauth) or saved key's `secrets` (key kinds), never the store or the environment, and returns `{ status, data }` or `{ status, error }` with `providerAttempts` (1 once a request was sent). Map provider failures to stable snake_case codes and never forward a provider's body. Never store or cache the response body (see [Provider rules](architecture.md#provider-rules)).
- **OAuth.** The provider is data. `style` picks one of the variations `packages/core/src/oauth/flow.js` handles: omitted is standard OAuth 2 (account from the OIDC user info's email or sub, RFC 7009 revoke); `kakao` reads Kakao's numeric id and nickname and unlinks with a live access token; `naver` sends the state on the exchange, reads Naver's profile and revokes the refresh token with the client's credentials; `instagram` exchanges for a long-lived token that refreshes itself, with no user info or revoke. Provider-wide parameters are data: `authParams` on every sign-in (Google's offline access), `reauthParams` to force a new login and `approvalParams` for an account picker on approval sign-ins. A provider needing another variation is a change to core. Integrations that share accounts and an app pass the same provider object with its own `id` (Gmail and YouTube both use `google` from `packages/integrations/src/google.js`); `scope` on a tool names the scopes, from `allowedScopes`, a connection needs.
- **Dashboard.** Both dashboards need no change: they read the integration's metadata from their `config.json` (`integrations` and `oauth_providers`, built by `integrationInfo` in `catalog.js`; names, kinds, key fields and hints, never a secret) and its tools from `/tools`. The approval pages and MCP instructions name it from the same catalog. Every `{ en, ko }` text is optional except `name`: `description` heads its workspace page; `hint` is a note on the operator's page of an `own_key_only` integration (OpenDART's terms); a credential field's `label` (default: its name) and `hint` (where to find the value) are shown on the key forms; `oauth.name` names a provider shared under another id (Google), otherwise the provider takes its integration's name; `oauth.hint` is a note on its OAuth app form (Naver: no scopes to choose). Icons are the name's first letter until logos are added.
- **Built-ins.** Add a folder under `packages/integrations/src/`, list it in `src/index.js` (the order is the order of the tool listings; the default `gori.config.js` lists them all), and add tests in `packages/integrations/test` for the success path, invalid input, and provider failure. Integrations use Web APIs only, since the Worker runs them. Document the tools in [api.md](api.md) and new variables in [configuration.md](configuration.md).

## Adding a migration

1. Create the next numbered file in `packages/storage/migrations/` after the last one (`0001_initial.sql` is the whole 1.0.0 schema, `0002_connection_integration.sql` the latest), for example `0003_connections.sql`. Files are applied in sorted name order.
2. Write dialect-neutral SQL. If one dialect genuinely needs different SQL, add a same-named file under `migrations/<dialect>/`; the loader prefers it for that dialect only.
3. Never edit a file that has been applied anywhere. Checksums are verified at every open and a change aborts startup.
4. Run the storage suite. The SQLite tests apply the real file; set `GORI_TEST_POSTGRES_URL` to exercise PostgreSQL. For D1, run `npx wrangler d1 migrations apply DB --local`.
5. Extend the store contract in `packages/storage/src/index.js` and the shared contract tests so every adapter is covered.

## Adding a storage adapter

An adapter supplies `run(sql, values)`, `first(sql, values)` and `all(sql, values)`, all async, taking SQL with `?` placeholders and a values array, and optionally `ping()` and `close()`. Pass it to `createStore`. Translate placeholders inside the adapter if the driver needs a different style, as the PostgreSQL adapter does. Register Node adapters in the `switch` in `packages/storage/src/node.js` and give the package a new `exports` entry. Add the adapter to the shared contract tests and to the table in [architecture.md](architecture.md).

## Extending storage

A layer built on Gori (such as a hosted edition) adds its own store methods and tables without changing core:

- **Methods.** Pass `extend` to `createStore`, or to any adapter factory: `openSqliteStore(path, { keyRing, extend })`, `openPostgresStore(config, { keyRing, extend })`, `createD1Store(db, { keyRing, extend })`, `openStore(env, { extend })`. `extend(adapter)` receives the adapter's `run`/`first`/`all` and returns an object of methods merged onto the store. Write portable SQL with `?` placeholders. A name that already exists on the store throws when the store is created. The built-in methods' helpers are exported from `@gorihq/storage/helpers` so an extension shares them instead of copying them: `emailOf`, `userNameOf`, `nameOf` and `text` clean and check input, `hash` and `base64url` hash and encode tokens, `plain` and `changed` handle rows and results, and `ensureUser(adapter, email, name)` finds or creates the user for an email (pass it `emailOf(email)`).
- **Migrations.** Pass `migrations`, a list of folder paths, to `openSqliteStore`, `openPostgresStore`, `migratePostgres(pool, { migrations })` or `openStore`. Each folder is applied after core's, in the order given, and may hold its own `postgres/` overrides. Migrations are tracked by file name, so a name used by core or another folder throws. Name extension files so they sort after core's, for example `cloud_0001_initial.sql`.
- **D1.** Wrangler takes one `migrations_dir`, so assemble one: `node packages/storage/scripts/assemble-migrations.js <output-dir> [extra-dir ...]` (also `npm run assemble-migrations -w @gorihq/storage -- …`, with paths relative to `packages/storage`) copies core's files then each folder's into `<output-dir>`, replacing the `.sql` files there, and fails if the names would not sort in that order. Point the deployment's `wrangler.jsonc` at `<output-dir>`. Core's own `wrangler.jsonc` keeps `packages/storage/migrations`.

## Plugins

A layer built on Gori (such as a hosted edition) attaches through plugins instead of changing core: `createHandler(env, { plugins })` from `@gorihq/core/handler`, `runBackgroundTasks({ plugins })` from `@gorihq/core/background`, and `storeOptions(plugins)` from `@gorihq/core/plugins` for the storage factories above. Core's own entry points (the Node server, the Worker, the admin CLI) pass no plugins, and with none every behaviour is core's own. A deployment's entry point calls `startServer({ plugins, dashboards, config })` (`apps/server/src/start.js`) or `createWorker({ plugins, config })` (`apps/worker/src/index.js`); `config` is its own [startup config](configuration.md#startup-config-goriconfigjs), the repository's `gori.config.js` when omitted.

A plugin is an object with a `name` and any of these hooks; each has core's behaviour as its default:

| Hook | What it can change |
| --- | --- |
| `limits({ workspaceId, store, env, limits })` | A workspace key's monthly allowance (`quota`, its own reserve and release, so it can pool usage) and per-minute limits (`rate`) |
| `integrations({ workspaceId, store })` | Opens private integrations (from `gori.config.js`) to a workspace; never closes a public one, never reaches the operator key. Asked only when the startup config sets `dynamicIntegrations: true`; otherwise never called |
| `openWorkspace({ principal, workspaceId, store })` | Lets a signed-in member open a workspace they are not a member of |
| `permits({ principal, action, workspaceId, store })` | Refuses a signed-in member an action on a workspace they may open (`403 forbidden`), after `authorize` |
| `admit({ kind, workspaceId, email, store })` | Refuses a new workspace, connection or person (`workspace_limit_reached`, `connection_limit_reached`, `member_limit_reached`); core sets no such limits |
| `addingMember({ workspaceId, email, name, actor, store })` | Runs before the operator adds someone to a workspace or an invite is accepted; if it throws, nobody is added |
| `me({ user, store })` | Fields added to `GET /v1/dashboard/me` and the sign-in answers; its `workspaces` join the member's list, and `can_invite: false` on one hides email invites there in the member dashboard |
| `signIn({ email, store })` | Lets an email on no workspace and with no open invite get a sign-in code |
| `routes`, `actions` | Extra routes under `/v1/admin` and `/v1/dashboard` (core's match first) and the action names `authorize` accepts |
| `dashboard` | ES module paths the admin and member dashboards import from `config.json`, adding nav entries, screens and `messages` (`en`, `ko`; core's keys win); the deployment serves the files |
| `background` | A task run after core's background tasks |
| `store` | `extend` and `migrations` for `@gorihq/storage` |

The full shapes are in the header of `packages/core/src/plugins.js`. The interface is versioned with `@gorihq/core`: changing a hook's shape is a breaking change of core. Each point has a test plugin in `packages/core/test/plugins.test.js` and `apps/dashboard/test/plugins.test.js`. A plugin lives in its own package outside this repository and depends on core's packages; core never imports it.

## Dependency policy

Everything is pinned through the root `package-lock.json`. Database drivers are optional peer dependencies of `@gorihq/storage` and hard dependencies of the app that needs them, so Workers builds never pull Node drivers. Do not install packages outside the lockfile, in the Dockerfile or otherwise.

## Documentation

`docs/` is the source of truth for the user-facing documentation (agents, API, configuration, operations, development, architecture). When platform behaviour, endpoints, or configuration change, update `docs/` and `README.md` in the same change. English and Korean copy change together.
