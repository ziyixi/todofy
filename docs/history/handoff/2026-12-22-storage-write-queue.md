# One line for Storage's Dropbox commits

Branch: claude/project-thread-lgfysl
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

First of three steps the owner chose on 2026-12-22: one interface and one set of rules for stored files, without moving
any data. The next two are a declaration of every store in `app.toml` and a shared files library tried on two apps.

## Done

- `storage/worker/src/write-queue.ts`: every Dropbox commit that Storage makes for itself, for `BackupObjects` and for
  the three derived keys runs alone, in the order it came. A 429 from Dropbox pauses the whole line for its Retry-After
  (at most five minutes); a write that cannot start within 45 seconds is refused with the same retryable 429 before
  Dropbox sees its commit ([Storage README](../../../storage/README.md#write-queue)).
- An application key's writes skip the line and keep their requests and answers. Whether they join it is decided
  separately, after a review.
- The nightly backups keep their start times. At most about twelve writers meet, so the line clears them in seconds, and
  moving the times would add nothing to what the line already does.

## Evidence

- `//storage:check` passes locally: 9 of 9 targets, with the workerd runtime tests.
- The full record of an application key's session (arguments, statuses, headers and bodies of an upload, a batch, a
  conflict, a rate limit and the reads) has the same digest on the unchanged `main` and on this branch, with the line
  idle and with it paused. The test keeps the recorded lines.
- A replay of a night when several copies start together meets many 429s on the unchanged `main` and fails there; on
  this branch it gets none and every object is stored.
- A unit test keeps Dropbox down for 24 hours: callers get a retryable answer within 45 seconds, nothing piles up, and
  the first write after recovery goes through.

## After release

- Storage's status and the owner console must read as before; no migration, setting or secret changes.
- The mornings after the release are followed in `handoff/storage-write-queue-nights.md`.
