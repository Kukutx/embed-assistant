-- 1.0.22: dates a document declares about itself (page metadata, front matter or the API),
-- shown to the model so it can tell current information from old.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS published_at text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS modified_at text;
