-- 1.0.41: per-run timings, compacted streaming events and indexes for analytics.

-- Where the time of each answer went (queue, rewrite, retrieval, rerank, first token, total),
-- model failovers and why the extractive mode answered. Written when the run ends.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS timings jsonb;

-- Runs not finished yet, for the reaper (it also closes runs cancelled from another instance
-- whose executor died); small, since every run gets finished_at when it ends.
CREATE INDEX IF NOT EXISTS runs_unfinished ON runs (heartbeat_at) WHERE finished_at IS NULL;

-- Text deltas are deleted an hour after the run ends (the message keeps the full text);
-- how many there were is kept here. NULL until the run's events are compacted.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS delta_count integer;
CREATE INDEX IF NOT EXISTS runs_uncompacted ON runs (finished_at) WHERE delta_count IS NULL AND finished_at IS NOT NULL;

-- Insights and the overview count messages per tenant and period. Plain CREATE INDEX (not
-- CONCURRENTLY: migrations run in one transaction) locks writes to messages while it builds;
-- on a large table that takes a while, so apply it in a quiet hour. The index is about the size
-- of two text ids and a timestamp per message; the feedback one covers only rated answers.
CREATE INDEX IF NOT EXISTS messages_tenant_created ON messages (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS messages_feedback ON messages (tenant_id, created_at) WHERE feedback IS NOT NULL;
