# Second-copy pull-back on a new account

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-10

## Done

- Storage `BackupObjects.get(key)`: an object's metadata and content from the caller's own namespace, null when
  absent; refused while a restore is unfinished, like the other calls. `readObject` streams the Dropbox download.
- `@ziyixi/backup-copy` pull-back (`src/pull.ts`, README "Pull-back"): with a `pullRoot`, the first invocation with
  the binding lists the namespace's root once for the newest complete copy; `present` when the bucket has its manifest
  (the case on today's account: one listing, no content read), else it puts the copy back into the empty bucket in
  bounded steps, sizes and Dropbox content hashes checked, the manifest last, then `latest.json` (`pullLatest`) when the
  bucket has none. The copy direction waits only while the check lists. State key `second_copy_pull`.
- Wired into Home, Tasks, Personal MCP, the links app, Mailsort and Watch (`pullRoot: BACKUP_ROOT`,
  `pullLatest: LATEST`). Personal MCP keeps the new key out of its KV backups (`STATE_KEYS`).
- `runCopy` stores the copy's `since` in the invocation that found the binding even when the check takes it.
- Tests: package `pull_test` (bounded steps, present, none, hold, mismatch, retries, latest.json); Home's node test
  pulls a whole backup back within its per-step call bound; Mailsort's workerd test pulls a copy back over the real
  service binding and restores it into a new object (row counts equal). The app tests now expect the check's one
  listing before the first copy.
- Docs: package README, `docs/backup-second-copies.md` (cost table `get`, "Pull-back on a new account"), each app's
  `docs/backup.md` second-copy section, Storage README, `docs/rebuild.md` data section.

## Remaining

- Mail Hero (object files under `objects/`) and Todofy (Python) have no pull-back yet.
- After merge: each app's next Alarm logs one `{"second_copy":{"pull":"present",...}}` (or `none` for an app with no
  copy yet); no `pull_failed`.

## Evidence

- Local, before the rebase onto main: `//packages/backup-copy/...`, `//storage/worker/...` and the six apps'
  `worker/...` tests (244 targets) pass, the five that failed first rerun after their fixes. After it:
  `test_shared_code.py` within its baseline, docs audit and handoff check pass; the rest is the branch CI's.
