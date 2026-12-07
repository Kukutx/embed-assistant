-- 1.0.43: when the visitor acknowledged the widget's privacy notice in a conversation, and which version of it.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS privacy_ack_at timestamptz;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS privacy_ack_version text;
