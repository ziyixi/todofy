# Watch takes the login, status and reminder plugins

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `watch/app.toml` names the plugins `login`, `notifications` and `status`, and `watch/worker/src/BUILD.bazel` brings them
  in. Watch already ran on their code, so nothing changes in production; from now on a release without what they need
  does not build.
- Their six ready fault tests run on Watch (`watch/faults/`), and replace the one that only saw a reminder arrive.
- `reminderFaults` takes the fakes of what else the app's alarm calls as its third argument, before the app starts: a
  host faked after the start is refused. Watch is its first user.
- Watch keeps its own backup job, because of its evidence copies ([backup-kit](../../../packages/backup-kit/README.md)).
