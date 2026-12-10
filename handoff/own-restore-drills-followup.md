# Own restore drills: what is left after release

Branch: none
Status: follow-up
Updated: 2026-12-10

## Remaining

- After release: Home and Personal MCP start their first own drill at the next Alarm after a complete backup (scratch
  object `restore-drill-own`, record `own_restore_drill`). Personal MCP's Ops status shows `restore_drill_age_hours`
  once one passed and Home's capability check stops counting its `restore_drill` as unreported; neither raises
  `restore_drill_failed` or `restore_drill_stale`.
- Storage: run the same kit drill for its own state (today it drills only the other apps' copies).
