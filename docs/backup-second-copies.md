# Second backup copies: layout and request estimate

A-tier state (data nothing can regenerate) gets a second copy outside R2: each app's newest backup, written through
Storage's [`BackupObjects`](../storage/README.md#backupobjects) entrypoint into the app's own Dropbox namespace. Tasks,
Personal MCP, the links app, Mailsort and Watch copy theirs with the shared
[`@ziyixi/backup-copy`](../packages/backup-copy/README.md); Mail Hero, Todofy and Home are not copied yet. This page
describes the layout and estimates how many Storage and Durable Objects requests a day the copies add, against the
1,000,000 Durable Objects requests a billing period includes. It uses only counts that follow from the code; a live
size is a named placeholder, to be read from the newest manifest (its parts), from a `backup_now` or `backup_verify`
run's counters (`parts`), or from the account's own usage page.

## Layout

Each app's binding `BACKUP_COPIES` carries the props `{ app, namespace }` (`<app>` and `<app>-copies`), which Storage's
`BACKUP_OBJECT_CALLERS` pairs; the namespace starts at tier A. A copy keeps every key it has in the app's bucket:

```text
backups/<job start>/...            a daily backup's parts, then its manifest.json (last)
manual/<job start>/...             a manual one's, for the apps that keep it apart (Tasks)
evidence/<key>                     Watch's evidence copies, one per key, named by many manifests
```

A copy is complete only once its `manifest.json` is there, so a later retention can delete a whole snapshot by its
manifest: the parts it names, then the manifest, and an `evidence/` copy once no kept manifest names it (as Watch's own
retention does in R2). Nothing deletes a copy yet, and BackupObjects has no delete; `latest.json` and `state.json` are
not copied (BackupObjects is create-only, and the newest manifest is the newest key under `backups/`).

## What one copied object costs

Each `BackupObjects` call (`storage/worker/src/backup-objects.ts`) is one service-binding call into the Storage Worker
and one request to its Durable Object `StorageState`, which does the work (`state.ts` `backupObjectCreate`,
`backupObjectStat`, `backupObjectList`). So, per call:

| Call | Storage requests | Durable Objects requests (StorageState) | Other |
| --- | --- | --- | --- |
| `create` (one object, at most 32 MiB, create-only) | 1 | 1 | one Dropbox upload |
| `stat` (one key) | 1 | 1 | one Dropbox metadata read |
| `list` (one page, at most 100 objects) | 1 | 1 | one Dropbox listing read |

The copying app runs the copy from its own Alarm: each step is one Alarm invocation, one more Durable Objects request
of the app's own object, and creates at most `K` = 10 objects or 32 MiB of them (at least one), so `O` objects take
`⌈O / K⌉` steps. The invocation that starts a copy's job calls nothing: Tasks, Personal MCP and the links app start it
in the one that finishes the backup, Mailsort and Watch in one of its own right after it (`J` = 1 for those two, else
0). A step reads the manifest from the app's bucket once, and each object once when it fits one 4 MiB content-hash
block, else twice (its hash, then the stream it creates from); Watch's step also reads the manifest of the last
complete copy. Those are R2 reads, not Durable Objects requests. The copy lists nothing. It reads an object's metadata
(`stat`) only after a create found the key there, or before retrying the object a failed step stopped at. These
requests are not in Storage's per-key request counters, so Storage's own request budget does not see them; the Durable
Objects request count does.

The status adds requests in one app only. The links app's `Ops.status` reads the copy's facts from its LinksBackup
object, one more Durable Objects request at each call besides the one that arms the backup's Alarm, and that object
reads `state.json` once more (an R2 read). Home calls it at each of its half-hourly ticks and when the owner refreshes,
so `T_links` is at least 48 a day. The other apps answer the copy's facts from the object their status already reads.

Per app and day, with `O` objects copied and `S` stat calls:

```text
Storage requests        = O + S
Durable Objects requests = O + S + ⌈O / K⌉ + J        (the links app: + T_links)
```

`S` is 0 on a day without a failure, except for Watch's first copy in an object (below). A failed step adds at most
one `stat` and one more step; a copy that ended failed and is tried again (an hour later, at most three times for a
backup) resumes where it stopped with one `stat`.

## Objects per daily backup, by app

`P` is the number of parts of the app's newest backup (each manifest lists them). Each backup is its parts plus one
manifest; an empty table writes no part.

