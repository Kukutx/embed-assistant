-- 1.0.44: settings of the whole installation (one row per key; 'vendor' = who supplies and runs it, for the
-- documents a data-protection officer or a tender asks for), and where each model connection processes the data.
-- Additive: older versions ignore the new table and column (a rollback loses the vendor settings and the regions
-- set by hand; they come back with this version).
CREATE TABLE IF NOT EXISTS instance_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

-- 'eu', 'non_eu' or 'unknown' as set by an admin; null = the default for the connection's address.
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS region text;
