-- Polling triggers (#13): one row per enabled or disabled trigger instance. The only provider state kept is poll_cursor
-- (for example the last OpenDART rcept_no); no provider response body is stored.
CREATE TABLE trigger_instances (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL DEFAULT '',
  trigger_id TEXT NOT NULL,
  -- Exactly one: a saved key (a provider_credentials id, or 'platform') or an OAuth connection. Checked at each poll, not by a foreign key.
  credential_id TEXT,
  connection_id TEXT,
  config TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL,
  poll_cursor TEXT,
  status TEXT NOT NULL CHECK (status IN ('enabled', 'disabled')),
  status_reason TEXT,
  last_error_code TEXT,
  last_polled_at TEXT,
  next_poll_at TEXT NOT NULL,
  claimed_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((credential_id IS NULL AND connection_id IS NOT NULL) OR (credential_id IS NOT NULL AND connection_id IS NULL))
);
CREATE INDEX trigger_instances_due ON trigger_instances (status, next_poll_at);
CREATE INDEX trigger_instances_workspace ON trigger_instances (workspace_id, user_id);
