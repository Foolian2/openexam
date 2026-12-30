-- Reduces stored answers to the fields of lib/validators/answer.ts, which is
-- what both write paths store. Answers that hold nothing else, and content of
-- any other shape, are left as they are.
--
-- Safe while answers are being saved: the new content is computed from the row
-- being updated, so a save that commits in between is never overwritten.
CREATE FUNCTION pg_temp.answer_fields(content jsonb, fields text[], list_field text, item_fields text[])
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_object_agg(f.key, CASE
    WHEN f.key = list_field AND jsonb_typeof(f.value) = 'array' THEN (
      SELECT COALESCE(jsonb_agg(CASE
        WHEN jsonb_typeof(i.item) = 'object' THEN (
          SELECT COALESCE(jsonb_object_agg(g.key, g.value), '{}')
          FROM jsonb_each(i.item) AS g
          WHERE g.key = ANY (item_fields)
        )
        ELSE i.item
      END ORDER BY i.position), '[]')
      FROM jsonb_array_elements(f.value) WITH ORDINALITY AS i(item, position)
    )
    ELSE f.value
  END)
  FROM jsonb_each(content) AS f
  WHERE f.key = ANY (fields)
$$;

UPDATE "Answer" AS a
SET "content" = pg_temp.answer_fields(a."content", c.fields, c.list_field, c.item_fields)
FROM (VALUES
  ('MULTIPLE_CHOICE', ARRAY['type', 'selectedOptionIds'], NULL, NULL),
  ('FREE_TEXT', ARRAY['type', 'text'], NULL, NULL),
  ('FILL_IN_THE_BLANK', ARRAY['type', 'blanks'], 'blanks', ARRAY['id', 'value']),
  ('FILE_UPLOAD', ARRAY['type', 'fileKey', 'fileName'], NULL, NULL),
  ('MATCHING', ARRAY['type', 'matches'], 'matches', ARRAY['leftId', 'rightId']),
  ('CODE', ARRAY['type', 'code', 'language'], NULL, NULL),
  ('TRUE_FALSE', ARRAY['type', 'selected'], NULL, NULL),
  ('SHORT_ANSWER', ARRAY['type', 'text'], NULL, NULL),
  ('ORDERING', ARRAY['type', 'orderedIds'], NULL, NULL)
) AS c(type, fields, list_field, item_fields)
WHERE a."content" -> 'type' = to_jsonb(c.type)
  AND a."content" <> pg_temp.answer_fields(a."content", c.fields, c.list_field, c.item_fields);

DROP FUNCTION pg_temp.answer_fields(jsonb, text[], text, text[]);
