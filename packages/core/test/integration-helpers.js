// Test helpers: integration access (the startup config) and fake stores.
import builtIn from '@gorihq/integrations';
import { useIntegrations } from '../src/catalog.js';

// Installs the built-ins with only `open` public (custom MCP included when listed), as gori.config.js would; with `t`, the
// all-public default comes back after the test. `more` adds config keys (dynamicIntegrations).
export function onlyPublic(open, t, more) {
  useIntegrations({
    ...more,
    defaultAccess: 'private',
    mcp: open.includes('mcp') ? 'public' : 'private',
    integrations: builtIn.map((integration) =>
      open.includes(integration.id)
        ? { integration, access: 'public' }
        : integration,
    ),
  });
  t?.after(() => useIntegrations(builtIn));
}

// A workspace's key resolves through the fake's own getProviderCredentials, the operator's through `platform`.
export const withAccess = (store, { platform = {} } = {}) => ({
  listCustomMcpServers: async () => [],
  getToolPolicies: async () => ({}),
  getPlatformCredentials: async (provider) => platform[provider] ?? null,
  async resolveCredentials(workspaceId, provider) {
    const secrets = this.getProviderCredentials
      ? await this.getProviderCredentials(workspaceId, provider)
      : null;
    return secrets && { secrets };
  },
  ...store,
});

// A store for operator-key tests: no workspace keys, the given platform keys.
export const operatorStore = (platform) =>
  withAccess({ authenticate: async () => null }, { platform });