| App (A tier) | Layout (code) | Objects per backup | Floor from the code |
| --- | --- | --- | --- |
| Tasks | one part per table and step; a step reads at most 15 pages of 100 rows (`tasks/worker/src/backup*.ts`) | `1 + P_tasks` | one part per non-empty table: at most 24 objects while every one of the 23 tables fits one step |
| Personal MCP | one part per table, and one for the KV keys, per step of 4 MiB of rows | `1 + P_mcp` | at most 12 while each of the 10 tables and the KV keys fit one step |
| Links | parts per table and step (`links/worker/src/backup*.ts`) | `1 + P_links` | at most 4 while each of the 3 tables fits one step |
| Mailsort | parts per table and step (`mailsort/worker/src/backup.ts`) | `1 + P_mailsort` | at most 19 while each of the 18 tables fits one step |
| Watch | parts per table and step, and each evidence copy its manifest names (`watch/worker/src/backup.ts`) | `1 + P_watch + E_watch_new` | at most 15 for the 14 tables it holds, plus the evidence copies the last complete copy did not name (all `E_watch` in an object's first copy) |
| Todofy (not copied yet) | one part per table and Alarm invocation (`todofy/worker/todofy/runtime/backup.py`) | `1 + P_todofy` | at most 11 while every one of the 10 tables fits one invocation |
| Home (not copied yet) | one part per table and step of 4 MiB of rows (`dashboard/worker/src/backup.ts`) | `1 + P_home` | at most 9 while each of the 8 tables fits one step |
| Mail Hero (not copied yet) | a snapshot: five control files, the database pages, and one file per object of its mail store (`mail-hero/cloudflare/src/native/native-backup-*.ts`) | `5 + P_mh_db + N_mh_objects` | grows with the store: raw originals, parsed bodies, attachments and frozen payloads |

Storage keeps its own backup in R2 only (a copy of it into itself would not survive the loss it guards against), and
Model Router's request log is B tier, so neither is copied. Quant and Newsletter are not Workers and do not reach
`BackupObjects`.

## The daily estimate

A whole copy of every small app's newest backup, one step per `K` objects:

```text
D_small = Σ over the copied apps of (1 + P_app) + ⌈(1 + P_app) / K⌉
```

While the tables fit one step each, the floors of the five copied apps sum to 74 objects a day (24 + 12 + 4 + 19 + 15),
plus Watch's new evidence copies; with `K` = 10 and `J` that is at most 74 + 3 + 2 + 1 + 3 + 3 = 86 Durable Objects
requests a day, and with the links app's status reads (`T_links`, at least 48) about 134, about 0.4% of the
1,000,000 / 30 ≈ 33,333 a day a 30-day billing period allows. Todofy and Home would add at most 20 objects and 4
steps. A bigger table adds one part per further step, so the small apps stay in the hundreds a day unless a table
grows by orders of magnitude. Watch's evidence, like Mail Hero's mail store below, is copied once per object: a copy
skips the evidence copies the last complete copy's manifest named, so once an object has copied a backup, a day costs
its new evidence, not all of it. The first copy in an object skips nothing, since the object holds no copy state yet:
the first after the release, and the first after a restore into a new object (`WATCH_OBJECT` moved). It creates all
`E_watch` evidence copies in `⌈(1 + P_watch + E_watch) / K⌉` steps; after a restore every one the namespace already
holds answers `REVISION_CONFLICT` and is read by a `stat`, so `S` reaches `E_watch` once, without a failure.

Mail Hero is the term that decides it. A whole copy of each snapshot creates `5 + P_mh_db + N_mh_objects` objects a
day, so its cost grows with everything the mail store holds, not with the day's new mail. Its snapshot files are
named by their source key (`objects/<sha256 of the key>.bin`), so a copy can skip what the namespace already holds:
one listing of the namespace's object files a day (`⌈N_mh_objects / 100⌉` list calls) and a create for each object
that is new, about three per new mail (the original, its parsed body and its frozen payload) plus one per
attachment. Mail Hero takes about 50 to 100 mails a day, and at most 300 a UTC day by its own ingest limit
(`INGEST_DAILY_MESSAGE_LIMIT`), so its new objects stay in the hundreds a day, at most `300 × (3 + A)` for `A`
attachments per mail.

```text
D_mail_hero (whole snapshot)   ≈ (5 + P_mh_db + N_mh_objects) × (1 + 1 / K)
D_mail_hero (new objects only) ≈ ⌈N_mh_objects / 100⌉ + (5 + P_mh_db + new objects) × (1 + 1 / K)
```

The decision for the second copies follows: the small apps' whole backups cost little at any realistic size, while
Mail Hero's copy must create only new objects, or `N_mh_objects` a day comes off the Durable Objects allowance. To
compare against the period's remaining requests, put the live values in: `P_app` from each newest manifest or
`backup_verify` run, `N_mh_objects` from Mail Hero's newest snapshot marker (`object_count`), and the period's own
count of Durable Objects requests so far from Home's Cloudflare page.

## Growth without a retention

Nothing deletes a copy yet, so each copied app's namespace grows by about one backup a day: `365 × B_app` a year for
`B_app` the bytes of its newest backup (the sum of its manifest's parts), and Watch's also by its new evidence. A
backup of 10 MB a day is 3.65 GB a year, under 1% of Storage's 500 GB quota, so until the apps' `B_app` together near
a gigabyte no retention is needed for years. Read `B_app` from each manifest and the namespaces' bytes from Storage's
console (its scan) to check. A rolling retention (whole snapshots by manifest, through Storage's manifest cleanup) can
come once that check says so.
