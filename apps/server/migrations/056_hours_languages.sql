-- 1.0.47: operator hours, and the languages a widget answers in. Additive: older versions ignore the new columns (a
-- rollback loses the hours, so requests for a person are taken at any time again, and the language lists, so every
-- widget answers in the visitor's language again).
-- Adding a column takes each table's strongest lock for a moment, and reads of the table wait behind it while it
-- waits for open transactions. So this waits at most 5 s per table (then nothing is changed and the server stops, to
-- be started again), and takes conversations, where transactions are longest, before widgets and tenants, which every
-- request reads: those are held only from then to the end of the migration.
SET LOCAL lock_timeout = '5s';
-- The open request for a person was recorded outside the operator hours; deleted with its conversation.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_outside_at timestamptz;
-- When the visitor was told the widget answers only in its languages (once per conversation).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS language_note_at timestamptz;
-- The only languages a widget answers in, in order, the first being the widget's main language; null = the
-- visitor's, as before.
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS answer_languages text[];
-- Under an answer citing a passage in another language, say which language the official text is in.
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS source_language_note boolean NOT NULL DEFAULT false;
-- When people of the organization answer requests for a person (OperatorHours as JSON); null = always, as before.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS operator_hours jsonb;
SET LOCAL lock_timeout = DEFAULT;
