# Model Router and Recall drill their own backups

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- Model Router (`model-router/worker/src/backup.ts` `drillTurn`, model-router/docs/backup.md 恢复演练): once a month,
  after a daily copy and its prune, RouterEngine's Alarm restores the newest complete daily copy into a scratch table of
  its own SQLite made from D1's `requests` statement, a page per step, and checks pages, rows, retained bodies, counts
  and body bytes against `complete.json`. Reads R2 and D1's schema only; the scratch table goes at the end.
- Recall (`recall/worker/src/backup.ts` `drillPass`, recall/docs/design.md §7.2): once a month (the first a week after
  the archive's first complete pass), after a pass that wrote everything and left room in its subrequests, it downloads
  VERSION, state.json, the newest three and three random older day files (recorded content hash; every change it holds
  for the day one of the file's lines) and four random blobs (recorded content hash). Downloads only, with the scope
  the Dropbox app already has.
- Both report `restore_drill_failed`, `restore_drill_stale` (35 days without a pass) and `restore_drill_age_hours`;
  their app.toml declare `restore_drill` by = "self", and handoff/platform-capability-gaps.md keeps only the VPS second
  copy.
- docs/service-catalog.md's coverage table and docs/rebuild.md's plan are regenerated: both apps' drill is "by self".

## After merge

- Model Router's first drill runs after its next daily copy (within a day of the release); Home shows
  `restore_drill_age_hours` on its tile once it passed. Recall's first runs a week after its archive's first complete
  pass under this release. `restore_drill_stale` would appear 35 days without a pass.
