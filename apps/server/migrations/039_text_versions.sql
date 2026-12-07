-- 1.0.44: visitor texts per language on assistants and widgets, and the language of an assistant's main texts.
-- Existing rows keep behaving as before: no versions, and main texts in the language of the widget showing them.
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS texts jsonb NOT NULL DEFAULT '{}';
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS main_language text;
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS texts jsonb NOT NULL DEFAULT '{}';
