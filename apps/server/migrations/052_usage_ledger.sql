-- 1.0.45: the usage ledger. Tokens and answers per tenant, widget and UTC day (the day each answer started), kept when
-- conversations are deleted, so a visitor deleting their conversations no longer gives a widget its daily token budget
-- back, and usage totals no longer drop. It holds no text, no conversation and no visitor: only numbers.
-- Additive: older versions do not read it; the triggers below keep it up to date under any version.

CREATE TABLE IF NOT EXISTS usage_ledger (
  tenant_id     text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- No foreign key: a deleted widget's use stays in its tenant's totals.
  widget_id     text NOT NULL,
  day           date NOT NULL,
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  -- Answers asked for (runs created), whatever their outcome.
  runs          integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, widget_id, day)
);

-- No run is written while the ledger is filled and its triggers are added (writers wait for this transaction), so each
-- run's tokens are counted once: by the backfill or by the triggers.
LOCK TABLE runs IN SHARE ROW EXCLUSIVE MODE;

-- Every run still stored, for every day, so totals over 7 or 30 days stay continuous.
INSERT INTO usage_ledger (tenant_id, widget_id, day, input_tokens, output_tokens, runs)
SELECT r.tenant_id, r.widget_id, (r.created_at AT TIME ZONE 'UTC')::date,
  sum(coalesce(r.input_tokens, 0)), sum(coalesce(r.output_tokens, 0)), count(*)
FROM runs r
WHERE EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id)
GROUP BY 1, 2, 3
ON CONFLICT (tenant_id, widget_id, day) DO NOTHING;

-- A new run adds one answer (and any tokens it is stored with); a change of its tokens adds the difference. Amounts only
-- ever add up, in the same statement as the run's own write; deleting a run takes nothing away.
CREATE OR REPLACE FUNCTION usage_ledger_add() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inp bigint := coalesce(NEW.input_tokens, 0);
  outp bigint := coalesce(NEW.output_tokens, 0);
  n integer := 1;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    inp := inp - coalesce(OLD.input_tokens, 0);
    outp := outp - coalesce(OLD.output_tokens, 0);
    n := 0;
  END IF;
  INSERT INTO usage_ledger AS u (tenant_id, widget_id, day, input_tokens, output_tokens, runs)
  VALUES (NEW.tenant_id, NEW.widget_id, (NEW.created_at AT TIME ZONE 'UTC')::date, inp, outp, n)
  ON CONFLICT (tenant_id, widget_id, day) DO UPDATE
    SET input_tokens = u.input_tokens + EXCLUDED.input_tokens,
        output_tokens = u.output_tokens + EXCLUDED.output_tokens,
        runs = u.runs + EXCLUDED.runs;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS runs_usage_ledger_insert ON runs;
CREATE TRIGGER runs_usage_ledger_insert AFTER INSERT ON runs
  FOR EACH ROW EXECUTE FUNCTION usage_ledger_add();

DROP TRIGGER IF EXISTS runs_usage_ledger_update ON runs;
CREATE TRIGGER runs_usage_ledger_update AFTER UPDATE OF input_tokens, output_tokens ON runs
  FOR EACH ROW
  WHEN (NEW.input_tokens IS DISTINCT FROM OLD.input_tokens OR NEW.output_tokens IS DISTINCT FROM OLD.output_tokens)
  EXECUTE FUNCTION usage_ledger_add();
