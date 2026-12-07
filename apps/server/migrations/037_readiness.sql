-- 1.0.43: the readiness check per widget, and an end date on model connections.
-- Additive: older versions ignore the new columns and the new table.

-- Last day a connected model or its key may be used (the provider retires the model, the key expires).
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS available_until date;
-- When what answers through the connection last changed (provider, address, model, turned on again, aliases):
-- quality tests run before it are out of date.
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS model_changed_at timestamptz;

-- How the connection's answers are marked as AI-generated (AI Act art. 50(2)), as the admin states it (OUTPUT_MARKINGS
-- in the protocol); null = not stated.
ALTER TABLE model_connections ADD COLUMN IF NOT EXISTS output_marking text;

-- The template an assistant was created from: its safeguards and audience tags are checked.
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS template_id text;

-- Readiness items a person confirms by hand (who and when). widget_id '' = for every widget of the tenant.
CREATE TABLE IF NOT EXISTS readiness_confirmations (
  tenant_id    text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  widget_id    text NOT NULL DEFAULT '',
  check_id     text NOT NULL,
  confirmed_by text,
  note         text,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, widget_id, check_id)
);
