# Tasks Mac app reports its version; Home hears when it keeps running behind

Branch: claude/project-thread-ivujgt
Status: in-progress
Updated: 2026-12-14

## Done

- `tasks.ui.v1` `UpdateMacApp` on the singleton `MacApp` (`macApp`): the app's version and build, both in the mask;
  Tasks answers the update feed's newest release beside them. A report, not a value write: no request_id or etag.
- Worker: `mac-app.ts` (feed parse and read, the count of time behind, the status's counters and `mac_app_behind`),
  `mac-app-api.ts` (the RPC's checks), `TaskJobs.reportMacApp` (key `mac_app` in the object's KV, never in D1 or a
  backup), `ops.ts` adds its facts. Unit tests `test/mac-app.test.ts` and an `ops.test.ts` case.
- Mac: `Updater.startReporting()` reports at launch and every half hour (`VersionReport` in TasksKit, tested in
  `UpdateTimingTests.swift`); parity feature `mac.updates` lists `UpdateMacApp`.
- Home: `mac_app_behind` in `tasks/app.toml` `app_only_signals` (regenerated registry), its label, the counters'
  labels and a facts-only guide.
- Docs: ops-v1 README Tasks row and IMPLEMENTATION 3g, Tasks design (TaskJobs), Mac README.

## Remaining

- The private ops rules give `mac_app_behind` a rule (needs_owner, code_change) in the private repository, and this
  branch pins that commit.
- After merge: Tasks deploys from main and the Mac release with the reporting code goes out; the app takes it at its
  hourly check. Check: Home's Tasks status shows `mac_app_build` equal to `mac_feed_build`.
