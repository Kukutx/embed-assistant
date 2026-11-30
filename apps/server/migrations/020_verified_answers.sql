-- 1.0.34: verified answers. A team-checked answer to a question, kept as a row (so it can be
-- edited and exported) and indexed as a document of an 'answers' source (so search finds it).
ALTER TABLE knowledge_sources DROP CONSTRAINT IF EXISTS knowledge_sources_type_check;
ALTER TABLE knowledge_sources ADD CONSTRAINT knowledge_sources_type_check CHECK (type IN ('url', 'sitemap', 'website', 'manual', 'answers'));

CREATE TABLE IF NOT EXISTS verified_answers (
  id          text PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_id   text NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  -- Deleting the indexed document (from the documents list) deletes the answer too.
  document_id text REFERENCES documents(id) ON DELETE CASCADE,
  -- First line: the question; further lines: other ways visitors ask it.
  question    text NOT NULL,
  answer      text NOT NULL,
  updated_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS verified_answers_source_idx ON verified_answers (source_id, updated_at DESC);
-- Search marks a passage verified only when its document belongs to an answer row.
CREATE INDEX IF NOT EXISTS verified_answers_document_idx ON verified_answers (document_id);
