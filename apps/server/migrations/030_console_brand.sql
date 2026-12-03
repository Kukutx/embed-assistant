-- 1.0.42: how the admin console looks for each tenant (name, subtitle, logo, accent colour, support
-- contact). '{}' = the product default. Additive: older versions ignore the column.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS console_brand jsonb NOT NULL DEFAULT '{}'::jsonb;
