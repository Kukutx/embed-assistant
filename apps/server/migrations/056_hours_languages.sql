-- 1.0.47: operator hours, and the languages a widget answers in. Additive: older versions ignore the new columns (a
-- rollback loses the hours, so requests for a person are taken at any time again, and the language lists, so every
-- widget answers in the visitor's language again).
-- Adding a column takes the table's strongest lock, once every open transaction that used the table has ended, and
-- keeps it until the migration run commits. While it waits, new reads and writes of that table wait behind it, and so
-- do those of the tables this run has already changed. So each wait stops after 5 s (then nothing is changed and the
-- server stops, to be started again): reads and writes may wait up to 15 s on conversations, 10 s on widgets and 5 s
-- on tenants, plus the run's own short time. Conversations, where transactions are longest, go first; widgets and
-- tenants, which every request reads, after it.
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
