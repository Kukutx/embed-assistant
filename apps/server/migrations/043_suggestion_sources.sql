-- 1.0.43: suggested questions checked against the sources ahead of time, where a typed one came from, verified
-- answers whose question is still a visitor's words, and suggestions from a feed and from the verified answers
-- visitors use most. Additive; an older version cannot list a source of the new type (see the CHANGELOG).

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

-- `suggestions` sources: a JSON list of suggested questions read on a schedule, never indexed.
ALTER TABLE knowledge_sources DROP CONSTRAINT IF EXISTS knowledge_sources_type_check;
ALTER TABLE knowledge_sources ADD CONSTRAINT knowledge_sources_type_check CHECK (type IN ('url', 'sitemap', 'website', 'manual', 'answers', 'api', 'suggestions'));

-- When a source's reads started failing: its first failed read since the last good one; null while they do not fail.
-- Sources failing now count from their last attempt.
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS failing_since timestamptz;
UPDATE knowledge_sources SET failing_since = updated_at WHERE status = 'failed' AND failing_since IS NULL;

-- Where an assistant's suggestions come from besides the typed ones: { feedSourceId, verifiedAnswers }.
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS suggestion_sources jsonb NOT NULL DEFAULT '{}';

-- Suggestions from a feed (owned by the source) or from the verified answers visitors use most (owned by the
-- assistant). `seen_at`: the last read that had the item; items not read again within 7 days stop showing.
CREATE TABLE IF NOT EXISTS suggestion_items (
  id           text PRIMARY KEY,
  tenant_id    text NOT NULL,
  origin       text NOT NULL CHECK (origin IN ('feed', 'answers')),
  source_id    text REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  assistant_id text REFERENCES assistants(id) ON DELETE CASCADE,
  external_id  text NOT NULL,
  language     text NOT NULL,
  text         text NOT NULL,
  rank         double precision NOT NULL,
  target_url   text,
  hidden       boolean NOT NULL DEFAULT false,
  seen_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((origin = 'feed' AND source_id IS NOT NULL AND assistant_id IS NULL) OR (origin = 'answers' AND assistant_id IS NOT NULL AND source_id IS NULL)),
  UNIQUE (source_id, external_id),
  UNIQUE (assistant_id, external_id)
);

-- When an assistant's suggestions were last checked, also when it had none to check.
CREATE TABLE IF NOT EXISTS suggestion_runs (
  assistant_id text PRIMARY KEY REFERENCES assistants(id) ON DELETE CASCADE,
  tenant_id    text NOT NULL,
  checked_at   timestamptz NOT NULL DEFAULT now()
);
