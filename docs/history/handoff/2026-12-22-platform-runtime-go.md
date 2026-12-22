# The platform's own programs in Go on the service framework

Branch: claude/project-thread-vs9fxx
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The host observer, the status API, the operations channel, the daily backup and the restore are one Go program
  (`platform/go/cmd/platform`) on `packages/go-service` and `packages/go-jobkit`. The Python package
  `platform/src/personal_cloud`, its tests, its image rules and its dependencies are deleted in the same change.
- The backup is the declared job `platform-backup` ([jobs](../../jobs.md)): a missed or interrupted run is made up for
  within the day, from the same snapshot.
- `platform/faults` runs the real program while Kubernetes, Newsletter, Fleet or Storage hangs, refuses or answers with
  nonsense, while the disk is full, and after it is killed in the middle of an operation, a backup or a restore.
- The clean-host drill's Storage stand-in and its backups come from the image's own program, no longer from a second
  copy of the format.
- Additions to the framework, each optional: `Get` routes, `OpenAt`, `OpenObjects`, `Request.Answers`,
  `Options.BadRequest` in go-service; `StorageKey` and a deadline for each Storage call in go-jobkit; `release_inputs` of
  `go_service_image`.

## Evidence

- Old and new programs on the same generated inputs: 23,000 observations (6,000 of them with what Flux delivers) and 8,000
  status answers with no difference; 3,000 signed and damaged operation requests with one intended difference (below).
- Backups of about 230 generated databases, eight of them large, made by either program restore with the other, row for
  row. A backup made by the Python program therefore restores with the Go one.
- In the real image with a read-only root and 512 MB of memory: backup and restore of 200,000 rows (115 MB).

## What changed on purpose

- A request body on the operations channel whose value the codec would write differently is refused as a wrong signature
  (`SIGNATURE_INVALID`, 401) and no longer as `INVALID_ARGUMENT`. Home sends no such body.
- The restore's log line names the databases as one comma-separated text.
- The backup's work folder is the job's own folder under `PLATFORM_STATE_DIR`; `BACKUP_WORK_DIR` is gone, and the restore
  unpacks under `TMPDIR`.

## After release

[What to check](../../../handoff/vps-platform-live-checks.md).
