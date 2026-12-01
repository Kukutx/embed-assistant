-- 1.0.38: AI models connected in the console, per tenant. They serve model aliases ahead of the
-- server's own deployments (models.json or provider environment variables).
CREATE TABLE IF NOT EXISTS model_connections (
  id             text PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           text NOT NULL,
  provider       text NOT NULL CHECK (provider IN ('anthropic', 'openai-compatible')),
  base_url       text,
  model          text NOT NULL,
  -- Encrypted with SECRET_KEY (see ops/rotateSecrets.ts); never returned by the API.
  api_key_enc    text,
  api_key_hint   text,
  aliases        text[] NOT NULL,
  vision         boolean NOT NULL DEFAULT false,
  context_tokens integer,
  enabled        boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE INDEX IF NOT EXISTS model_connections_tenant_idx ON model_connections (tenant_id, created_at);
