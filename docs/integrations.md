# Writing an integration

An integration adds a provider's tools to Gori. It is one JavaScript object, exported by default from its own module, and a
deployment lists it in its startup config, `gori.config.js`. The object's fields are described in the
[development guide](development.md#adding-an-integration) and, in full, in the header of `packages/core/src/catalog.js`.

Built-in integrations live in `packages/integrations`. Anyone can publish another one as its own npm package, with the keyword
`gori-integration`, written and tested with [`@gorihq/integration-kit`](../packages/integration-kit/README.md).

## The rules

- **Web APIs only.** The Worker runs integrations too, so no `node:` modules or Node built-ins. The kit's `checkWebOnly` checks it.
- **Stable errors.** Map provider failures to stable snake_case codes (`provider_error`, `provider_unavailable`, `not_found`, ...)
  and never forward a provider's response body to clients.
- **No tables.** An integration has no tables or migrations of its own. Credentials are stored only through core's connections
  and saved keys.
- **Narrow handles.** `run` receives only the validated input, a `fetch`, and its own connection's token (OAuth) or saved key's
  secrets (key kinds). Never the store, the environment or other connections. Never store or cache a provider's response.

## Contract versions

`CONTRACT` (exported by `@gorihq/core/catalog` and by the kit) is the major version of the integration contract the installed
core supports; Gori 1.0.0 supports contract `1`. An integration declares the major it was written for with `contract: 1`, and core
refuses at startup an integration that declares another one:

```text
TypeError: Integration acme: written for integration contract 2; this core supports contract 1
```

An integration that declares no `contract` is taken as written for the current one. An integration package also names the core
releases it supports in `peerDependencies` (`"@gorihq/core": "^1.0.0"`). A breaking change to the contract raises `CONTRACT` and is
a major version of `@gorihq/core`.

## The kit

`@gorihq/integration-kit` has no runtime dependencies besides its peer, `@gorihq/core`, and reuses core's own startup checks:

- `defineIntegration(integration)` checks the integration when its module loads and returns it unchanged; `checkIntegration` runs
  the same checks. `CONTRACT` is re-exported.
- `@gorihq/integration-kit/test` adds `fakeFetch(handler)`, a `fetch` that records each request in `fetch.calls`, and
  `checkWebOnly(url)`, which fails when the module or a module it imports by a relative path imports a Node built-in.

Its [README](../packages/integration-kit/README.md) has a complete minimal integration, its test, and how to list it. To start a new
integration, use the [starter template repository](https://github.com/NYT87/gori-integration-template): one read tool, its tests and CI.

## Listing it

```js
// gori.config.js
import builtIn from '@gorihq/integrations';
import acme from 'gori-integration-acme';      // from npm
import mine from './integrations/mine.js';     // local

export default {
  integrations: [...builtIn, { integration: acme, access: 'private' }, mine],
};
```

Node reads the file at startup, the Docker image reads `/app/gori.config.js` (mount your own), and Wrangler bundles it into the
Worker, so redeploy after a change. See [Configuration](configuration.md#startup-config-goriconfigjs) for `access` and
`defaultAccess`.

## Trust model

Integration code runs inside Gori. It sees the tokens, inputs and results of every call it handles, and JavaScript cannot be
reliably sandboxed in the same process. Installing an integration is therefore like adding an npm dependency: you trust its author.

- The narrow handles above limit accidents, not malicious code.
- List an integration you have not reviewed as `private` first, read it, then open it.
- For code that should not run in-process, use a custom MCP server instead: an outside service runs as a remote MCP server, needs
  no contract, and is added per workspace in the dashboard (see [Custom MCP servers](api.md#custom-mcp-servers)).
