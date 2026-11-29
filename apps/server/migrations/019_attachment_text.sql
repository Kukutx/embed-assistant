-- 1.0.29: files attached to a question (PDF, Word, text) are read once when uploaded;
-- the model gets this text, never the file itself.
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS text text;
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS truncated boolean NOT NULL DEFAULT false;
