# `@ziyixi/backup-copy`

The second copy of an app's newest complete backup, compiled into each TypeScript app that keeps one: from the app's own
R2 bucket into its own Dropbox namespace through Storage's [`BackupObjects`](../../storage/README.md#backupobjects)
binding, whose props `{ app, namespace }` and Storage's `BACKUP_OBJECT_CALLERS` allowlist name the namespace.
Its only runtime dependency is `@ziyixi/worker-kit`, which limits the duration of each call. Apps with
`[plugins.second_copy]` in `app.toml` use [`backupHost`](../backup-kit/README.md#the-whole-backup-backuphost)
or call `runCopy` directly.
[docs/backup-second-copies.md](../../docs/backup-second-copies.md) has the apps, the layout, the request estimate and how
old copies are retired.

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
- A job's first step first checks the newest complete copy is still whole: its manifest is in the namespace, and so
  are up to `CHECK_OBJECTS` (3) of the objects it names (first, last and between, from the bucket's manifest while
  the bucket holds it), each with its size: one bucket read and at most four `stat` calls a job. What is not counts
  until a later check finds none; a check whose call failed changes nothing.
- A job that ended failed is tried again from where it stopped an hour later, three times at most for that backup;
  then the copy waits for a newer backup. After `storage_error`, `caller_not_allowed` or `quota_exceeded`, which say
  nothing about the backup, it goes on every `OUTAGE_RETRY_MS` (3 hours): once a long Dropbox outage ends, every app
  catches up within hours, not with its next daily backup. A backup whose retention deleted it while a newer one
  exists is left for that one.
- An object a source marks `shared` (the files under `evidence/`, Mail Hero's object files: many backups name them) is
  skipped when the manifest of the last complete copy named it too, so each is copied once. When the check of that copy found
  files gone, its manifest is not believed: the job reads each shared object's metadata (or lists the `listed` prefix)
  and copies again what the namespace lacks.
- An object may have a `target`, its key in the namespace when that is not its key in the bucket: Mail Hero's object
  files, which each snapshot holds under its own prefix and the namespace holds once under `objects/`. A source with a
  `listed` prefix lists that prefix of the namespace (BackupObjects `list`, `LIST_PAGE` objects a page,
  `OBJECTS_PER_STEP` pages a step) once a job, before it copies, when no last complete copy's manifest is there to
  say what is copied already (the first copy, one after the object lost its state, one whose last copy's backup is
  gone from the bucket): a `shared` object the listing holds with its size is skipped, one it holds with another size
  is `copy_conflict`. A failed listing call is tried again a minute later from the page it stopped at (Storage's
  continuation lasts 24 hours), and from the first page only when Storage answers `CURSOR_INVALID`; a job resumed
  after a failure keeps a listing it finished and lists an unfinished one again from the first page.

`partObjects` makes `CopySource.objects` of the parts backup-kit's `manifestParts` read from a manifest: each part's key
and size, and `too_many_parts` as `too_many_objects`. `evidenceSource(format)` is the source of a manifest that names
files under `evidence/` besides (Books, Piano, Traces, Watch), each of them `shared`. `manifestJson`, `isRecord` and
`isCount` are for a manifest an app reads itself (Mail Hero's). `newestOf` gives
`CopyDeps.newest` from an app's backup state: its `last_key` and `last_backup_at`, null before the first backup.

## Pull-back

A new account has empty buckets, while each app's Dropbox namespace still holds the copies of its backups. A source
with a `pullRoot` (the apps' `backups/`), over a binding that has `get` (Storage's `BackupObjects` reads back only its
caller's own namespace), checks once, before its first copy, for a copy the bucket lacks. The state lives under
`PULL_KEY`, beside `COPY_KEY` and kept out of backups the same way.

- The check lists the namespace's root (`LIST_PAGE` objects a page, `OBJECTS_PER_STEP` pages a step) for the newest
  complete copy: the greatest `<root><name>/` holding a manifest. The copy direction waits until it is listed, so a
  copy made meanwhile is never the one it finds. None ends it `none`; one whose manifest the bucket has ends it
  `present`: on an account that has its buckets the check is one listing and one metadata read.
- Storage that cannot serve the namespace yet never ends the check or a pull. On a new account it always starts so: its
  own restore comes first and Dropbox is connected after it. `NOT_CONFIGURED` (`storage_not_connected`),
  `RESTORE_RUNNING` (`storage_restoring`), `CALLER_NOT_ALLOWED` and three failed steps in a row, `RETRY_MS` apart
  (`list_failed`, in a pull `storage_error`), are tried again, however often: every `SOON_RETRY_MS` (five minutes) on the
  object's first day, when somebody is setting the account up, then every `FAILED_RETRY_MS` (an hour). Each try is one
  Alarm and one call. `pullWaits` is the code waited for, which the copy's status reports as `failed` and ops-v1 as
  `second_copy_failed` (below).
- Otherwise it puts that copy back into the bucket under the same keys, in bounded steps like a copy's (at most
  `OBJECTS_PER_STEP` objects or `STEP_BYTES`), the manifest last, and with a `pullLatest` key points the bucket's
  `latest.json` at it when the bucket has none. Each object is read through `get`, its size checked against the
  manifest and its Dropbox content hash against Storage's metadata; one the bucket holds with the same size counts as
  pulled, one with another size is `copy_conflict`. The app's own restore then finds the backup as it would have on
  the old account. [`storeHost`](../backup-kit/README.md#a-store-that-restores-itself-storehost) and
  [`d1StoreHost`](../backup-kit/README.md#a-d1-database-that-restores-itself) automatically restore empty stores.
  Other applications follow their own recovery procedure.
- Backups the new object made meanwhile are never replaced: a pull writes only absent keys under the copy's own prefix,
  and a `latest.json` that is there keeps naming the newer backup, so the owner's restore then names the pulled one. A
  pull whose parts such a backup's retention deleted (a prefix without its manifest) starts over.
- A failed step is tried again `RETRY_MS` later from its object. A pull that found the copy itself wrong (a missing or
  different part, an invalid manifest) starts again from where it stopped `FAILED_RETRY_MS` later, three times at most.
  Then it takes the complete copy before that one, and ends with the code only when no older one is left. `BAD_REQUEST`
  ends the check at once. Either way the copies go on, and logs carry prefixes, counts and codes only.
- One invocation takes at most one step, the check's or the copy's.

## Status

`copyFacts` gives the closed status `not_configured`, `waiting`, `copying`, `ok` or `failed`, the newest complete
copy's time and its backup's, and the failed job's code or what the pull-back waits for (`COPY_FAILURES`). `copyOps` gives ops-v1 the counters
`second_copy_at_ms` and `second_copy_backup_at_ms` and the warnings `second_copy_failed` (its code counted),
`second_copy_missing` (`copy_missing`: the files the last check of a complete copy found gone or changed) and
`second_copy_stale` (the copied backup older than the app's own `backup_stale` bound, or no copy that long after the
binding came). Without the binding it reports nothing, nor without facts (null or undefined: the app read none).
`copySignals` gives the same counters and each warning as an ops-v1 signal with the severity the app passes (its
proto's `WARNING`, so the package needs no proto). `backupHost` reports these signals, while Mail Hero maps
`copyOps` to its own signals. `copyStale` says whether `copyOps` warns
`second_copy_stale`, what an app's backup status shows of its copy.

`@ziyixi/backup-copy/testing` has the test doubles: an in-memory `FakeBackupObjects` and `MemoryKv` for Node, and a
Worker module with the entrypoint `BackupObjects` for Miniflare; both create, stat, list and get.

## Checks

```sh
bazel test //packages/backup-copy:check
```
