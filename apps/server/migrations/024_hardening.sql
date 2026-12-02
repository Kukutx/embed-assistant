-- 1.0.41: api sources remember the validators (ETag, Last-Modified) of their last complete read,
-- so a re-sync asks the API whether anything changed (see knowledge/ingest.ts).
ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS sync_state jsonb;

-- Rate-limit keys are now stored as an HMAC, never as plain IP addresses: the old counters can go.
DELETE FROM rate_limits;

-- Page addresses are kept without their query string or fragment, which can carry ids or tokens.
UPDATE runs SET context = jsonb_set(context, '{url}', to_jsonb(regexp_replace(context->>'url', '[?#].*$', '')))
WHERE context ? 'url' AND context->>'url' ~ '[?#]';

-- Attachment storage per tenant is summed on every upload.
CREATE INDEX IF NOT EXISTS attachments_tenant ON attachments (tenant_id) INCLUDE (size);
