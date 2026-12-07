-- 1.0.43: the privacy acknowledgement's texts are keyed by language code alone (it, pt), as every text per language.
-- A pre-release also took region tags (pt-BR): each becomes its language. Where two meet, the language's own key
-- wins (it sorts first), else the first tag in alphabetical order. Widgets without such a tag are left as they are.
UPDATE widgets w
SET theme = jsonb_set(w.theme, '{privacyAck,texts}', (
  SELECT COALESCE(jsonb_object_agg(code, value), '{}'::jsonb)
  FROM (
    SELECT DISTINCT ON (code) code, value
    FROM (SELECT lower(split_part(replace(key, '_', '-'), '-', 1)) AS code, key, value FROM jsonb_each(w.theme -> 'privacyAck' -> 'texts')) t
    ORDER BY code, key
  ) s
))
WHERE jsonb_typeof(w.theme -> 'privacyAck' -> 'texts') = 'object'
  AND EXISTS (SELECT 1 FROM jsonb_object_keys(w.theme -> 'privacyAck' -> 'texts') k WHERE k !~ '^[a-z]{2,3}$');
