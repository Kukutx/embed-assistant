-- 1.0.44: tools of remote MCP servers stay as a person approved them. `approved_tools` lists, by exact tool name, the
-- definition approved (what the model sees: title, description, input schema, annotations), its digest, whether the
-- visitor is asked before each call (`confirm`), and who approved it when. A tool without an entry is not offered.
-- At this upgrade the tools each server offers now (listed at its last refresh and allowed by `allowed_tools`) are
-- recorded as approved as they are, with no digest (compared by title, description, input schema and read-only hint)
-- and asking the visitor as before (tools the server marks read-only do not ask), so nothing changes until a server's
-- tools change. Additive: an older version ignores the column.
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS approved_tools jsonb NOT NULL DEFAULT '[]';

UPDATE mcp_servers SET approved_tools = (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'name', t->>'name',
    'title', t->'title',
    'description', COALESCE(t->'description', '""'::jsonb),
    'inputSchema', COALESCE(t->'inputSchema', '{}'::jsonb),
    'annotations', CASE WHEN (t->>'readOnly')::boolean THEN '{"readOnlyHint": true}'::jsonb ELSE '{}'::jsonb END,
    'digest', NULL,
    'confirm', NOT COALESCE((t->>'readOnly')::boolean, false),
    'approvedAt', now(),
    'approvedBy', NULL) ORDER BY x.ord), '[]'::jsonb)
  FROM jsonb_array_elements(tools) WITH ORDINALITY AS x(t, ord)
  WHERE t->>'name' IS NOT NULL AND (allowed_tools IS NULL OR t->>'name' = ANY (allowed_tools)))
WHERE approved_tools = '[]'::jsonb AND jsonb_typeof(tools) = 'array';
