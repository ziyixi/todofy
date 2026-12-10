# Own restore drills: what is left after release

Branch: none
Status: follow-up
Updated: 2026-12-10

## Remaining

- After release: Home, Personal MCP and Storage start their own drill at the next Alarm after a complete backup
  (scratch object `restore-drill-own`, record `own_restore_drill`). Personal MCP's Ops status shows
  `restore_drill_age_hours` and Storage's `drill_storage_age_hours` once one passed (Storage's counter disappears until
  its first own drill passed), and Home's capability check stops counting their `restore_drill` as unreported; none
  raises `restore_drill_failed` or `restore_drill_stale`.
- The same for Mailsort and Watch after their release: each starts its drill at the next Alarm (Mailsort's restore in
  the scratch skips the daily write share, Watch's only reads the evidence copies back), and its Ops status shows
  `restore_drill_age_hours` once the drill passed; neither raises `restore_drill_failed` or `restore_drill_stale`.
