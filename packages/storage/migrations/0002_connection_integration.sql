-- Each connection belongs to one integration (gmail, youtube, …), so one account can be connected once per integration.
-- The table is rebuilt to change its unique keys; every row keeps its id, because tokens are sealed with the id as associated data.
CREATE TABLE oauth_connections_new (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  integration TEXT NOT NULL,
  label TEXT,
  requested_label TEXT,
  account_ref TEXT,
  status TEXT NOT NULL,
  status_reason TEXT,
  scopes TEXT NOT NULL,
  key_id TEXT,
  tokens_ciphertext TEXT,
  access_expires_at TEXT,
  token_version INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  oauth_app TEXT,
  oauth_client_id TEXT,
  approval_signin TEXT NOT NULL DEFAULT 'restricted' CHECK (approval_signin IN ('restricted', 'quick')),
  UNIQUE (workspace_id, user_id, provider, integration, label),
  UNIQUE (workspace_id, user_id, provider, integration, account_ref)
);
-- Existing Google connections go to Gmail unless they only hold YouTube scopes; custom MCP servers are one 'mcp' integration.
INSERT INTO oauth_connections_new (id, workspace_id, user_id, provider, integration, label, requested_label, account_ref, status, status_reason, scopes,
  key_id, tokens_ciphertext, access_expires_at, token_version, last_error_code, expires_at, created_at, updated_at, oauth_app, oauth_client_id, approval_signin)
SELECT id, workspace_id, user_id, provider,
  CASE
    WHEN provider = 'google' AND scopes LIKE '%/auth/gmail.%' THEN 'gmail'
    WHEN provider = 'google' AND scopes LIKE '%/auth/youtube%' THEN 'youtube'
    WHEN provider = 'google' THEN 'gmail'
    WHEN provider LIKE 'mcp:%' THEN 'mcp'
    ELSE provider
  END,
  label, requested_label, account_ref, status, status_reason, scopes,
  key_id, tokens_ciphertext, access_expires_at, token_version, last_error_code, expires_at, created_at, updated_at, oauth_app, oauth_client_id, approval_signin
FROM oauth_connections;
DROP TABLE oauth_connections;
ALTER TABLE oauth_connections_new RENAME TO oauth_connections;
-- The integration and the scopes asked for travel with the authorization state to the callback.
ALTER TABLE oauth_states ADD COLUMN integration TEXT;
ALTER TABLE oauth_states ADD COLUMN scopes TEXT;
