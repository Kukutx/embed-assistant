-- 1.0.42: when the team was last notified of a conversation's request for a person. Asking again
-- while still waiting keeps handoff_at (the visitor's place in the queue) and only notifies the team
-- again, at most every 10 minutes from this time. Additive: older versions ignore the column.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_notified_at timestamptz;
