-- 1.0.43: when a source's reads started failing, its first failed read since the last good one; null while they do
-- not fail. Sources failing now count from their last attempt. Additive; also harmless where a build of this version
-- added the column already.
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS failing_since timestamptz;
UPDATE knowledge_sources SET failing_since = updated_at WHERE status = 'failed' AND failing_since IS NULL;
