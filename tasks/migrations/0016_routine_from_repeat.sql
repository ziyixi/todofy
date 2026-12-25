-- Routine is derived solely from recurrence (recurrence <> ''): recurring tasks have no planning stage and
-- planning_flags no longer stores a manual 'routine' flag. Clears any stage or parked flag on live recurring tasks
-- and strips legacy 'routine' entries from planning_flags, bumping revision so clients refresh. GTD's week
-- memberships (gtd_week_commitments) stay as history (gtd-report.ts excludes recurring tasks and their steps).
UPDATE tasks
SET stage = CASE WHEN recurrence <> '' THEN 'none' ELSE stage END,
    committed_week = CASE WHEN recurrence <> '' THEN '' ELSE committed_week END,
    planning_flags = CASE
      WHEN recurrence <> '' AND EXISTS(SELECT 1 FROM json_each(planning_flags) WHERE value IN ('routine', 'parked'))
        THEN COALESCE((SELECT json_group_array(value) FROM json_each(planning_flags) WHERE value NOT IN ('routine', 'parked')), '[]')
      WHEN EXISTS(SELECT 1 FROM json_each(planning_flags) WHERE value = 'routine')
        THEN COALESCE((SELECT json_group_array(value) FROM json_each(planning_flags) WHERE value <> 'routine'), '[]')
      ELSE planning_flags
    END,
    revision = revision + 1,
    updated_at = unixepoch() * 1000
WHERE deleted_at IS NULL
  AND (
    (recurrence <> '' AND (stage <> 'none' OR committed_week <> '' OR EXISTS(SELECT 1 FROM json_each(planning_flags) WHERE value = 'parked')))
    OR EXISTS(SELECT 1 FROM json_each(planning_flags) WHERE value = 'routine')
  );
