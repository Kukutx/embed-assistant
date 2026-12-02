-- 1.0.41: a question about "the latest" items adds a tenant's most recently published documents
-- to the search (knowledge/retrieve.ts). Migrations run in one transaction: on a very large
-- documents table, create the index by hand first with CREATE INDEX CONCURRENTLY under this name.
CREATE INDEX IF NOT EXISTS documents_published ON documents (tenant_id, published_at DESC) WHERE published_at IS NOT NULL;
