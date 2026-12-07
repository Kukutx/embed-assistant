-- 1.0.43: suggested questions checked against the sources ahead of time, where a typed one came from, and verified
-- answers whose question is still a visitor's words. Additive only: older versions ignore all of it.

-- What the check found for a suggestion: the quoting mode would quote something for it now (answered), and also with
-- the keyword search alone (quotes_ready). `language` '' = the main texts of an assistant that names no language.
CREATE TABLE IF NOT EXISTS suggestion_checks (
  assistant_id       text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  tenant_id          text NOT NULL,
  language           text NOT NULL,
  text_hash          text NOT NULL,
  answered           boolean NOT NULL,
  quotes_ready       boolean NOT NULL,
  verified_answer_id text,
  target_found       boolean,
  checked_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assistant_id, language, text_hash)
);

-- A typed suggestion the team did not write: copied from visitors' top questions in Insights. Dropped by the next
-- check once the text is no longer in the list.
CREATE TABLE IF NOT EXISTS suggestion_origins (
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  tenant_id    text NOT NULL,
  language     text NOT NULL,
  text_hash    text NOT NULL,
  origin       text NOT NULL CHECK (origin IN ('top-question')),
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assistant_id, language, text_hash)
);

-- The first question line is still a visitor's words (copied from Insights or a conversation, not edited since):
-- such an answer is never offered as a suggested question.
ALTER TABLE verified_answers ADD COLUMN IF NOT EXISTS question_from_visitor boolean NOT NULL DEFAULT false;
