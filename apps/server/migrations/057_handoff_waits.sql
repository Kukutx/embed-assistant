-- 1.0.47: ask before passing a visitor to a person, and a limit on the wait for one. Additive: older versions ignore
-- the new columns and tables (after a rollback requests wait without a limit again, a wait that ended at the limit or
-- was cancelled by the visitor reads as closed by the team, and an offer reads as an empty answer).
-- Only conversations gets new columns, as 056 in the same release; messages and runs are left as they are, so a server
-- of the previous version still running during the update keeps using its prepared statements on them (a question and
-- its answer write both, with RETURNING *, inside a transaction, where a changed row type would fail them once).
-- Adding a column takes the table's strongest lock, once every open transaction that used the table has ended, and
-- keeps it until the migration run commits; while it waits, new reads and writes of conversations wait behind it. So
-- the wait stops after 5 s (then nothing is changed and the server stops, to be started again). No column has a
-- default and no index is built on an existing table, so nothing is rewritten or scanned: the new tables start empty.
SET LOCAL lock_timeout = '5s';
-- How the latest request for a person ended when the team did not end it: at the limit, or cancelled by the visitor.
-- Each is set with handoff_resolved_at (the same time), so the inbox and older versions see the request closed; it
-- is how the request ended only while it equals handoff_resolved_at.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_expired_at timestamptz;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_cancelled_at timestamptz;
-- When the visitor stopped waiting for the latest request (a person joined, it ended, was closed or handed back while
-- waiting); null while waiting, and for requests that ended before this version. Wait = this minus handoff_at.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_wait_ended_at timestamptz;
-- When the visitor's latest wait started: the request, or asking again after a hand-back (handoff_at then keeps the
-- hand-back time, the place in the inbox). The limit counts from it. Older versions do not set it: a value older than
-- handoff_at belongs to an earlier request.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_asked_at timestamptz;
-- Assistant answers that offer the visitor a person (the yes/no card), written with the answer: the request's reason
-- for when they accept (the visitor's words or the model's), and offer_only when the answer is that offer alone, with
-- no text (Insights count it neither as a question nor as an answer). Gone with the conversation.
CREATE TABLE IF NOT EXISTS handoff_proposals (
  message_id      text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       text NOT NULL,
  reason          text,
  offer_only      boolean NOT NULL
);
-- Deleting a conversation deletes its offers through this index, as for its messages and runs.
CREATE INDEX IF NOT EXISTS handoff_proposals_conversation ON handoff_proposals (conversation_id);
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
