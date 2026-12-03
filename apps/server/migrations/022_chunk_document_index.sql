-- 1.0.41: chunks are replaced and deleted per document (re-ingest, document delete, the
-- ON DELETE CASCADE from documents), which scanned the whole table without this index.
-- Migrations run in a transaction, so CONCURRENTLY is not available here; on a very large
-- chunks table, create the index by hand first with CREATE INDEX CONCURRENTLY under this name.
CREATE INDEX IF NOT EXISTS chunks_document ON chunks (document_id);
