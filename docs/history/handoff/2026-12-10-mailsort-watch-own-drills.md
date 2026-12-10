# Mailsort's and Watch's monthly restore drills

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- Mailsort and Watch run the backup kit's monthly restore drill (`packages/backup-kit/src/drill.ts`) with the drill
  mode of their own restore (`worker/src/restore.ts` `startDrill`/`drillView`, added in #426): the main object's Alarm
  calls `drillTick` once the first complete backup exists and whenever `drillDue` comes; the scratch object
  `restore-drill-own` answers `drillStart`/`drillState` and its Alarm runs only the restore's steps, arming nothing
  once the drill ended. Mailsort's store makes its call only between passes (a pass due goes first); Watch's after
  its backup and second-copy steps, in place of one scheduler pass. The record stays in the main object's KV (`own_restore_drill`); Ops reports
  `restore_drill_age_hours`, `restore_drill_failed` and `restore_drill_stale`; `app.toml` declares
  `[platform.restore_drill] by = "self"` with both signals, and the generated catalogue, Home registry, capability
  report and rebuild plan follow.
- Each app's `docs/backup.md` describes the wiring; `docs/rebuild-verification.md` lists both apps beside Home,
  Personal MCP and Storage.

## Tests

- Mailsort `runtime/backup.test.ts` and Watch `runtime/restore.test.ts` (workerd): the main object's first drill call
  right after its first backup, the scratch's own steps to a passed drill with every table verified, the main object
  reading it back 5 minutes later and Ops reporting `restore_drill_age_hours`, then a normal pass again.
- Both apps' `ops-golden.test.ts`: the two warnings and the counter against the ops-v1 schema.

## After release

- `handoff/own-restore-drills-followup.md` covers the live check for both apps.
