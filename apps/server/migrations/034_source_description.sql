-- 1.0.43: what a knowledge source holds, in the admin's words. Search compares it with the question to
-- tell which source the question is about (knowledge/retrieve.ts).
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS description text;

-- The description as embedded: the text and the model it was embedded with. A row whose text or model
-- no longer matches is computed again (knowledge/ingest.ts), as passages are on a model change.
-- Additive: older versions ignore the column and the table.
CREATE TABLE IF NOT EXISTS source_description_embeddings (
  source_id       text PRIMARY KEY REFERENCES knowledge_sources(id) ON DELETE CASCADE,
  description     text NOT NULL,
  embedding       vector NOT NULL,
  embedding_model text NOT NULL,
  embedding_dim   integer NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
