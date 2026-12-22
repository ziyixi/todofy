# Second backup copies: layout and request estimate

A-tier state (data nothing can regenerate) gets a second copy outside R2: each app's newest backup, written through
Storage's [`BackupObjects`](../storage/README.md#backupobjects) entrypoint into the app's own Dropbox namespace. Tasks,
Personal MCP, the links app, Mailsort, Watch, Money, Books, Piano, Programs, Traces, Todofy and Home copy theirs with the shared
[`@ziyixi/backup-copy`](../packages/backup-copy/README.md), calling BackupObjects over JS RPC. Mail Hero copies its snapshots with the
shared library too. Every namespace but the private application's keeps only the newest seven backups and the one a
restore drill proved: a [rolling retention](#rolling-retention) retires older ones with no approval per run (owner
2026-12-14), and Mail Hero's also the object files no kept snapshot names, so the copy does not keep mail Mail Hero's
own retention deletes.
This page describes the layout and estimates how many Storage and Durable Objects requests a day the copies add, against the
1,000,000 Durable Objects requests a billing period includes. It uses only counts that follow from the code; a live
size is a named placeholder, to be read from the newest manifest (its parts), from a `backup_now` or `backup_verify`
run's counters (`parts`), or from the account's own usage page.

Newsletter's SQLite database on the VPS goes the other way: its daily backup goes straight
into Storage's namespace `vps-copies` in Dropbox, and Storage copies each one into its own R2 bucket `storage-backups`
under `vps-copies/`, keeping the newest seven ([VPS backup](../storage/docs/vps-backup.md#the-second-copy)).

Storage restores the newest copy in each namespace into a scratch database every month and checks it against its
manifest (Mail Hero's snapshots file by file; [restore drills](../storage/docs/restore-drill.md)); a finding or a month
without a pass warns on Storage's Home tile.

What each stateful public app declares (generated from its `[platform]` by
[`catalog.py`](../tools/service-catalog/catalog.py); a pending capability names the handoff that tracks it):

<!-- BEGIN service-catalog second-copy-table -->
| App | Backup | Second copy | Restore drill |
| --- | --- | --- | --- |
| `api` | binding `BACKUPS` | `api-copies` | by storage |
| `books` | binding `BACKUPS` | `books-copies` | by storage |
| `dashboard` | binding `BACKUPS` | `home-copies` | by storage |
| `kv-store` | job `kv-store-backup` | by storage | by storage |
| `links` | binding `BACKUPS` | `links-copies` | by storage |
| `mail-hero` | binding `BACKUP_STORE` | `mail-hero-copies` | by storage |
| `mailsort` | binding `BACKUPS` | `mailsort-copies` | by self |
| `model-router` | binding `BACKUPS` | one copy by design | by self |
| `money` | binding `BACKUPS` | `money-copies` | by storage |
| `newsletter` | job `platform-backup` | by storage | by storage |
| `personal-mcp` | binding `BACKUPS` | `personal-mcp-copies` | by self |
| `piano` | binding `BACKUPS` | `piano-copies` | by storage |
| `recall` | archive `recall-archive-v1` | one copy by design | by self |
| `storage` | binding `STORAGE_BACKUPS` | one copy by design | by self |
| `tasks` | binding `BACKUPS` | `tasks-copies` | by storage |
| `todofy` | binding `BACKUPS` | `todofy-copies` | by storage |
| `traces` | binding `BACKUPS` | `traces-copies` | by storage |
| `watch` | binding `BACKUPS` | `watch-copies` | by self |
<!-- END service-catalog second-copy-table -->

## Layout

Each app's binding `BACKUP_COPIES` carries the props `{ app, namespace }` (`<app>` and `<app>-copies`, `<app>` its
Worker's name: `home` for Home), which Storage's `BACKUP_OBJECT_CALLERS` pairs; the namespace starts at tier A. A copy
keeps every key it has in the app's bucket:

```text
backups/<job start>/...            a daily backup's parts, then its manifest.json (last)
manual/<job start>/...             Tasks' manual ones made before 2026-12-22
evidence/<key>                     Watch's evidence copies, one per key, named by many manifests
```

Mail Hero's snapshots keep their own layout, except their object files: a snapshot's manifest names each mail-store
object by its key (`objects/<sha256 of the key>.bin`), whose bytes never change, so the namespace keeps each one once,
at the root (its bucket keeps them once too, by their own hash:
[the bucket's layout](../mail-hero/docs/native-backup.md)):

```text
objects/<sha256 of the key>.bin            each object file once, named by every snapshot that holds it
snapshots-v2/<date>/<id>/...               a snapshot's control files and database pages, then its manifest.json (last)
```

A copy is complete only once its `manifest.json` is there, so a later retention can delete a whole snapshot by its
manifest: the parts it names, then the manifest, and an `evidence/` copy or a Mail Hero object file once no kept
manifest names it (as Watch's own retention does in R2). Every copy but the private application's has such a retention
(below); BackupObjects itself has no delete;
`latest.json`, `state.json` and Mail Hero's `verified-v2/` markers are not copied (BackupObjects is create-only, and
the newest manifest is the newest key under its prefix; a marker's facts are its manifest's hash, size and file
count). A new account's Mail Hero restores the newest snapshot from its namespace by itself
([its manual](../mail-hero/docs/native-backup.md#自动恢复)). To look at one offline, put its directory and the object files
its manifest names (from `objects/` into its own `objects/`) back together: that is the whole snapshot, as the restore
tool downloads it. A receipt rebuilt from the copied manifest checks the files only against that manifest, unless a
download of the same backup was kept with its receipt before.

## What one copied object costs

Each `BackupObjects` call (`storage/worker/src/backup-objects.ts`) is one service-binding call into the Storage Worker
and one request to its Durable Object `StorageState`, which does the work (`state.ts` `backupObjectCreate`,
`backupObjectStat`, `backupObjectList`). So, per call:

| Call | Storage requests | Durable Objects requests (StorageState) | Other |
| --- | --- | --- | --- |
| `create` (one object, at most 32 MiB, create-only) | 1 | 1 | one Dropbox upload |
| `stat` (one key) | 1 | 1 | one Dropbox metadata read |
| `list` (one page, at most 100 objects; only Mail Hero's copy lists) | 1 | 1 | one Dropbox listing read |
| `provenBackup` (Mail Hero retention) | 1 | 1 | none, reads the persisted drill result |
| `retire` (one cleanup manifest; only Mail Hero's copy) | 1 | 1 | none: Storage's own Alarm then checks, moves and purges |
| `get` (one key of the caller's own namespace; only a pull-back) | 1 | 1 | one Dropbox download |

The copying app runs the copy from its own Alarm: each step is one Alarm invocation, one more Durable Objects request of
the app's own object, and creates at most `K` = 10 objects or 32 MiB of them (at least one), so `O` objects take
`⌈O / K⌉` steps. The invocation that starts a copy's job calls nothing: Tasks, Personal MCP, the links app and Todofy
start it in the one that finishes the backup, Mailsort, Watch, Mail Hero and Home in one of its own right after it
(`J` = 1 for those four, else 0). Mail Hero's coordinator takes a copy step only in an Alarm invocation with no job and
no maintenance pass due, and Todofy's only in one without a summary or run step, so a copy step never takes the place of
due work: a job, snapshot or summary that comes due during a step waits at most for that one step. A step reads the
manifest from the app's bucket once, and each object once when it fits one 4 MiB content-hash block, else twice (its
hash, then the stream it creates from); Watch's step also reads the manifest of the last complete copy. Those are R2
reads, not Durable Objects requests. Only Mail Hero's copy lists, and only when the last complete copy's manifest is not
in its bucket to say which object files are there (below); besides, each app that pulls back lists its namespace's
`backups/` once (next section). A copy reads an object's metadata (`stat`) after a
create found the key there, before retrying the object a failed step stopped at, and in the first step of each TypeScript
app's job: that step checks the last complete copy is still whole, its manifest and up to
three of the objects it names (first, last and between) with their sizes, at most 4 `stat` calls and one R2 read of
that copy's manifest a job; files gone or changed raise `second_copy_missing` (`copy_missing`) until a later check
finds none. These requests are not in Storage's
per-key request counters, so Storage's own request budget does not see them; the Durable Objects request count does.

The status adds requests in one app only. The links app's `Ops.status` reads the copy's facts from its LinksBackup
object, one more Durable Objects request at each call besides the one that arms the backup's Alarm, and that object
reads `state.json` once more (an R2 read). Home calls it at each of its half-hourly ticks and when the owner refreshes,
so `T_links` is at least 48 a day. The other apps answer the copy's facts from the object their status already reads;
Home's are in HomeState itself, which its digest, GetBackupStatus and GetBackupOverview already read.

Per app and day, with `O` objects copied and `S` stat calls:

```text
Storage requests        = O + S
Durable Objects requests = O + S + ⌈O / K⌉ + J        (the links app: + T_links)
```

`S` is 0 on a day without a failure, except for Watch's first copy in an object (below). A failed step adds at most one
`stat` and one more step (a failed listing call one more `list` call: the listing goes on from the page it stopped at);
a copy that ended failed and is tried again (an hour later three times for a backup, then every 3 hours while Storage
is what failed) resumes where it stopped with one `stat`, and an unfinished listing from its first page.

## Pull-back on a new account

Before its first copy, each TypeScript app but Mail Hero checks its namespace once for a copy its bucket lacks
([`@ziyixi/backup-copy`'s pull-back](../packages/backup-copy/README.md#pull-back)): it lists `backups/` (one `list` per
100 objects, at most 10 a step) for the newest complete copy and reads nothing more when the bucket holds that copy's
manifest, which is the case on an account that has its buckets. On a new account the bucket is empty: the app reads
that copy back (`get`: one per object, its size and Dropbox content hash checked) and puts it into the bucket under
the same keys, the manifest last, then `latest.json` when the bucket has none. So after a move the restore finds the
backup in R2 as it did on the old account, and the owner only starts it. An app that backed itself up on the new
account first keeps its `latest.json`: name the pulled `backups/<job start>/` in the restore then.

The apps are released before Storage has a Dropbox connection (its own restore comes first,
[step by step](../storage/docs/backup.md#step-by-step)), so the check waits for it: one `list` an hour (24 Durable
Objects requests a day and app) until it is answered, no copy before that, and `second_copy_failed` on Home names what
it waits for (`storage_not_connected`, `storage_restoring`, `list_failed`). Within an hour of the connection the copies
are back.

Mail Hero, whose snapshots keep their object files under `objects/`, pulls nothing back: before a new coordinator takes
its first mail it lists its namespace and restores the newest snapshot straight into its empty database and mail
bucket, in steps ([its manual](../mail-hero/docs/native-backup.md#自动恢复)). It asks a Storage without a connection every
five minutes.

## Objects per daily backup, by app

`P` is the number of parts of the app's newest backup (each manifest lists them). Each backup is its parts plus one
manifest; an empty table writes no part.

| App (A tier) | Layout (code) | Objects per backup | Floor from the code |
| --- | --- | --- | --- |
| Tasks | one part per table and step; a step reads at most 4 MiB of rows (`packages/backup-kit/src/d1.ts`) | `1 + P_tasks` | one part per non-empty table: at most 24 objects while every one of the 23 tables fits one step |
| Personal MCP | one part per table, and one for the KV keys, per step of 4 MiB of rows | `1 + P_mcp` | at most 12 while each of the 10 tables and the KV keys fit one step |
| Links | parts per table and step (`packages/backup-kit/src/d1.ts`) | `1 + P_links` | at most 4 while each of the 3 tables fits one step |
| Mailsort | parts per table and step (`mailsort/worker/src/backup.ts`) | `1 + P_mailsort` | at most 24 while each of the 23 tables fits one step |
| Watch | parts per table and step, and each evidence copy its manifest names (`watch/worker/src/backup.ts`) | `1 + P_watch + E_watch_new` | at most 18 for the 17 tables it holds, plus the evidence copies the last complete copy did not name (all `E_watch` in an object's first copy) |
| Todofy | parts per table and step (`packages/backup-kit/src/d1.ts`) | `1 + P_todofy` | at most 11 while each of the 10 tables fits one step |
| Mail Hero | a snapshot: five control files, the database pages, and one file per object of its mail store (`mail-hero/worker/src/native-backup-*.ts`) | `5 + P_mh_db + N_mh_new` created, of `5 + P_mh_db + N_mh_objects` | the object files the namespace does not hold yet: raw originals, parsed bodies, attachments and frozen payloads of the new mail |
| Home | one part per table and step of 4 MiB of rows (`dashboard/worker/src/backup.ts`) | `1 + P_home` | at most 15 while each of the 14 tables it backs up fits one step |

Storage keeps its own backup in R2 only (a copy of it into itself would not survive the loss it guards against), and
Model Router's request log is B tier, so neither is copied. The private application and Newsletter are not Workers
and do not reach `BackupObjects`.

## The daily estimate

A whole copy of every small app's newest backup, one step per `K` objects:

```text
D_small = Σ over the copied apps of (1 + P_app) + ⌈(1 + P_app) / K⌉
```

While the tables fit one step each, the floors of the seven small copied apps sum to 108 objects a day (24 + 12 + 4 +
24 + 18 + 11 + 15), plus Watch's new evidence copies; with `K` = 10 and `J` that is at most
108 + 3 + 2 + 1 + 4 + 3 + 2 + 3 = 126 Durable Objects requests a day, and with the links app's status reads (`T_links`,
at least 48) about 174, about 0.5% of the 1,000,000 / 30 ≈ 33,333 a day a 30-day billing period allows. A bigger
table adds one part per further step, so the small apps stay in the hundreds a day unless a table
grows by orders of magnitude. Watch's evidence, like Mail Hero's mail store below, is copied once per object: a copy
skips the evidence copies the last complete copy's manifest named, so once an object has copied a backup, a day costs
its new evidence, not all of it. The first copy in an object skips nothing, since the object holds no copy state yet:
the first after the release, and the first after a restore into a new object (`WATCH_OBJECT` moved). It creates all
`E_watch` evidence copies in `⌈(1 + P_watch + E_watch) / K⌉` steps; after a restore every one the namespace already
holds answers `REVISION_CONFLICT` and is read by a `stat`, so `S` reaches `E_watch` once, without a failure.

Mail Hero is the term that decides it. A whole copy of each snapshot would create `5 + P_mh_db + N_mh_objects` objects
a day, so its cost would grow with everything the mail store holds, not with the day's new mail. Its object files are
named by their source key and kept once in the namespace, so the copy creates only the new ones (`N_mh_new`): about
three per new mail (the original, its parsed body and its frozen payload) plus one per attachment. Mail Hero takes
about 50 to 100 mails a day, and at most 300 a UTC day by its own ingest limit (`INGEST_DAILY_MESSAGE_LIMIT`), so its
new objects stay in the hundreds a day, at most `300 × (3 + A)` for `A` attachments per mail. Which object files are
there already comes from the last complete copy's manifest, an R2 read: its snapshot is yesterday's, which Mail Hero
keeps for 7 days. Only when that manifest is gone (no copy completed for a week, or the object lost its state) or
there is no copy yet does the copy list the namespace's `objects/`, once a job: `⌈N_ns / 100⌉` list calls in
`⌈N_ns / 1000⌉` steps for the `N_ns` object files the namespace holds, about the object files of the newest seven
snapshots under the rolling retention.

```text
D_mail_hero (whole snapshot)   ≈ (5 + P_mh_db + N_mh_objects) × (1 + 1 / K)
D_mail_hero (new objects only) ≈ (5 + P_mh_db + N_mh_new) × (1 + 1 / K) + 1
D_mail_hero (listing, rarely)  + ⌈N_ns / 100⌉ × (1 + 1 / K)
```

The decision for the second copies follows: the small apps' whole backups cost little at any realistic size, while
Mail Hero's copy creates only new objects, or `N_mh_objects` a day would come off the Durable Objects allowance. To
compare against the period's remaining requests, put the live values in: `P_app` from each newest manifest or
`backup_verify` run, `P_mh_db` and `N_mh_objects` from Mail Hero's newest manifest (its `database` and `object`
files), and the period's own count of Durable Objects requests so far from Home's Cloudflare page.

## Growth

Under the rolling retention a namespace holds the drill-proven backup and every newer one (a drill runs every 30 days,
so up to about 37 with the newest seven), and its trash what the last 14 days retired (about 30 right after a drill):
about `70 × B_app` at most for `B_app` the bytes of one backup (the sum of its manifest's parts), and Watch's also the
evidence they name. The code backup's `code-copies` holds about a week of runs, the full bundle they build on and
two weeks in its trash. Only the private application's copy grows by about one backup a day (`365 × B_app` a year;
10 MB a day is 3.65 GB a year, under 1% of Storage's 500 GB quota). Read `B_app` from each manifest and the namespaces'
bytes from Storage's console (its scan) to check.

An application that keeps its backups in its own namespace, beside data that stays, retires the old ones itself once
the owner switched that namespace's cleanup on
([an app's own backups](../storage/README.md#an-apps-own-backups)); its size then follows its live data and about a
month of changes, not its age. No application does this yet.

## Rolling retention

Old copies leave every namespace that Storage's `BACKUP_ROLLING_RETENTION` lists by rule, with no approval per run
(owner 2026-12-10 for Mail Hero, 2026-12-13 for the KV store, 2026-12-14 for every other copy): each app's second copy
but the private application's, `kv-copies`, `vps-copies` and the code backup's `code-copies`. Each batch goes through the same
[manifest cleanup](../storage/README.md#manifest-cleanup): every root and entry checked again, the entries moved into
the namespace's trash and deleted after the 14-day grace period; until then Home's `restore_trash` moves it back. A
restore pauses the namespace's retention until the owner switches its cleanup on again in Storage's console.

Storage plans every copy in the shared `backups/<job start>/` layout itself (`storage/worker/src/copy-retention.ts`,
registered in [backup-retention-v1](../contracts/backup-retention-v1/README.md) as `storage-copy`):

- Its Alarm's `retention` job plans one namespace at a time, once a day each, and at once after a drill proves another
  backup. It lists `backups/` (and Watch's `evidence/`) and keeps the newest seven complete backups (those with their
  `manifest.json`) and the newest backup a [restore drill](../storage/docs/restore-drill.md) proved.
- It retires only folders strictly older than that proven backup, complete or not, and only once their folder's time
  is two days old, a manifest before its parts. So a copy leaves only after a newer one is known to restore, and a copy
  being written is never touched. Without a passed drill, or with the proven backup gone from the copy, nothing leaves
  (the drill's own `restore_drill_stale` reports that).
- An `evidence/` object leaves when no kept manifest names it and it is two days old (Dropbox's `server_modified`);
  when a kept manifest cannot be read, none does that day.
- It writes `.storage-cleanup/rolling-<UTC time>.json` as Storage (the proven backup's manifest among its roots, so the
  cleanup fails with nothing moved if that backup changed) and starts the batch; one cut at the manifest's bounds goes on
  an hour later, and a failed plan is retried hourly (`copy_retention_failed` after three in a row). BackupObjects
  `retire` is refused there.
- Its cost a day per namespace: one Alarm invocation and a recursive listing (`⌈files / 500⌉` calls), plus Watch's kept
  manifests read for their evidence; then the cleanup's own steps, a few dozen Alarm invocations for a backup's parts.
  Together far under 1% of the Durable Objects allowance.

The code backup's runs share bundle parts and release assets across folders, so Storage plans `code-copies` with its
own planner on the same job (`storage/worker/src/code-retention.ts`, `storage-code-copy` in backup-retention-v1): the
same keep (the newest seven complete runs and the run the newest drill marker proved), only folders older than that run
and two days old, and from them only the files no staying run's manifest names, plus the unnamed assets two days old
([code backup](../storage/docs/code-backup.md#retention)).

Mail Hero's namespace would otherwise keep every snapshot's object files, the mail its own retention deletes from R2
(the originals after 7 days, the other content after 30) included. It keeps the newest seven complete snapshots,
the entire cutoff day and the last snapshot verified by Storage (`mail-hero/worker/src/second-copy.ts`).

- Once a day, in an Alarm invocation with nothing else due and only while the copy is idle with the newest snapshot
  copied, Mail Hero lists `snapshots-v2/` and retires only older unpinned snapshots. The listing goes on over as many
  steps as it needs (at most 40 pages each) and keeps one file of each snapshot; each day to retire is then listed for
  its files. A missing proven manifest or more than eight roots stops the plan. A changed pin or a new copy
  invalidates a saved plan.
  It lists `objects/` and retires only files no kept manifest names. Manifests come from `BACKUP_STORE` or,
  for a proven snapshot rotated out locally, the exact revision in Storage. If any hash or read fails, shared
  objects stay. Storage checks the current proven manifest is a root when it reads the cleanup.
- It writes one `storage-cleanup-v1` manifest (`.storage-cleanup/retention-<UTC time>.json`, at most 1,000 entries and
  256 KiB, the kept manifests as its roots) and calls BackupObjects `retire`. Storage takes that call only for a
  namespace its `BACKUP_ROLLING_RETENTION` lists, switches the namespace's cleanup on and runs its
  [manifest cleanup](../storage/README.md#manifest-cleanup) with no approval per run: every root and entry checked
  again, the entries moved into the namespace's trash, deleted after the 14-day grace period. A manifest cut at a
  bound is followed within the hour; Storage busy with another batch, within the hour with the same manifest.
- Each step reads the pin once. For S snapshots, budget `⌈S × (5 + P_mh_db) / 100⌉` snapshot list calls,
  and those of the retired days once more.
  Object scans take `⌈N_ns / 100⌉` list calls, ten pages per step, and at most one pinned manifest readback per
  step. A cleanup adds one `create` and one `retire`.
- Another lineage's snapshots are held for 60 days. A restore goes on with the old account's intake sequence; an
  account that opened without one (or a coordinator that lost its state) counts from the start, while the namespace
  still holds the old snapshots, perhaps the only copy left of that mail, and its first seven would retire them within
  a week. So a plan reads the intake sequence (`cut_seq`, which only
  grows) of the copied manifest (from `BACKUP_STORE`) and of the newest manifest it would retire (through BackupObjects
  `get`); when the retired one's is higher, or either cannot be read, it retires nothing that day, and Mail Hero
  reports `second_copy_retention_held` (`lineage_changed` or `lineage_unchecked`, `hold_days_left`) until 60 days after
  the hold began. Then it retires as before. Two manifest reads a day, only while a snapshot is to be retired.
- Each kept snapshot restores from the copy as above. Retired files stay in the trash for the grace
  period, and the owner can restore its batch from Home (`restore_trash`).
- Left open: a key that reappears in a snapshot copied while Storage is still moving a batch that retires its object
  file (the copy finds the file there and does not create it again). Mail Hero's keys are new for each mail, and a
  batch moves within minutes, while the next copy waits for the next day's snapshot.

Storage's monthly drill takes the newest complete snapshot in `mail-hero-copies` and checks every file its manifest
names, the object files at their shared path, against its size and SHA-256
([restore drills](../storage/docs/restore-drill.md#native-snapshots)). The drill verifies the copy at file level.
Storage keeps the successful prefix across failed drills. The
[rebuild drill](../tools/rebuild-drill/README.md) runs Mail Hero's own restore.

The VPS `kv-store` backup (`kv-copies`, owner 2026-12-13; `kv-store/go/sync/retention.go`) plans its own too: immediately
after committing a daily base manifest, in the same [job](jobs.md)
(so zero concurrent upload is in flight: its two jobs exclude each other), `kv-store` reads any drill-proven base manifest key from Storage's
`x-storage-proven-backup` list response header, keeps the newest seven complete base manifests plus the drill-proven
base, their deltas and all referenced `objects/<sha256>`, and commits `.storage-cleanup/kv-rolling-<UTC time>.json`
(at most 1,000 entries per batch, rooted at the newest and drill-proven base manifests). An incomplete manifest leaves
only once its key's time is two days old, and an unreferenced object only once every plan for two days found it
unreferenced (first-seen times kept beside the database, since a listing carries none). Storage verifies that any
existing drill-proven base is rooted (`proven_root_missing`) before moving entries into `.storage-trash/` for the
14-day grace period, while `kv-copy.ts` keeps the matching deduplicated R2 second copy under `storage-backups/kv-copies/`.
