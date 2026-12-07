-- 1.0.43: the recipients a readiness confirmation covered.
-- Additive: older versions ignore the new column.

-- The recipients of visitors' data the confirmation covered (privacy_review: the modelKey of each model that may
-- receive visitors' text, sorted); null for a check without and for confirmations before 1.0.43. A confirmation
-- still holds while each recipient now is one it covered (one dropped, an alias out of the Insights report
-- period), and is outdated once one is new.
ALTER TABLE readiness_confirmations ADD COLUMN IF NOT EXISTS recipients jsonb;
