-- 1.0.42: a console connection outside this network may serve the `private` alias only when an
-- admin marks it trusted with private data (a provider the data-protection officer accepted).
-- Additive: older versions ignore the column.
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS trusted_private boolean NOT NULL DEFAULT false;
