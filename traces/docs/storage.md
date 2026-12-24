# Storage, archive and backup

One SQLite-backed Durable Object, `TracesState` (`traces-v1`), and one private bucket, `traces-backups`.

## What is kept

| Table | Holds | In a backup |
| --- | --- | --- |
| `chunks` | The spans of one trace from one export, as one JSON text | no: in the archive |
| `joins` | The IDs that join traces: the steps' own and linked traces | no: made from the spans |
| `requests` | A row for each run a service started and each named step, for the lists | no: made from the spans |
| `live` | The days that have rows here now | no |
| `days` | Which days are archived, and how many spans each has | yes |
| `totals` | An archived day's requests by service, name, hour and duration band: how many, how many failed, the longest | yes |
| `archive` | The archive's files: key, rows, bytes, SHA-256 | yes |

A span keeps its trace, its ID and its parent's, the service and entrypoint, its name, start and duration, whether it
failed, the HTTP status, the provider an outgoing call went to, the step's name and the opaque IDs it was given. A
repeated delivery has the same export ID and changes nothing. A row belongs to the UTC day its export arrived on, so a
step that ran over midnight stands under the day it ended. A list and a piece of work asked for by its start therefore
look at the following day too, which covers a step of up to a day.

A service sends its spans every few seconds, so a step of several minutes comes in many exports, itself last. How many
of its calls failed is counted over all of them (`saveRequests` in `worker/src/store.ts`).

## The archive

Ten minutes after midnight UTC the object's Alarm writes the day that ended to `evidence/days/<day>/<part>.ndjson.gz`, a
chunk a line and about 8 MiB of JSON a part, and the parts into `archive`.

- The last 14 days stay in the object and answer at once.
- An older day comes back from the archive when somebody lists its requests, which takes a few seconds, and stays for a
  day. How many it had is read from `totals`, so counting a year needs no file.
- After 365 days the index forgets a day. Its files go after 410, when no backup names them any more.
- A step that fails is tried again after a minute, then up to an hour. No day leaves the object before it is archived.
  `archive_late` warns when one has waited two days.

## Backup, second copy, drill

The service declares the daily backup plugin alongside the second copy. The shared fault tests close a synthetic
day first, so the index has a real part to protect before testing failed writes and lost copy receipts.

All three are the apps' shared code ([backup-kit](../../packages/backup-kit/README.md),
[backup-copy](../../packages/backup-copy/README.md)), set up in `worker/src/backup.ts`.

- **Daily** at 01:17 UTC (the `traces-backup` job in `app.toml`, [docs/jobs.md](../../docs/jobs.md)), format `traces-backup-v1`: the three index tables and, in the manifest's `evidence`, every day
  file they name with its size and SHA-256. The day files are not copied again. The newest 30 complete backups stay
  ([retention contract](../../contracts/backup-retention-v1/README.md)).
- **Second copy** in the Dropbox namespace `traces-copies`, through Storage: the backup and each day file once. Storage
  keeps the newest seven backups, the newest one a drill proved, and every file they name
  ([second copies](../../docs/backup-second-copies.md)).
- **Drill**: Storage restores the newest copy every month into a scratch database, checks every part and row count, and
  reads the day files it names again ([restore drills](../../storage/docs/restore-drill.md)).

## Restore

The object restores itself. When its index is empty and the bucket has a backup, it loads the newest one, then brings
the last 14 days back from their files. When the bucket is empty too, as on a new account, it first gets the newest copy
back from Dropbox. Meanwhile the status is `maintenance_mode`; new exports are still taken, because they belong to the
current day, which no backup holds. What cannot come back is the current day up to the loss.

The first archived day would make the index a new one, and the old archive would not come back. So no day is archived for
up to a week while Storage says that it has no Dropbox yet. If a day was archived first after all, the status says
`maintenance_mode` with `store_not_empty`
([backup-kit](../../packages/backup-kit/README.md#a-store-that-restores-itself-storehost)): the app has no owner page, so
the old index then stays in the bucket's backup.

## Size and cost

Measured on the mail chain: about 275 bytes of JSON a span and about 30 bytes in the archive. At 75,000 to 150,000 spans
a day that is 0.3 to 0.6 GB for the 14 days and 1 to 2 GB a year of archive, which with the writes comes to a few US
cents a month within the account's plan. An export is one request and one Durable Object call, however many spans it
holds.
