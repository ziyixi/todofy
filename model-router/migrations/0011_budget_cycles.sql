-- Convert only the unpublished budget from 0010 and its last-accepted copy.
-- Preserve that seed's UTC boundaries and amounts. Settings supplies the active cycle.
UPDATE settings
SET body = json_object(
  'cycle', json_object(
    'total_usd', json_extract(body, '$.total_usd'),
    'day', 1, 'time', '00:00', 'utc_offset', '+00:00'
  ),
  'providers', json_extract(body, '$.providers'),
  'callers', json((
    SELECT json_group_object(key, json_remove(value, '$.counted_from'))
    FROM json_each(body, '$.callers')
  )),
  'cycles', json((
    SELECT json_group_object(key || '-01', json(value))
    FROM json_each(body, '$.months')
  ))
)
WHERE name IN ('budget', 'budget:accepted')
  AND revision = '' AND updated_ms = 0
  AND json_type(body, '$.cycle') IS NULL
  AND json_type(body, '$.months') = 'object';
