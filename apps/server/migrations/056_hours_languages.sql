-- 1.0.47: operator hours, and the languages a widget answers in. Additive: older versions ignore the new columns (a
-- rollback loses the hours, so requests for a person are taken at any time again, and the language lists, so every
-- widget answers in the visitor's language again).
-- When people of the organization answer requests for a person (OperatorHours as JSON); null = always, as before.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS operator_hours jsonb;
-- The open request for a person was recorded outside those hours; deleted with its conversation.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS handoff_outside_at timestamptz;
-- The only languages a widget answers in, in order, the first being the main one; null = the visitor's, as before.
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS answer_languages text[];
-- Under an answer citing a passage in another language, say which language the official text is in.
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS source_language_note boolean NOT NULL DEFAULT false;
-- When the visitor was told the widget answers only in its languages (once per conversation).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS language_note_at timestamptz;
