-- 1.0.43: a revision per readiness item that outlives a withdrawal. A confirmation or a withdrawal is sent with the
-- revision the person was shown, and nothing is recorded once another was recorded since (one confirmed and then
-- withdrawn again too). Additive: older versions ignore the new columns.

-- Counts the item's confirmations and withdrawals: 1 for the first confirmation.
ALTER TABLE readiness_confirmations ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;

-- A withdrawn confirmation keeps its row for the revision only: who, the note and what it covered are cleared.
ALTER TABLE readiness_confirmations ADD COLUMN IF NOT EXISTS withdrawn boolean NOT NULL DEFAULT false;
