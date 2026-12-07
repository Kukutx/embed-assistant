-- 1.0.43: which model wrote each quality-test answer.
-- Additive: older versions ignore the new column.

-- The model that answered the case ({ id, provider, model, key } as it was when it answered, never a secret); null
-- when no model answered (an error, a refusal before the model) and for results before 1.0.43. A run records the
-- one that answered most of its cases (eval_runs.first_model), counting those of an earlier attempt of the run too.
ALTER TABLE eval_results ADD COLUMN IF NOT EXISTS model jsonb;
