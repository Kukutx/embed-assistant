-- 1.0.43: what a readiness confirmation covered, and which model answered a quality-test run first.
-- Additive: older versions ignore the new columns.

-- A fingerprint of what the person confirmed (the notice's text, the privacy notice's address, the assistant's
-- version, ...): the item opens again when it changes. A confirmation saved without one opens again once.
ALTER TABLE readiness_confirmations ADD COLUMN IF NOT EXISTS fingerprint text;

-- The model that answered the assistant's alias first when the run started ({ id, provider, model, key }, never a
-- secret); null for runs before 1.0.43. The readiness check asks for a new run when another model answers first.
ALTER TABLE eval_runs ADD COLUMN IF NOT EXISTS first_model jsonb;
