-- 1.0.47: ask before passing a visitor to a person, and a limit on the wait for one. Additive: older versions ignore
-- the new columns and the new table (after a rollback requests wait without a limit again, a wait that ended at the
-- limit or was cancelled by the visitor reads as closed by the team, and a proposal reads as an empty answer).
-- Adding a column takes the table's strongest lock, once every open transaction that used the table has ended, and
-- keeps it until the migration run commits. While it waits, new reads and writes of that table wait behind it, and so
-- do those of the tables this run has already changed. So each wait stops after 5 s (then nothing is changed and the
-- server stops, to be started again): reads and writes may wait up to 15 s on conversations, 10 s on messages and 5 s
-- on runs, plus the run's own short time. No column has a default and no index is built on an existing table, so
-- nothing is rewritten or scanned: the new table starts empty.
SET LOCAL lock_timeout = '5s';
-- How the latest request for a person ended when the team did not end it: at the limit, or cancelled by the visitor.
-- Each is set with handoff_resolved_at (the same time), so the inbox and older versions see the request closed; it
-- is how the request ended only while it equals handoff_resolved_at.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_expired_at timestamptz;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_cancelled_at timestamptz;
-- When the visitor stopped waiting for the latest request (a person joined, it ended, was closed or handed back while
-- waiting); null while waiting, and for requests that ended before this version. Wait = this minus handoff_at.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_wait_ended_at timestamptz;
-- An assistant message that offers the visitor a person (the yes/no card): {"reason": text or null}; null = none.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS handoff_proposal jsonb;
-- The run's answer is only that offer, no text: Insights count it neither as a question nor as an answer.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS proposal_only boolean;
-- Requests for a person waiting with a limit, one per conversation: written with the request, deleted when the wait
-- ends (a person joins, the team closes or hands it back, the visitor cancels, the limit). The servers look here, by
-- expires_at, for waits to end, instead of in conversations. requested_at is the request's handoff_at: a row ends only
-- the request it was written for.
CREATE TABLE IF NOT EXISTS handoff_waits (
  conversation_id text PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       text NOT NULL,
  requested_at    timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS handoff_waits_due ON handoff_waits (expires_at);
SET LOCAL lock_timeout = DEFAULT;
