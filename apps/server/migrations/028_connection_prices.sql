-- 1.0.42: optional prices of a model connected in the console, per million tokens, used only to
-- estimate costs in the capacity report. NULL = not set.
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS input_price_per_mtok double precision CHECK (input_price_per_mtok >= 0);
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS output_price_per_mtok double precision CHECK (output_price_per_mtok >= 0);
