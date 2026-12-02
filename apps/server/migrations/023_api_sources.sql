-- 1.0.41: 'api' sources read a JSON REST API on a schedule and store each item as a document.
ALTER TABLE knowledge_sources DROP CONSTRAINT IF EXISTS knowledge_sources_type_check;
ALTER TABLE knowledge_sources ADD CONSTRAINT knowledge_sources_type_check CHECK (type IN ('url', 'sitemap', 'website', 'manual', 'answers', 'api'));
-- How the API is read (items path, field mapping, pagination…) and the names of its request headers.
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS config jsonb;
-- The request headers (a JSON object), encrypted with SECRET_KEY (see ops/rotateSecrets.ts); never returned by the API.
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS secret_headers_enc text;
