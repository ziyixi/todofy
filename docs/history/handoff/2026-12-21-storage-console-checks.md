# Storage owner console checks

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: storage
Check: owner: verify Storage owner console views and actions after release

## Remaining

- Storage owner console (live since `71f87df7`): while applications are idle, owner may disconnect and reconnect
  Dropbox in the Storage console so the space tile populates (no Dropbox App Console change needed), then run
  扫描对象 to count each namespace's objects. 扫描对象 was done on 2026-12-03 (see
  `ops-owner-steps`); the reconnect for the space tile is not recorded as done.
- Not yet observed after the November 2 review's Storage release (`c5c1b7e0`): Storage's owner console showing its
  connection and no `INSUFFICIENT_SPACE`, `CONNECTION_INVALID` or `BAD_REQUEST` timed after that release (the console
  keeps the newest provider error until a reconnect; `UNAVAILABLE` alone is a transient rate limit), and Home showing
  every Worker, Storage and the private probes healthy. Only Storage's synthetic unknown-key 401 is recorded.

## Evidence

Durable Object errors on November 2 are all `clientDisconnected`, none a failed invocation (Home closes Ops calls
after reading status, inflating the usage error column without failing status ticks).

## Disposition

The outstanding checks moved to `handoff/storage-backup-live-checks.md`. Consolidation does not establish live acceptance.
