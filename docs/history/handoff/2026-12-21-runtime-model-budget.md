# The model budget as a run-time setting

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

Second step of pushing settings apart from code (owner, 2026-12-21), after Newsletter's models.

## Work

- `model-router/worker/src/budget.json` is now `model-router/settings/budget.json`, with the same amounts, and is no
  longer compiled in. The Worker reads it from the D1 table `settings` (migration 0010, `settings.ts`) at most every 30
  seconds, keeps the last good one, and refuses a budget above `TOTAL_CEILING_USD` or whose callers' bounds exceed its
  total.
- The migration holds the budget of this change, so the first release has one before the workflow's first write.
- The Settings workflow writes the row when the directory changes on `main`, and hourly if the two differ. It runs
  `model-router/tools/push-settings.ts`, which refuses what the Worker's own reader refuses.
- `//model-router:settings_check` holds the tests that read the values: the Lean gate and the Worker's reader. The
  runtime tests bring a synthetic budget of their own, so a changed amount no longer runs them.

## After the merge

The Settings run of the merge answers `waiting`, since the release that creates the table comes later. The next hourly run
(or a dispatch) after that release answers `unchanged` or `written`.
