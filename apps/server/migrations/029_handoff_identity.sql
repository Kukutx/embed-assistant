-- 1.0.42: the API key that took a conversation over (console users stay in assignee_id), so two
-- keys never count as the same person. No foreign key: a deleted key matches nobody.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assignee_key_id text;
-- 1.0.42: assigned_at of the take-over that stored assignee_key_id. Older releases change
-- assigned_at without knowing the key id, so the id is trusted only while the two still match.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assignee_key_at timestamptz;
-- 1.0.42: when the team last handed the conversation back to the assistant without closing the
-- request, so the widget stops showing "waiting". Cleared by a new request or a take-over.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_released_at timestamptz;
-- 1.0.42: Insights read a tenant's conversations by creation date (the overview's period).
-- A plain build blocks writes to conversations until the migrations commit: on a large table,
-- create it by hand first with CREATE INDEX CONCURRENTLY under this name (see the changelog).
CREATE INDEX IF NOT EXISTS conversations_tenant_created ON conversations (tenant_id, created_at);
-- 1.0.42: a stable code for last_error (unreachable, timeout, http_error...), for clients.
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS last_error_code text;
-- 1.0.42: the run that writes an assistant answer, so a client can follow it again after a reload.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS run_id text;
-- 1.0.42: why an answer is made of quotes only (quotes_budget, quotes_fallback); null for a normal answer.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS answer_mode text;
