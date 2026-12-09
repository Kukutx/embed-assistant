-- 1.0.45: settings of the whole installation (one row per key; 'vendor' = who supplies and runs it, for the
-- documents a data-protection officer or a tender asks for), where each model connection processes the data, and the
-- tokens of model calls outside runs. Additive: older versions ignore the new tables and column (a rollback loses the
-- vendor settings and the regions set by hand, which come back with this version, and stops counting those calls).
CREATE TABLE IF NOT EXISTS instance_settings (
  key               text PRIMARY KEY,
  value             jsonb NOT NULL DEFAULT '{}',
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text,
  -- The tenant of whoever saved it (null: the platform operator): its people's names are shown to that tenant only.
  updated_by_tenant text
);

-- 'eu', 'non_eu' or 'unknown' as set by an admin; null = the default for the connection's address.
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS region text;

-- Tokens of model calls outside the runs that answer visitors (topic reports, reply drafts, quality tests, previews),
-- per UTC hour, tenant and deployment, for the usage export. Counts only: no text. A rollback stops counting them.
CREATE TABLE IF NOT EXISTS model_usage (
  tenant_id     text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  hour          timestamptz NOT NULL,
  deployment_id text NOT NULL,
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, hour, deployment_id)
);
