-- 1.0.46: tools of remote MCP servers keep no characters a person does not see. Besides format characters (Unicode
-- category Cf, removed since 1.0.45), a refresh now removes the other default-ignorable code points of the Unicode
-- standard, which are drawn as nothing: variation selectors (U+FE00-FE0F, U+E0100-E01EF), the combining grapheme
-- joiner, Hangul fillers and the rest of the ranges below. Marks that show, such as accents, are kept. Line and
-- paragraph separators (U+2028, U+2029) become line feeds (`\n` in the JSON text).
-- The cached tool lists (`tools`) and the approvals (`approved_tools`) are cleaned the same way, so an approval made from
-- an older list keeps only what the person saw. A cached tool cleaned here is marked `hidden_characters`, as a refresh
-- marks it, and one whose name was made of such characters only is dropped. Where texts changed, the digest is left out
-- and the server works it out again from the texts kept; an approval recorded at the upgrade to 1.0.45 keeps its null
-- digest. Approved tools stay approved. An older version reads the cleaned lists as they are.
UPDATE mcp_servers m SET
  tools = CASE WHEN jsonb_typeof(m.tools) = 'array' AND (m.tools::text ~ p.re OR m.tools::text ~ p.sep) THEN (
    SELECT COALESCE(jsonb_agg(CASE WHEN c.t = x.t THEN x.t
        ELSE (c.t - 'digest') || jsonb_build_object('warnings', CASE
          WHEN jsonb_typeof(c.t->'warnings') = 'array' AND c.t->'warnings' ? 'hidden_characters' THEN c.t->'warnings'
          WHEN jsonb_typeof(c.t->'warnings') = 'array' THEN c.t->'warnings' || '["hidden_characters"]'::jsonb
          ELSE '["hidden_characters"]'::jsonb END)
        END ORDER BY x.ord), '[]'::jsonb)
    FROM jsonb_array_elements(m.tools) WITH ORDINALITY AS x(t, ord),
      LATERAL (SELECT regexp_replace(regexp_replace(x.t::text, p.re, '', 'g'), p.sep, '\\n', 'g')::jsonb AS t) c
    WHERE COALESCE(c.t->>'name', '') <> '') ELSE m.tools END,
  approved_tools = CASE WHEN jsonb_typeof(m.approved_tools) = 'array' AND (m.approved_tools::text ~ p.re OR m.approved_tools::text ~ p.sep) THEN (
    SELECT COALESCE(jsonb_agg(CASE WHEN c.a <> x.a AND jsonb_typeof(c.a->'digest') = 'string' THEN c.a - 'digest' ELSE c.a END ORDER BY x.ord), '[]'::jsonb)
    FROM jsonb_array_elements(m.approved_tools) WITH ORDINALITY AS x(a, ord),
      LATERAL (SELECT regexp_replace(regexp_replace(x.a::text, p.re, '', 'g'), p.sep, '\\n', 'g')::jsonb AS a) c) ELSE m.approved_tools END
FROM (SELECT '[\u00AD\u034F\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u115F-\u1160\u17B4-\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\U000110BD\U000110CD\U00013430-\U0001343F\U0001BCA0-\U0001BCA3\U0001D173-\U0001D17A\U000E0000-\U000E0FFF]'::text AS re, '[\u2028\u2029]'::text AS sep) p
WHERE m.tools::text ~ p.re OR m.approved_tools::text ~ p.re OR m.tools::text ~ p.sep OR m.approved_tools::text ~ p.sep;
