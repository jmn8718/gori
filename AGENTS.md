# Repository Guidelines

This is `NYT87/gori`, Gori core (Apache-2.0). All documentation lives in `docs/`.

## Project Structure & Module Organization

npm workspaces, one root lockfile, no build step for the API. `packages/core` holds the portable HTTP handler and tool catalog (Web APIs only). `packages/storage` holds the store contract, `migrations/`, and SQLite, PostgreSQL, and D1 adapters. `apps/server` is the Node/Docker adapter; `apps/worker` is the Cloudflare entry point; `apps/dashboard` holds the static dashboards; `packages/integrations` holds the built-in integrations; `packages/integration-kit` is the kit for outside integration authors. Tests live in each package's `test/`. Deployment files (`Dockerfile`, `compose.yaml`, `wrangler.jsonc`, `.env.example`) stay at the root. Shared packages never import application code. See `docs/development.md` for the full layout and how-tos.

## Build, Test, and Development Commands

Node 24 or later. From the root: `npm ci`, `npm run dev` (watch mode, loads `.env`), `npm test` (every workspace's `node --test` suite), `npm run check` (syntax check of entry points), `npm run lint` (ESLint), `npm run format` and `npm run format:check` (Prettier). Target one package with `npm test --workspace=@gorihq/storage`. `GORI_TEST_POSTGRES_URL` enables the live PostgreSQL test. Run `npm test`, `npm run check`, `npm run lint` and `npm run format:check` before claiming work is done, and report any check you could not run.

## Coding Style & Naming Conventions

ES modules and descriptive identifiers; Prettier sets the formatting (single quotes, two-space indentation, 80 columns) and ESLint checks the code, including a ban on `node:*` and `pg` imports in Worker-loaded code. Tool IDs are `provider.action`; error codes are stable snake_case strings. Keep Node-specific APIs (`node:http`, `node:fs`, `node:sqlite`, `pg`) out of `packages/core` and out of any module the Worker imports. Keep changes focused on the requested behavior.

## Testing Guidelines

Use `node:test` with `node:assert/strict`, files named `*.test.js`. Cover success, invalid input, missing credentials, and provider or storage failure paths. Never make real provider or network calls in tests; inject a fake `fetch` or a mock pool. Storage changes must pass the shared contract tests for every adapter.

## Commit & Pull Request Guidelines

Concise imperative subjects with a Conventional Commit prefix, such as `feat: add PostgreSQL storage adapter`. Pull requests describe purpose, summarize changes, and include validation results. Update `docs/` and `README.md` in the same change when behavior, configuration, or endpoints change. Releases are cut by release-please (see README, "Releases"), which reads Conventional Commit types: pull request titles and squash commits start with `feat:`, `fix:`, `docs:`, `chore:` and so on, and a breaking change to the plugin interface or the integration contract is marked `feat!:` (or a `BREAKING CHANGE:` footer), which makes a major version.

## Security & Configuration

Never commit `.env`, credentials, or database files, and never put them in docs. Document new variables in `docs/configuration.md` with placeholder values. Never edit an applied migration; add a new numbered file. Never log API tokens or forward provider error bodies to clients. Install dependencies only through the lockfile.
