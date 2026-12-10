-- 1.0.46: whether a completed run is a question without an answer, decided when its answer was stored
-- (src/insights/unanswered.ts): the search found nothing, or the model, answering only from the sources, searched again
-- and its answer cites none of them. Null for runs of earlier versions and runs that did not complete: they count as
-- before (no passage found and no guardrail). A column without a default: the table is not rewritten.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS unanswered boolean;
