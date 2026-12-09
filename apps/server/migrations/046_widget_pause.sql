-- 1.0.45: a widget can be paused (and resumed) from the console. While paused_at is set, new questions are refused and
-- the chat is hidden or shows a notice (pause_mode: 'hide' or 'notice'); conversations already with a person go on.
-- Meant to be the "enabled" of a channel connection too: on while paused_at is null. Additive: older versions ignore
-- the new columns (a rollback loses the pause, so the chat runs again).
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS paused_at timestamptz;
-- Who paused it, by the name the console shows (as readiness confirmations keep it).
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS paused_by text;
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS pause_mode text;
