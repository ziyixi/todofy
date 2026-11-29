# Second backup copies: request estimate

A-tier state (data nothing can regenerate) gets a second copy outside R2: each app's newest backup, written through
Storage's [`BackupObjects`](../storage/README.md#backupobjects) entrypoint into the app's own Dropbox namespace. No
second copy exists yet. This page estimates, before one is written, how many Storage and Durable Objects requests a day
the copies would add, against the 1,000,000 Durable Objects requests a billing period includes. It uses only counts
that follow from the code; a live size is a named placeholder, to be read from the newest manifest (its parts), from a
`backup_now` or `backup_verify` run's counters (`parts`), or from the account's own usage page.

## What one copied object costs

Each `BackupObjects` call (`storage/worker/src/backup-objects.ts`) is one service-binding call into the Storage Worker
and one request to its Durable Object `StorageState`, which does the work (`state.ts` `backupObjectCreate`,
`backupObjectStat`, `backupObjectList`). So, per call:

| Call | Storage requests | Durable Objects requests (StorageState) | Other |
| --- | --- | --- | --- |
| `create` (one object, at most 32 MiB, create-only) | 1 | 1 | one Dropbox upload; the app reads the object from its own R2 first (one R2 read) |
| `stat` (one key) | 1 | 1 | one Dropbox metadata read |
| `list` (one page, at most 100 objects) | 1 | 1 | one Dropbox listing read |

The copying app runs the copy from its own Alarm, as every backup step does: each Alarm invocation is one more
Durable Objects request of the app's own object. A copy step that creates at most `K` objects adds `⌈O / K⌉`
invocations for `O` objects. These requests are not in Storage's per-key request counters (the README says so), so
Storage's own request budget does not see them; the Durable Objects request count does.

Per app and day, with `O` objects copied, `S` stat or list calls (to resume after a failed step, or to find what a
namespace already holds) and copy steps of `K` objects:

```text
Storage requests        = O + S
Durable Objects requests = O + S + ⌈O / K⌉
```

The second copy is a copy of the backup the app already made, so it adds no D1 reads and one R2 read per object.

## Objects per daily backup, by app

`P` is the number of parts of the app's newest backup (each manifest lists them). Each backup is its parts plus one
manifest; an empty table writes no part.

| App (A tier) | Layout (code) | Objects per backup | Floor from the code |
| --- | --- | --- | --- |
| Tasks | one part per table and step; a step reads at most 15 pages of 100 rows (`tasks/worker/src/backup*.ts`) | `1 + P_tasks` | one part per non-empty table: at most 24 objects while every one of the 23 tables fits one step |
| Todofy | one part per table and Alarm invocation (`todofy/worker/todofy/runtime/backup.py`) | `1 + P_todofy` | at most 11 while every one of the 10 tables fits one invocation |
| Home | one part per table and step of 4 MiB of rows (`dashboard/worker/src/backup.ts`) | `1 + P_home` | at most 9 while each of the 8 tables fits one step |
| Personal MCP | one part per table, and one for the KV keys, per step of 4 MiB of rows | `1 + P_mcp` | at most 12 while each of the 10 tables and the KV keys fit one step |
| Links | parts per table and step (`links/worker/src/backup*.ts`) | `1 + P_links` | at most 4 while each of the 3 tables fits one step |
| Mailsort | parts per table and step (`mailsort/worker/src/backup.ts`) | `1 + P_mailsort` | at most 19 while each of the 18 tables fits one step |
| Watch | parts per table and step, and each evidence object copied once under `evidence/` (`watch/worker/src/backup.ts`) | `1 + P_watch + E_watch_new` | at most 15 for the 14 tables it holds, plus the day's new evidence objects |
| Mail Hero | a snapshot: five control files, the database pages, and one file per object of its mail store (`mail-hero/cloudflare/src/native/native-backup-*.ts`) | `5 + P_mh_db + N_mh_objects` | grows with the store: raw originals, parsed bodies, attachments and frozen payloads |

Storage keeps its own backup in R2 only (a copy of it into itself would not survive the loss it guards against), and
Model Router's request log is B tier, so neither is copied. Quant and Newsletter are not Workers and do not reach
`BackupObjects`.

## The daily estimate

A whole copy of every small app's newest backup, one step per `K` objects:

```text
D_small = Σ over Tasks, Todofy, Home, Personal MCP, Links, Watch, Mailsort of (1 + P_app) × (1 + 1 / K)
```

While the tables fit one step each, the floors above sum to 94 objects a day (24 + 11 + 9 + 12 + 4 + 19 + 15), plus
Watch's new evidence objects; with `K` = 10 that is about 103 Durable Objects requests a day, about 0.3% of the
1,000,000 / 30 ≈ 33,333 a day a 30-day billing period allows. A bigger table adds one part per further step, so the
small apps stay in the hundreds a day unless a table grows by orders of magnitude. Watch's evidence, like Mail Hero's
mail store below, is copied once per object, so it costs the day's new objects, not all of them.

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
