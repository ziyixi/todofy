# Own restore drills: each app restores its newest backup monthly with its own restore code

Branch: claude/project-thread-x003io
Status: in-progress
Updated: 2026-12-10

## Done

- `packages/backup-kit/src/drill.ts`: the drill's schedule on top of the restore's drill mode (`startRestore` with
  `{drill: true}`). The main object keeps a record under the KV key `own_restore_drill`, starts a drill in a scratch
  object of its own class named `restore-drill-own` (first after the first complete backup, then every 30 days, a day
  after a failed one), reads the scratch back every 5 minutes while one runs, fails one past 6 hours `drill_timeout`,
  retries an unreachable scratch 5 minutes later without a failed drill, and reports the counter
  `restore_drill_age_hours` and the warnings `restore_drill_failed` (code as metric) and `restore_drill_stale` (35 days).
  `test/drill.test.ts` drives it against the real restore in node:sqlite.
- Home (`dashboard/worker/src/state.ts`, `restore.ts`, `backup.ts`, `digest.ts`): the scratch answers only
  `drillStart`/`drillState` and runs only the restore's steps from its Alarm; the main Alarm's drill call sits after
  the second copy and before the queue; the digest's two warnings (source `dashboard`); labels and guidance for every
  code a drill ends with. Home's own entry is `self` (no ops_v1 status), so its app.toml keeps
  `restore_drill.by = "storage"`: Storage's drill of its Dropbox copy remains the declared one, this one is extra.
- Personal MCP (`personal-mcp/worker/src/store.ts`, `restore.ts`, `backup.ts`, `ops.ts`): the same wiring; the drill's
  KV key is a state key (out of backups); Ops reports the counter and both warnings; app.toml `by = "self"` with both
  signals in the entry's `app_only_signals`.
- Tests: kit unit tests; Home and Personal MCP unit tests with the scratch's whole drill, and workerd runtime tests
  that run a drill through the real Durable Object RPC (Home's wall-clock Alarms; Personal MCP's stepped Alarms).

## Left

- Storage: use the same kit drill for its own state (it runs its generic drill of the other apps' copies today).
- After release: Home and Personal MCP run their first drill within a day of their next backup; the Personal MCP
  status shows `restore_drill_age_hours` once one passed.
