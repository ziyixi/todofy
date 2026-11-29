# `@ziyixi/backup-copy`

The second copy of an app's newest complete backup, compiled into each app that keeps one (Tasks, Personal MCP, the
links app, Mailsort and Watch): from the app's own R2 bucket into its own Dropbox namespace through Storage's
[`BackupObjects`](../../storage/README.md#backupobjects) binding, whose props `{ app, namespace }` and Storage's
`BACKUP_OBJECT_CALLERS` allowlist name the namespace. It is TypeScript source with no runtime dependency (Web Crypto
and Streams only); [docs/backup-second-copies.md](../../docs/backup-second-copies.md) has the layout, the request
estimate and how a later retention would delete a copy.

## Copying

The app calls `runCopy` from its own Alarm after its backup step, with `held` while its backup job or a restore runs,
and arms its next Alarm for `copyDue` as well. The state lives in the object's key-value storage under `COPY_KEY`,
which the app keeps out of its own backups.

- A copy job copies the newest complete backup: every object its manifest names, in order, and the manifest last,
  each under its key in the app's bucket. A copy is complete only once its manifest is there.
- A step copies at most `OBJECTS_PER_STEP` objects (10) or `STEP_BYTES` (32 MiB) of them, at least one, a second
  apart. An object that fits one 4 MiB content-hash block is read once and hashed in memory; a larger one is read
  twice, once to hash it a block at a time and once as the stream the create sends, the second read pinned to the
  first's ETag. No object is held whole above 4 MiB.
- A create that finds the key there (`REVISION_CONFLICT`) reads its metadata: the same size and Dropbox content hash
  is the object copied before; any other is `copy_conflict`, which ends the job and is never overwritten.
- A failed step is tried again `RETRY_MS` (a minute) later from the object it stopped at, whose metadata it reads
  before creating, so a create that landed is not sent again; three in a row end the job with `storage_error`.
  `CALLER_NOT_ALLOWED`, `QUOTA_EXCEEDED`, `UPLOAD_TOO_LARGE` and `BAD_REQUEST` end it at once.
- A job that ended failed is tried again from where it stopped an hour later, three times at most for that backup;
  then the copy waits for a newer backup. A backup whose retention deleted it while a newer one exists is left for
  that one.
- An object a source marks `shared` (Watch's evidence, which many backups name) is skipped when the manifest of the
  last complete copy named it too, so each is copied once.

`manifestJson` and `familyParts` read an app's manifest for its `CopySource.objects`: JSON of the app's format, and
the parts its families (tables, the KV keys) name in order, each under the backup's prefix.

## Status

`copyFacts` gives the closed status `not_configured`, `waiting`, `copying`, `ok` or `failed`, the newest complete
copy's time and its backup's, and the failed job's code (`COPY_FAILURES`). `copyOps` gives ops-v1 the counters
`second_copy_at_ms` and `second_copy_backup_at_ms` and the warnings `second_copy_failed` (its code counted) and
`second_copy_stale` (the copied backup older than the app's own `backup_stale` bound, or no copy that long after the
binding came). Without the binding it reports nothing.

`@ziyixi/backup-copy/testing` has the test doubles: an in-memory `FakeBackupObjects` and `MemoryKv` for Node, and a
Worker module with the entrypoint `BackupObjects` for Miniflare.

## Checks

```sh
bazel test //packages/backup-copy:check
```
