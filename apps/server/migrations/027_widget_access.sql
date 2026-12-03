-- 1.0.42: who may use a widget's assistant. 'signed-in' refuses anonymous sessions (docs/identity.md).
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS access text NOT NULL DEFAULT 'everyone' CHECK (access IN ('everyone', 'signed-in'));
-- Shown to visitors who are not signed in: the site's sign-in page and an optional text.
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS sign_in_url text;
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS sign_in_message text;
