// Management actions that record an audit event after they succeed. The event never contains secrets or tokens:
// only names, provider names, key ids and counts. If the action throws, nothing is recorded; if the audit write
// fails after a successful action, the error propagates so the caller can report it.
export function createAdmin(store, { actor } = {}) {
  if (typeof actor !== 'string' || !actor.trim())
    throw new TypeError('An actor is required to audit admin actions');
  const audit = (workspaceId, action, targetId, details) =>
    store.recordAuditEvent({ workspaceId, action, targetId, actor, details });
  return {
    async createWorkspace(name) {
      const workspace = await store.createWorkspace(name);
      await audit(workspace.id, 'workspace.create', workspace.id, {
        name: workspace.name,
      });
      return workspace;
    },
    async createApiKey(workspaceId, name, options) {
      const key = await store.createApiKey(workspaceId, name, options);
      try {
        await audit(workspaceId, 'api_key.create', key.id, {
          name: key.name,
          scope: key.scope,
          expires_at: key.expires_at,
        });
      } catch (error) {
        // The key exists but its token would be lost with the error. Keep it reachable for the CLI, but not enumerable,
        // so logging the error object never prints it.
        Object.defineProperty(error, 'result', {
          value: key,
          enumerable: false,
        });
        throw error;
      }
      return key;
    },
    async revokeApiKey(workspaceId, keyId) {
      const result = await store.revokeApiKey(workspaceId, keyId);
      await audit(workspaceId, 'api_key.revoke', keyId, null);
      return result;
    },
    async addProviderCredentials(workspaceId, provider, label, secrets) {
      const result = await store.addProviderCredentials(
        workspaceId,
        provider,
        label,
        secrets,
      );
      await audit(workspaceId, 'credential.set', result.id, {
        provider,
        label: result.label,
        key_id: result.key_id,
      });
      return result;
    },
    async updateProviderCredentials(workspaceId, credentialId, changes) {
      const result = await store.updateProviderCredentials(
        workspaceId,
        credentialId,
        changes,
      );
      if (result) {
        await audit(workspaceId, 'credential.set', credentialId, {
          provider: result.provider,
          ...(result.label === result.previous_label
            ? {}
            : { from: result.previous_label, to: result.label }),
          ...(changes?.secrets === undefined ? {} : { key_id: result.key_id }),
        });
      }
      return result;
    },
    async deleteProviderCredentials(workspaceId, credentialId) {
      const result = await store.deleteProviderCredentials(
        workspaceId,
        credentialId,
      );
      if (result)
        await audit(workspaceId, 'credential.delete', credentialId, {
          provider: result.provider,
          label: result.label,
        });
      return result;
    },
    async setMonthlyCallLimit(workspaceId, limit) {
      const result = await store.setMonthlyCallLimit(workspaceId, limit);
      await audit(workspaceId, 'quota.set', workspaceId, {
        from: result.previous,
        to: result.limit,
      });
      return result;
    },
    // Platform keys are operator-wide (no workspace); a workspace's key choice is recorded on the workspace.
    async setPlatformCredentials(provider, secrets) {
      const result = await store.setPlatformCredentials(provider, secrets);
      await audit(null, 'integration.key.set', provider, {
        key_id: result.key_id,
      });
      return result;
    },
    async deletePlatformCredentials(provider) {
      const deleted = await store.deletePlatformCredentials(provider);
      if (deleted) await audit(null, 'integration.key.delete', provider, null);
      return deleted;
    },
    async setWorkspaceOAuthApp(workspaceId, provider, config) {
      const result = await store.setWorkspaceOAuthApp(
        workspaceId,
        provider,
        config,
      );
      await audit(workspaceId, 'workspace.oauth_app.set', provider, {
        client_id: config.clientId,
        scopes: config.scopes,
        secret_changed: config.clientSecret !== undefined,
        reconnect: result.reconnect,
      });
      return result;
    },
    async deleteWorkspaceOAuthApp(workspaceId, provider) {
      const result = await store.deleteWorkspaceOAuthApp(workspaceId, provider);
      if (result)
        await audit(workspaceId, 'workspace.oauth_app.delete', provider, {
          reconnect: result.reconnect,
        });
      return result;
    },
    // Only the host of a server's URL is recorded: some servers carry a token in the URL itself.
    async createCustomMcpServer(workspaceId, input) {
      const result = await store.createCustomMcpServer(workspaceId, input);
      await audit(workspaceId, 'workspace.mcp_server.create', result.id, {
        name: input.name.trim(),
        host: new URL(input.url).host,
        auth: input.auth,
        tools: input.tools.length,
      });
      return result;
    },
    async updateCustomMcpServer(workspaceId, serverId, input) {
      const result = await store.updateCustomMcpServer(
        workspaceId,
        serverId,
        input,
      );
      if (result) {
        const view = ({ name, url, auth }) => ({
          name: name.trim(),
          host: new URL(url).host,
          auth,
        });
        await audit(workspaceId, 'workspace.mcp_server.set', serverId, {
          from: view(result.previous),
          to: view(input),
          key_changed: input.apiKey !== undefined,
          tools: input.tools.length,
        });
      }
      return result;
    },
    async deleteCustomMcpServer(workspaceId, serverId) {
      const result = await store.deleteCustomMcpServer(workspaceId, serverId);
      if (result)
        await audit(workspaceId, 'workspace.mcp_server.delete', serverId, {
          name: result.name,
          connections: result.connections,
        });
      return result;
    },
    // Webhooks (#37): only the URL's host is recorded (a URL can carry a token), and never the secret.
    async setWebhookSubscription(workspaceId, input) {
      const result = await store.putWebhookSubscription(workspaceId, input);
      await audit(workspaceId, 'webhook.set', workspaceId, {
        host: new URL(input.url).host,
        events: result.subscription.events,
        enabled: result.subscription.enabled,
        created: result.created,
      });
      return result;
    },
    // Records only a change: enabling an enabled instance writes nothing.
    async setTriggerInstanceStatus(workspaceId, instanceId, status, reason) {
      const changed = await store.setTriggerInstanceStatus(
        workspaceId,
        instanceId,
        status,
        reason,
      );
      if (changed)
        await audit(
          workspaceId,
          status === 'enabled' ? 'trigger.enable' : 'trigger.disable',
          instanceId,
          null,
        );
      return changed;
    },
    async rotateWebhookSecret(workspaceId, secret) {
      const rotated = await store.rotateWebhookSecret(workspaceId, secret);
      if (rotated)
        await audit(workspaceId, 'webhook.rotate', workspaceId, null);
      return rotated;
    },
    async deleteWebhookSubscription(workspaceId) {
      const deleted = await store.deleteWebhookSubscription(workspaceId);
      if (deleted)
        await audit(workspaceId, 'webhook.delete', workspaceId, null);
      return deleted;
    },
    async setWorkspaceKeySource(workspaceId, provider, keySource) {
      const result = await store.setWorkspaceKeySource(
        workspaceId,
        provider,
        keySource,
      );
      await audit(workspaceId, 'workspace.integration.set', provider, {
        from: result.previous,
        to: result.key_source,
      });
      return result;
    },
    async setOAuthProvider(provider, config) {
      const result = await store.setOAuthProvider(provider, config);
      await audit(null, 'oauth_provider.set', provider, {
        enabled: config.enabled,
        scopes: config.scopes,
        secret_changed: config.clientSecret !== undefined,
      });
      return result;
    },
    async deleteOAuthProvider(provider) {
      const result = await store.deleteOAuthProvider(provider);
      await audit(null, 'oauth_provider.delete', provider, null);
      return result;
    },
    async renameConnection(workspaceId, connectionId, label) {
      const result = await store.renameConnection(
        workspaceId,
        connectionId,
        label,
      );
      await audit(workspaceId, 'connection.rename', connectionId, {
        from: result.previous,
        to: label.trim(),
      });
      return result;
    },
    async narrowConnectionScopes({ workspaceId, connectionId, scopes }) {
      const changed = await store.narrowConnectionScopes({
        workspaceId,
        connectionId,
        scopes,
      });
      if (changed)
        await audit(workspaceId, 'connection.scopes.set', connectionId, {
          scopes,
        });
      return changed;
    },
    async setToolPolicy(workspaceId, toolId, approval) {
      const previous = await store.setToolPolicy(workspaceId, toolId, approval);
      await audit(workspaceId, 'approval_policy.set', toolId, {
        tool_id: toolId,
        from: previous,
        to: approval,
      });
      return previous;
    },
    async setConnectionApprovalSignin(workspaceId, connectionId, value) {
      const previous = await store.setConnectionApprovalSignin(
        workspaceId,
        connectionId,
        value,
      );
      await audit(workspaceId, 'connection.approval_signin.set', connectionId, {
        from: previous,
        to: value,
      });
      return previous;
    },
    async deleteConnection(workspaceId, connectionId) {
      const result = await store.deleteConnection(workspaceId, connectionId);
      if (result)
        await audit(workspaceId, 'connection.delete', connectionId, {
          provider: result.provider,
          integration: result.integration,
          label: result.label,
        });
      return result;
    },
    async addMember(workspaceId, email, { name } = {}) {
      const result = await store.addMember(workspaceId, email, {
        addedBy: actor,
        name,
      });
      if (result.created)
        await audit(workspaceId, 'workspace.member.add', result.user.id, {
          email: result.user.email,
        });
      return result;
    },
    async removeMember(workspaceId, userId) {
      const removed = await store.removeMember(workspaceId, userId);
      if (removed)
        await audit(workspaceId, 'workspace.member.remove', userId, null);
      return removed;
    },
    // The invite token is returned to the caller and never recorded.
    async createInvite(workspaceId, email, { name } = {}) {
      const invite = await store.createInvite(workspaceId, email, {
        invitedBy: actor,
        name,
      });
      await audit(workspaceId, 'workspace.invite.create', invite.id, {
        email: invite.email,
      });
      return invite;
    },
    async revokeInvite(workspaceId, inviteId) {
      const revoked = await store.revokeInvite(workspaceId, inviteId);
      if (revoked)
        await audit(workspaceId, 'workspace.invite.revoke', inviteId, null);
      return revoked;
    },
    // A user belongs to no one workspace, so the event has none. The name is not a secret.
    async setUserName(userId, name) {
      const user = await store.setUserName(userId, name);
      if (user) await audit(null, 'user.name.set', userId, { name: user.name });
      return user;
    },
    async acceptInvite(token, userId) {
      const result = await store.acceptInvite(token, userId);
      if (result)
        await audit(
          result.workspace_id,
          'workspace.invite.accept',
          userId,
          null,
        );
      return result;
    },
    async renameWorkspace(workspaceId, name) {
      const result = await store.renameWorkspace(workspaceId, name);
      if (result)
        await audit(workspaceId, 'workspace.rename', workspaceId, {
          from: result.previous,
          to: name,
        });
      return result;
    },
    async rotateCredentials() {
      const result = await store.rotateCredentials();
      await audit(null, 'credential.rotate', null, {
        rotated: result.rotated,
        failed: result.failed.length,
      });
      return result;
    },
  };
}
