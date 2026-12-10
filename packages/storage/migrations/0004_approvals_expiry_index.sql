-- The background job looks for pending approvals past their expiry every minute. Without this index that query reads the whole table.
CREATE INDEX approvals_pending_expiry ON approvals (status, expires_at);
