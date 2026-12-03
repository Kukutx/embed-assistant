-- 1.0.42: per tenant and model alias, which deployments to try first (order) and which of the
-- server's own to leave out (unused_ids). No row = the usual order. Additive: older versions ignore
-- the table.
CREATE TABLE IF NOT EXISTS model_orders (
  tenant_id      text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  alias          text NOT NULL,
  deployment_ids text[] NOT NULL DEFAULT '{}',
  unused_ids     text[] NOT NULL DEFAULT '{}',
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, alias)
);
