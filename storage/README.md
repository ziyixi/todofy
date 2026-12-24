# Storage

Storage gives applications a namespace-scoped HTTP interface to a separate Dropbox App-folder connection.
The owner console connects Dropbox and creates independently revocable read-only, read/write or append keys.
Each key selects a fixed namespace on the server. File data lives in Dropbox; the native SQLite Durable Object
holds the connection state, key hashes, a cursor-signing key, the last provider error reason, request counters, the
cached Dropbox space, the newest object scan, the [quota](#quota) with each namespace's tier and bytes, and the
operation runs of its [Ops entrypoint](#ops). Storage uses no D1 and no cron trigger; counters are written periodically
from memory (below). Its one R2 bucket holds its own daily [backup](docs/backup.md) and the second copies of the
VPS's and the KV store's backups ([VPS backup](docs/vps-backup.md#the-second-copy)). Its one alarm runs every job of
`worker/src/schedule.ts`, one per invocation: that backup, those copies, a restore, the object scan, the
[restore drills](docs/restore-drill.md), and the plans and steps of a manifest cleanup. Apps in the same account can
also write a second copy of their backups through the [`BackupObjects`](#backupobjects) entrypoint.

Storage keeps a [second copy of its own state](docs/backup.md#automatic-recovery-from-the-second-copy)
in a separate namespace in the same Dropbox app folder. A new, empty account waits for the owner to connect
Dropbox, then reads its copy before accepting writes. The copy preserves accounting, quota and trash records.
Issue fresh application keys after recovery. The existing owner restore from a private R2 backup keeps its
original behavior.

The separate Dropbox app uses `files.metadata.read`, `files.content.read` and `files.content.write` with offline PKCE,
and `account_info.read` only to show the account's space ([below](#dropbox-space)). The callback is
`/api/dropbox/callback`. It always sends the browser back to the console: with no connection made, to
`/?dropbox=<denied|expired|failed>#space`, where the page says which it was. The address never carries anything Dropbox
answered. Existing Recall connections, files and archive contracts are independent. Disconnecting
revokes this connection and retains files. There is no delete-object endpoint: objects leave only through the
[manifest cleanup](#manifest-cleanup). If Dropbox already revoked the
authorization, disconnecting removes the local connection, and connecting replaces it.

## HTTP protocol

Machine requests use `Authorization: Bearer <application key>`. Owner cookies and Access assertions do not replace
that key. Authentication precedes reading JSON or binary bodies. The ordinary Worker refuses a malformed key, and a
well-formed key that is not one in force, with 401 before any Durable Object request (`worker/src/machine-gate.ts`):
it compares the key's SHA-256 with the three derived keys' below, hashed in the Worker, and with the digests of the
unrevoked keys, which each isolate reads from the object at most once a minute, and again at most once per 10 seconds
for a key it does not know (a key created since). The object still checks every key it receives. Only the exact
paths below are routes; a path under one is 404 for a key in force. The three machine paths are:

| Method and path                        | Request                                             | Response                                        |
| -------------------------------------- | --------------------------------------------------- | ----------------------------------------------- |
| `POST /api/storage/v1/stat`            | JSON `{key}`                                        | `{key,revision,size_bytes,content_hash}`        |
| `POST /api/storage/v1/list`            | JSON `{prefix,cursor,page_size}`                    | `{objects,next_cursor}`                         |
| `GET /api/storage/v1/content?key=...`  | Optional Range and If-Match                         | Binary content, ETag and X-Storage-Content-Hash |
| `HEAD /api/storage/v1/content?key=...` | Same read conditions                                | Metadata headers without content                |
| `PUT /api/storage/v1/content?key=...`  | Binary body and a write precondition                | The complete object metadata                    |
| `POST /api/storage/v1/content`         | Binary concatenation and `X-Storage-Batch` manifest | Complete object metadata in manifest order      |

Application keys come from the owner console, except three that the deployment derives, each of which may only create
objects in batches, stat, list and read them in its own namespace: the [VPS backup](docs/vps-backup.md) job's key
(`vps-copies`), the [KV store](../kv-store/README.md) backup's key (`kv-copies`), and the
[code backup](docs/code-backup.md) workflow's key (`code-copies`).

### Keys and write access

A key is read-only, read/write or append (`worker/src/access.ts`). A read-only key's write is 403 `READ_ONLY`. A
read/write key creates and replaces revision-matched. An append key reads and creates (`If-None-Match: *` and
batches), and replaces revision-matched only a key that matches one of the up to eight `update_keys` patterns the owner
gave when creating it (each `*` stands for any run of characters, `/` included), such as a newest-backup pointer; any
other `If-Match` write is 403 `WRITE_MODE_NOT_ALLOWED` before the body is read. Use an append key for an application
whose data objects never change once written. A key's access and patterns are fixed: to change them, create a new key
and revoke the old one. The three derived keys (VPS backup, KV backup, and code backup) are append keys without
patterns, so none can overwrite or delete objects.

Control JSON uses the repository wire profile in `storage.objects.v1`; failures use `google.rpc.Status`.
Keys are relative, at most 1,024 ASCII characters. Segments cannot be empty, `.` or `..`; absolute paths,
backslashes, URI escapes and Dropbox `id:`, `ns:` and `rev:` selectors are rejected. Dropbox retains its
case-insensitive path behavior. A listing may return an empty page with a continuation; keep reading until
`next_cursor` is empty. Continuations are authenticated and bound to the namespace and prefix.

`page_size` defaults to 100 and is capped at 100. Each response is one Dropbox page with at most the requested
number of objects. The first request asks Dropbox for that limit; continuations return Dropbox's next page, which
keeps the first request's limit, so keep `page_size` the same throughout one listing. Dropbox's limit is approximate;
a page with more matching objects than `page_size` fails with 503 `PROVIDER_RESPONSE_INVALID` instead of being
truncated, and repeating the same request fails again. A continuation carries the signed Dropbox cursor and expires
after 24 hours; an expired one, or one whose cursor Dropbox reset, returns `CURSOR_INVALID`: list again from the first
page.
Provider JSON remains bounded at 512 KiB. [Dropbox documents the approximate limit and continuation rules](https://github.com/dropbox/dropbox-api-spec/blob/main/files.stone#L1687-L1771).

Each object is at most 32 MiB. Uploads require Content-Length and enforce the actual stream length. Once every
namespace's bytes together reach the [quota](#quota), a write into a tier-B namespace returns 507 `QUOTA_EXCEEDED`
before it reads the body; like `INSUFFICIENT_SPACE`, no retry succeeds until the owner raises the quota or the bytes go
down, and tier-A namespaces keep writing.
`If-None-Match: *` creates an absent object. `If-Match: "revision"` replaces that exact revision; the unquoted
original revision is also accepted. A replacement first reads the current revision's metadata, so its namespace's
bytes grow by the difference; another current revision, an absent object or a folder there is 409 `REVISION_CONFLICT`
without an upload, the answer Dropbox's revision-matched upload would give. Blind writes, weak validators, lists and wildcard If-Match are refused.
The provider uses `strict_conflict: true` and `autorename: false`. Conflicts return 409 `ABORTED`.
Explicit provider rate limits and recognized namespace write contention return 429 `UNAVAILABLE` with Retry-After;
an absent delay becomes one second. The gateway does not repeat uploads. The caller can bound retries of those
explicit rejections while preserving its body and condition. See [Dropbox's rate and namespace-lock semantics](https://docs.dropboxapi.com/dropbox-api/docs/performance).
A lost successful upload response can be resolved by statting and verifying the intended size and hash.
A full Dropbox (`insufficient_space`) returns 507 `INSUFFICIENT_SPACE` without Retry-After, also for a batch after
finish: no retry can succeed until the owner frees space, so a caller should wait rather than retry or recover.

`POST content` accepts only create-only objects in the caller's namespace. It has no query parameters and
requires `Content-Type: application/octet-stream`, exact `Content-Length`, and an ASCII `X-Storage-Batch` header
of at most 8,192 bytes. That header contains the `BatchCreateManifest` wire JSON: `objects` lists each relative
`key`, positive `size_bytes` and Dropbox `content_hash`; the top-level `content_hash` covers the concatenated body
across object boundaries. There are 1 to 32 objects, at most 32 MiB each and at most 32 MiB in total. Duplicate keys,
including case variants, are refused. Zero-byte objects continue using the existing conditional PUT route.

The existing Durable Object streams the body through Dropbox's native `start_batch`, `append_batch` and synchronous
`finish_batch_v2`. The ordinary Worker only forwards the request. While streaming, the object hashes each item and
refuses one whose bytes differ from its manifest hash with 400 `UPLOAD_HASH_MISMATCH` before finish, so wrong bytes
never commit under a create-only key. Every commit uses `add`, `autorename: false` and `strict_conflict: true`.
An existing object is reused only after stat confirms its key, length and hash; different bytes return 409
`REVISION_CONFLICT`. With 32 items, even a batch of existing objects makes at most 36 provider requests. A complete
response contains every metadata record in order.
A failure before finish commits nothing. A definite refusal keeps its own answer: an explicit rate limit returns 429
with Retry-After, and an invalid connection or a wrong manifest hash returns 400. Another provider or transport
failure returns 503 `BATCH_NOT_COMMITTED`; the caller may send the same batch again a bounded number of times.
Once finish may have begun, partial, invalid or unknown provider results return 503 `BATCH_INCOMPLETE`, including a
rate limit. Such errors can leave new immutable objects and must not advance a caller's checkpoint. Storage never
replays uploads.
The mutable control head continues using the original revision-matched PUT; no object format or permission changes.

GET and HEAD also accept If-Match and reject a different revision before returning content. Valid ranges retain
the provider's 206, Content-Range and 416 semantics. An upstream 200 remains 200.
ETag carries the quoted Dropbox revision. Content hashes follow Dropbox's 4 MiB block-hash algorithm;
they are not plain SHA256. An optional `X-Storage-Content-Hash` upload header asks Dropbox to verify that hash.

### Time limits

Dropbox has 30 seconds for every answer, the whole of it: one that begins and then drips or breaks off ends in a
retryable 503 like an outage, the token that every call waits for included. The bytes of a file Storage reads for itself
(copies, drills, manifests) or hands an app over `BackupObjects` have 30 seconds and 10 more for each megabyte. A GET's
bytes go straight to the client, which keeps its own limit.

The VPS and KV second copies give each R2 call two minutes, including the time to stream a part from Dropbox.
On timeout the alarm stops waiting for the pipe and retries from the same part. Confirmed parts stay complete.

### Write queue

Dropbox locks the whole App folder for every commit and refuses commits made at the same time, so writes from
different apps can refuse each other. Every write waits in one line (`worker/src/write-queue.ts`), where one commit
runs at a time, in the order they came: `BackupObjects` creates, the three derived keys' batches, and Storage's own
cleanup moves, deletes and plans. Only the commit waits (`finish_batch_v2`, a move, a delete); reads and upload sessions
take no lock and do not. A single file's bytes go to Dropbox in a session of its own first, as a batch's do.

Files that wait at the same time become one commit of up to 100, so a copy of thousands of small files waits for few
commits instead of one a file. Each file keeps its own answer; a commit that Dropbox refuses as a whole refuses every
file in it with the same retryable answer.

When Dropbox answers 429, that write gets the answer and the whole line waits its Retry-After, at most five minutes. A
write that cannot start within 45 seconds is refused with the same retryable 429 (`UNAVAILABLE` to `BackupObjects`)
before Dropbox sees its commit, so nothing of it is stored and the caller sends it again as after any rate limit. The
line is in memory only: a release or an eviction ends the requests that wait in it, like any request in progress.

An application key's writes do not wait: each goes to Dropbox at once, with the requests and answers it had before the
queue, also while the line waits. A rate limit one of them meets makes the line wait. The log events
`storage_writes_paused` and `storage_write_refused` carry seconds and the number of waiting commits only.

Owner HTTP is `storage.ui.v1` under `/api/v1/`, behind edge-auth. Mutations require the exact Origin,
`X-CSRF-Token: 1` and JSON. Newly created application keys are returned once; listings and replays return metadata, so
after a lost answer the console offers to revoke that key and make another. When the key arrives, only 完成 closes
the window. A press outside it, Escape or going back in the console leaves the key visible.
Settings include the Storage reason and time of the newest error Dropbox answered, never provider content.
Absent objects and create conflicts are ordinary answers and are not recorded. A new or removed connection clears it.
Settings also carry the connection time, the last success and the last successful write; an error newer than the
last success is still occurring, an older one has recovered. A full Dropbox still answers reads, so
`INSUFFICIENT_SPACE` has recovered only once a write succeeds after it. A new reason is written at once; a repeat of
the same reason within a minute is written with the counters, so its time stays newer than the successes between.

Programs reach the same API through the entrypoint `StorageApi`, a same-account binding of the
[program entry](../api/README.md#call-an-app): every read, the object scan and the quota. Creating and revoking keys,
the Dropbox connection and a namespace's settings stay with the page.

## Owner console and counters

The console (`web/`, plain DOM on the shared charts, kit and shell packages, served as static assets behind the owner's
login) is drawn from one `GetOverview` call. It opens from the device with the overview it showed last while that call
runs ([offline shell](../packages/offline-shell/README.md)) and never polls; 刷新 reads it again, and so does coming
back to a page that is older than five minutes. Its three pages are part of the 个人控制台 suite's 存储 tab, whose
fourth, 备份, is Home's:

| Page | What it shows                                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 概览 | The facts, how each step stands (writes, second copies, scan, trash, restore drills), where the space goes, a cell for each copy and day, what was written each day, and how long the space lasts at the speed of the kept days |
| 密钥 | Which key is used most, and every key by application; 新建密钥                                                                                                                                                                  |
| 活动 | The requests of 14 days, the newest failures and today's operations                                                                                                                                                             |

Everything opens one window over its page, its chart first, and a click inside changes that window. The part of the
address after `#` says what it shows (`#app/<namespace>`, `#copy/<namespace>/<day>`, `#step/drills`, `#space`), so a
link opens it. An application's window is the only one that reads more: `ListNamespaceDays`, its last 90 days. It also
holds the application's two settings, what happens at a full quota and whether its old files may be cleaned; the quota
and the Dropbox connection are in 额度和连接. Days are UTC days, and the notes say when one turns on the browser's
clock; event times use the browser's time zone. Revoking a key and disconnecting Dropbox each ask first. A namespace is
called by its application's name; a private application's comes from Home with the page (`withShellApps`), never from
this repository.

### Daily history

`write_days` keeps, for each UTC day and namespace, the objects and bytes written, the writes that did not go through
and the time of the newest one (`worker/src/write-days.ts`), whichever way they came: an application key, a derived
backup key or [`BackupObjects`](#backupobjects). Each successful write request adds to its day's row, one row written;
a repeated batch that created nothing is no write, and neither is a cleanup manifest Storage writes itself. Days before
the counting began hold what the keys' own daily counts and the backup folders a
[retention plan](#rolling-retention) lists still show; `first_counted_day` says from which day the record is whole, and
the console draws the days before it apart. A day nothing is known of is absent, never zero. Together with the opening
totals (`namespace_days`) and the restore drills' results they are the overview's `days` (28 of them) and `copies`.
Both tables keep 365 days.

The Durable Object counts each application request that presents a known key, by UTC day (when the quota resets), key,
operation (`stat`, `list`, `get`, `head`, `put`, `batch_create`) and outcome:

| Outcome                 | Meaning                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `ok`                    | Answered successfully                                                                      |
| `not_found`, `conflict` | Ordinary answers: an absent object, or a revision or create precondition that did not hold |
| `rate_limited`          | 429 with Retry-After; also listed in recent failures                                       |
| `failed`                | Anything else, a malformed request body as `BAD_REQUEST`; also listed in recent failures   |

Each count also sums the objects written (one per PUT, every object of a batch) and their bytes, download bytes by
Content-Length, and the largest batch. Recent failures keep the newest 50, at most one a minute per key, operation and
reason; rate limits take at most one a minute per key, not one per operation, so a run of 429s pushes rarer failures
out more slowly. Each has the reason code, HTTP status and Retry-After the caller received, never provider content;
absent objects and conflicts are never listed. Malformed keys refused at the edge, unknown or revoked keys, unknown
paths or methods, the console and `/health` are not counted; Home shows the account-wide totals.

Counts accumulate in memory and are written in one transaction about 30 seconds after the first request that changed
them, and before every overview: one row per changed day, key, operation and outcome rather than one per request, at
most 2,880 writes a day. The pending timer keeps the object in memory until the write, so a burst can add up to about
20 seconds of Durable Object duration; an alarm would wake a hibernated instance without the counts and cost a request.
A deploy or eviction loses at most those 30 seconds. Daily counts are kept 90 days. The first such write of a UTC day
also keeps every namespace's byte total as that day's opening one (`namespace_days`, 365 days). Each key's last use and the
connection's last success and last successful write are written with the counts; a success counted before a reconnect
is not carried over to the new connection. `GetOverview` answers the settings, keys, 14 days of counts, recent
failures, the Dropbox space, the newest object scan and the daily history in one call. The three derived keys have no
row in `clients`: the counts name them `clients/vps-backup`, `clients/kv-backup` and `clients/code-backup`
(`worker/src/fixed-clients.ts`).

## Dropbox space

The space comes from `users/get_space_usage`, read when the overview is read, at most once in ten minutes; the answer is
cached in the Durable Object and a failed read keeps showing the earlier one with its time. After a failed read the
next waits a minute, so a Dropbox outage does not hold every overview for the read's five-second timeout, which
covers the answer's body as well as its headers. Dropbox reports only the whole account (a team account's team space),
never the App folder. From 90% the console's first step warns, since a full Dropbox refuses writes with 507.

A connection authorized without `account_info.read` gets 401 `missing_scope`. 额度和连接 then says the connection must
be authorized again to show space; this is not a provider error and files keep working. [Dropbox enables
`account_info.read` on every user-linked app](https://dropbox.tech/developers/customizing-scopes-in-oauth-flow) (this
app's Permissions in the Dropbox App Console show it), but a connection authorized without asking for it does not
have it. To show the space, disconnect and connect again in the console while applications are idle: their requests
fail in between. Keys and files are unchanged.

## Object scan

Dropbox has no folder size, so the object scan (重新核对, `StartObjectScan`, starts one at once) is a read-only, recursive
listing of `/namespaces` in the Durable Object's alarm. Each run lists at most 40 pages of about 1,000 entries, or one
minute, and sets the next run a second later: with a token refresh, at most 41 provider requests a run.
Start it while applications are idle: it lists through the same Dropbox app they use and runs in the same Durable
Object. A page is about 450 KiB of JSON, read in full within 30 seconds and up to 4 MiB because Dropbox's limit is
approximate; a 40-page run measured about 50 ms of CPU locally, far inside a Durable Object invocation's 30 seconds.
Each page's totals are written with its continuation, so an interrupted run repeats at most one page. A rate limit, an
outage or a page that breaks off, stalls or cannot be read waits for its Retry-After, up to five minutes, or 30
seconds, at most three times in a row; any other refusal ends the scan with its reason, and a continuation Dropbox
reset ends it with `CURSOR_INVALID`. Listing refusals are not recorded as provider errors. A scan stops after 1,000
pages, about a million objects. Nothing is written, moved or deleted. A successful scan sets the namespace totals of
the quota. While Dropbox is connected the scan repeats by itself six days after the totals were last set, an hour
after a new connection when none ever did, and 12 hours after one that failed, so `scan_stale` means that the repeated
scans failed. The owner, or Home through the Ops operation `scan_sizes` at most once a UTC day, can start one sooner.

The overview carries the newest scan. Per namespace it counts the objects, their bytes and those whose current
revision Dropbox wrote in the seven days before the scan started (`server_modified`), with the eight largest top-level
folders, which show where the bytes are and where they grew. Totals keep the first 64 namespaces and 32 folders of
each a scan meets; any others count only in the totals above them. Starting while a scan runs answers that scan, and a
running scan that has not moved for ten minutes can be started again. Totals of a running or failed scan are partial.
A new or removed connection forgets the scan, and a running one stops, since its totals describe that connection's App
folder. The console does not poll; 看进度 in the scan's window reads it again.

## Quota

Storage counts every namespace's bytes and holds their sum to a quota: 500 GB (500 * 10^9 bytes) unless the owner
lowers it in the console, never more without a code change. Each successful write adds its bytes to its namespace: a
create its size, a replacement the difference to the revision it replaced, a batch the objects it created (not those it
reused); a manifest cleanup's purge takes its entries' bytes out. A successful object scan sets every total again from
what Dropbox lists, plus what was written while it ran, so a total is off by at most the writes the scan also listed
(high for a create or a replacement that grew, low for one that shrank); a namespace the scan did not list keeps only
those writes, unless the scan met 64 namespaces, as many as it keeps. A cleanup's moves and purges wait while a scan
runs, so they never race its listing. Each namespace has a tier the owner sets in the console:
A for data nothing can produce again, B for the rest (the default; a [BackupObjects](#backupobjects) namespace starts
at A). At 80% of the quota the Ops status warns; at 100%
every write into a tier-B namespace is refused with 507 `QUOTA_EXCEEDED`, which is not Dropbox's own
`INSUFFICIENT_SPACE`, while tier-A namespaces keep writing.

Recall's Dropbox archive is a separate connection Storage never sees or touches, so it is not in these totals: Home
adds Recall's reported bytes beside Storage's, and the owner sets the quota leaving room for it. The totals live in
StorageState (`namespaces`), are part of its backup and survive a reconnect; the next scan corrects them.

## Ops

The named entrypoint `Ops` (`worker/src/ops.ts`) answers [ops-v1](../contracts/ops-v1/README.md) `status()` and, with
capability `op_catalog`, ops.catalog.v1 runs, for a same-account service binding only (Home's `STORAGE`). Storage has
no deferrable background work, so `setGuard` is refused. The status reads only StorageState's own SQLite and KV, never
Dropbox, and carries the daily backup's job record ([jobs](../docs/jobs.md)):

| Signal                                                       | Severity          | When                                                                                                                                   |
| ------------------------------------------------------------ | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `maintenance_mode`                                           | critical          | A restore is unfinished: every request is refused                                                                                      |
| `backup_stale`, `backup_failed`                              | critical, warning | No complete backup for 3 days; the last backup job failed                                                                              |
| `second_copy_failed`, `second_copy_stale`, `second_copy_missing` | warning | The copy job failed, the copy is late or a checked object is missing |
| `provider_not_connected`                                     | warning           | Dropbox is not connected                                                                                                               |
| `provider_connection_invalid`, `provider_insufficient_space` | critical          | The newest provider error, while it still occurs                                                                                       |
| `provider_error`, `provider_unavailable`                     | warning, info     | Another provider error, or a rate limit or outage, while it still occurs                                                               |
| `quota_warning`, `quota_exceeded`                            | warning, critical | The namespaces' bytes reached 80%, or all, of the quota                                                                                |
| `scan_stale`                                                 | warning           | Connected, and no object scan set the totals for a week (or ever)                                                                      |
| `restore_drill_failed`                                       | warning           | An app's newest [restore drill](docs/restore-drill.md) found its backup wrong (metrics `apps`, `app_<app>`, `reason_<reason>`)         |
| `restore_drill_stale`                                        | warning           | An app without a passed restore drill for 35 days, or a new one without a first backup 3 days after its first drill (the same metrics) |
| `vps_backup_stale`                                           | warning           | With the [VPS backup](docs/vps-backup.md) key, no backup committed for 36 hours (metric `has_backup`)                                  |
| `vps_copy_stale`                                             | warning           | A newer VPS backup waited 3 days for its [second copy](docs/vps-backup.md#the-second-copy) in the bucket (metric `has_copy`)           |
| `kv_backup_stale`                                            | warning           | With the KV backup key, no `kv-backup-v1` manifest committed for 36 hours (metric `has_backup`)                                        |
| `kv_copy_stale`                                              | warning           | A newer KV backup waited 3 days for its deduplicated R2 second copy in the bucket (metric `has_copy`)                                  |
| `code_backup_stale`                                          | warning           | With the [code backup](docs/code-backup.md) key, no run committed for 36 hours (metric `has_backup`)                                   |
| `code_drill_stale`                                           | warning           | With that key, no run's restore drill passed for 8 days (metric `has_drill`)                                                           |
| `copy_retention_failed`                                      | warning           | A second copy's [rolling retention](#rolling-retention) plan failed 3 times in a row (hourly retries; metric `namespaces`)             |
| `machine_auth_refused`                                       | warning           | At least 100 well-formed application keys that are not in force were refused in a UTC day, today or yesterday (metric `refused`)       |

A provider error still occurs while it is newer than the last success, for a full Dropbox the last successful write.
Counters: `total_bytes`, `tier_a_bytes`, `tier_b_bytes`, `namespace_count`, `quota_limit_bytes`,
`backup_age_seconds`, `second_copy_at_ms` after a copy completes and `machine_refused_today` (refused keys this UTC day, counted by the Worker's isolates and the
object; a lower bound); with restore drills on, `drill_<app>_age_hours`
(hours since that app's last passed drill); with the VPS backup key, `vps_backup_age_hours`,
and with the bucket too, `vps_copy_age_hours`; with the KV backup key, `kv_backup_age_hours` and `kv_copy_age_hours`;
with the code backup key, `code_backup_age_hours` and `code_drill_age_hours`; while Storage plans rolling retention,
`copy_retention_retired` (the copies the newest plans retired). `restore_trash` is described with the manifest cleanup
below.

The operation `scan_sizes` (no target, no until) starts the object scan, or joins a running one, at most once a UTC day;
it is refused with `not_configured` while Dropbox is disconnected. Its run reads `running` until the scan ends, then
`succeeded` with the scan's objects, bytes, pages and namespaces, or `failed` with the scan's reason in lower case
(`run_lost` when a reconnect or a newer scan replaced it). Runs are idempotent per run_id for 30 days, refusals for a
day. While a restore is unfinished, `runOp` and `getOpRun` reject with `unavailable` and leave the run ledger as the
restore fills it.

## Manifest cleanup

Storage deletes nothing by age and offers no delete route or method. The only way objects leave is a deletion
manifest in their namespace (`worker/src/cleanup.ts`), and only in a namespace under
[rolling retention](#rolling-retention) or one the owner switched cleanup on for in the console
([an app's own backups](#an-apps-own-backups)), by rule and with no approval per run (owner 2026-12-14): Storage
writes it from the copy's own layout, or the owning app publishes it where only the app's own mark from its pointers
can tell what is unreachable. No operation starts a cleanup, so no one approves one, on Home or elsewhere. The manifest is
`.storage-cleanup/<manifest id>.json` in the namespace:

| Field         | Value                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `format`      | `storage-cleanup-v1`                                                                                         |
| `manifest_id` | `[a-z0-9][a-z0-9-]{7,63}`, the id in the object's key                                                        |
| `namespace`   | the namespace it lies in                                                                                     |
| `created_at`  | RFC 3339 UTC                                                                                                 |
| `roots`       | 1 to 8 considered roots, `{namespace, key, revision}`: the pointers (in any namespace) the mark started from |
| `entries`     | 1 to 1,000 objects to remove, `{key, revision, size_bytes, content_hash}`, at most 100 GB together           |

Nothing else is accepted, and no entry may lie under `.storage-cleanup/` or `.storage-trash/`, repeat another
(case-insensitively) or be one of the roots. The manifest file is at most 256 KiB.

A plan starts its batch and switches the namespace's cleanup on; a manifest run before is refused
(`MANIFEST_REUSED`), as is a second batch while one runs (`BUSY`). Storage's Alarm then runs one bounded step a second,
none while an object scan runs:

1. It reads the manifest and checks every rule above (`manifest_not_found`, `manifest_invalid`,
   `manifest_too_large`, `entry_is_root`; for an app's own plan also `entry_outside_copy`).
2. It checks that every root still has its stated revision (`root_changed`) and every entry its stated revision, size
   and hash (`entry_changed`). A failure here ends the run with nothing moved.
3. It moves the entries into `.storage-trash/<manifest id>/<key>` in the same namespace, with Dropbox moves that never
   autorename or overwrite, checking the roots again at every step and each moved object's size and hash against its
   entry (a move cannot require a revision). If a root or an entry changed meanwhile, it moves the entries back, one
   whose move answer was lost too, and fails the run with that code; an entry a lost move answer left in the trash
   while its key was written again stays there, held.
4. The batch stays in the trash for 14 days, its bytes still in the namespace's quota total. In 回收站, 移回 on a
   trashed or held batch opens a [confirmation on Home](../dashboard/docs/design.md#19-homes-pages). Only the owner
   there, with a passkey proof for that batch, can queue `restore_trash` (T2, target `<namespace>:<manifest id>`).
   Storage refuses any other caller with `owner_home_only`. Refresh 回收站 to see the result. An entry whose key is
   taken again stays in the trash, held, and is never deleted. The restore switches the namespace's cleanup off.
   No plan starts and no other batch is purged until the owner switches it on in 回收站 or the application's window
   (BackupObjects `retire` answers `CLEANUP_PAUSED` while paused).
5. After the grace period, while the namespace's cleanup is still switched on, each trashed entry is deleted at exactly
   its trashed revision, and its bytes leave the namespace's total. Switching cleanup off in the console pauses the
   purge: the batch waits in the trash (its line says so, and the step names no day for it), and the purge goes on once
   the next plan switches it on (after a restore, once the owner does).

Every batch, entry and outcome is recorded in StorageState (`cleanup_batches`, `cleanup_entries`) and shown in the
回收站 step and the application's window: running until the batch is in the trash, then trashed (entries, bytes) or
failed with its reason. The console is told of every batch that runs, waits in the trash, holds files there or rests its
namespace, and of the newest 32 finished ones: a namespace can start a batch a day, and each waits 14 days. Every path
stays under `/namespaces/<namespace>/`: Recall's archive and anything outside Storage's App folder are never touched.

### Rolling retention

Old backups leave a namespace that the deployment variable `BACKUP_ROLLING_RETENTION` lists by rule, with no approval
per run (owner 2026-12-14): every second copy in `BACKUP_OBJECT_CALLERS` but the private one, `storage-copies`, `kv-copies`,
`vps-copies` and `code-copies`. Starting a batch switches that namespace's cleanup on, so the variable is the switch; every later step,
the `proven_root_missing` guard for drilled copies, the trash, the grace period and `restore_trash` are the same
([rolling retention](../docs/backup-second-copies.md#rolling-retention)).

- **Storage's own plan** (`worker/src/copy-retention.ts`), for every such copy in the shared
  `backups/<job start>/` layout (each app's copy and `vps-copies`): the Alarm's `retention` job plans one namespace at a
  time, once a day and at once after a drill proves another backup. It lists `backups/` (and `evidence/`) and keeps the
  newest 7 complete backups and the newest one a [restore drill](docs/restore-drill.md) proved. Only folders strictly
  older than that proven backup leave, complete or not, and only once they are 2 days old (by their folder name); a
  manifest leaves before its parts. The `evidence/` files that many backups share (Watch's page copies, Books' PDFs,
  Piano's scores, the trace store's days) leave only when no staying manifest names them and they are 2 days old.
  Without a proven backup, or while it is gone from the copy, nothing leaves. Storage writes the plan as
  `.storage-cleanup/rolling-<time>.json` (the proven backup's manifest is a root) and starts its batch; a plan cut at
  the manifest's bounds goes on an hour later. When the namespace came to rest or another batch started while the plan
  was being written, nothing starts, and the plan is made again an hour later or once the owner switches cleanup on.
  BackupObjects `retire` is refused there (`RETENTION_NOT_ALLOWED`).
  Dropbox keeps the folders whose files moved, and a listing counts them, so each plan also deletes up to 20 backup
  folders that its listing showed without any file and that it might retire.
- **Storage's plan of the code backup** (`worker/src/code-retention.ts`), on the same job and schedule: the same keep,
  and never a file or a shared asset that a staying run's manifest names ([code backup](docs/code-backup.md#retention)).
- **The owning app's plan** handles shared objects. Mail Hero keeps the newest seven snapshots, the cutoff day
  and the last drill-proven snapshot. It calls BackupObjects `retire` with its manifest ID. The fixed
  `kv-copies` backup client commits `.storage-cleanup/<manifest id>.json` after its base backup while holding its local
  sync lock (receiving any drill-proven backup key via `x-storage-proven-backup` on `list` and rooting it).

The private copy is not listed: the private application's drills restore from Storage's copy too, but its primary
store keeps every backup anyway, so pruning only the copy would save nothing and nothing leaves it. An app's own
namespace keeps everything it writes unless the owner switches cleanup on for it.

### An app's own backups

An app that writes its backups into its own namespace, beside data that has to stay, retires the old ones itself. Its
read-and-write key creates `.storage-cleanup/<manifest id>.json` with an ordinary create-only `PUT`, and Storage starts
that batch when the owner switched the namespace's cleanup on in the console (off by default, and never switched on by
Storage). A plan created while the switch is off, while another batch runs or in a namespace under rolling retention
is one more object and starts nothing; the app plans again later under a new id.

Its first root is the copy's pointer: an object of the same namespace under `backups/`, `copies/` or `local-backups/`,
the top folders kept for an app's own backups. Every entry must lie in the folder that pointer lies in
(`entry_outside_copy` otherwise, with nothing moved): originals and records elsewhere in the namespace are out of a
plan's reach whatever the app writes in it, so an app keeps nothing but backups under those three. The checks, the
trash, the grace period and `restore_trash` are the same, and switching cleanup off also pauses the purge. The app
registers its rule with [backup-retention-v1](../contracts/backup-retention-v1/README.md): it keeps the newest 7
complete backups and the one a restore check proved.

## BackupObjects

`STORAGE_COPY_NAMESPACE` reserves `storage-copies` for Storage's internal copy, drills and retention.
It uses the same write queue and quota checks. It occupies no external binding slot and cannot be selected
by an application key or by binding props.

The named entrypoint `BackupObjects` (`worker/src/backup-objects.ts`) lets an app in the same Cloudflare account keep a
second copy of its backups in Dropbox through a service binding, without an application key. The binding's props are
`{ app, namespace }`, and Storage serves it only when its deployment variable `BACKUP_OBJECT_CALLERS`, a JSON object
of app name to namespace (one namespace per app, one app per namespace, at most 16), names exactly that pair; any other
caller, or a value that is not exactly such an object, is refused with `CALLER_NOT_ALLOWED` before a body is read. No
argument can change the namespace. `python3 tools/service-catalog/catalog.py` writes the allowlist in `wrangler.toml`
from the `[platform.second_copy]` of each app's app.toml and keeps the one private application's pair
(`private-backup`). Each app has its own `<app>-copies` namespace, binds the entrypoint as `BACKUP_COPIES` with those
props and copies its newest complete backup through it ([second copies](../docs/backup-second-copies.md)). Every
namespace but the private one is also under [rolling retention](#rolling-retention): Storage plans each itself, except
Mail Hero's, which retires its own (`retire`, below). Second copies are data nothing can produce again, so a namespace
BackupObjects writes into starts at tier A the first time it does; the owner may set it to B in the console like any
other, and that choice stays.

| Method         | Arguments                                                      | Answer                                                                                                                                                     |
| -------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`       | key, size in bytes, Dropbox content hash, the body as a stream | The created object's `ObjectMetadata`                                                                                                                      |
| `stat`         | key                                                            | Its `ObjectMetadata`, or null when it is absent                                                                                                            |
| `list`         | prefix, continuation (empty for the first page), page size     | `ListObjectsResponse`, as the list route answers                                                                                                           |
| `get`          | key                                                            | `{metadata, body}`: its `ObjectMetadata` and its content as a stream, or null when it is absent                                                            |
| `provenBackup` | none                                                           | The last passed drill's prefix for a caller managing its own retention, otherwise null                                                                     |
| `retire`       | the id of a cleanup manifest in the namespace                  | `{manifest_id}` once its batch started ([manifest cleanup](#manifest-cleanup); a namespace under rolling retention that Storage does not plan itself only) |

Answers are storage.objects.v1 wire JSON. A create is create-only, at most 32 MiB, its stream length and content hash
checked as an application PUT's are; its bytes count in the namespace's quota total, and at the quota a tier-B
namespace is refused with `QUOTA_EXCEEDED`. `get` reads back only what the caller's own namespace holds, which is what
the app copied from its own bucket: on a new account, whose buckets are empty, an app fetches its copy from there
before a restore. There is no replacement and no delete: `retire` only starts the manifest cleanup, which moves and
later deletes what its own checks allow. A refusal
rejects with the Storage reason the HTTP routes answer (`REVISION_CONFLICT`, `UPLOAD_LENGTH_MISMATCH`, ...), never with
provider content. These requests are not in the per-key request counters. Each call is one request to `StorageState`;
[docs/backup-second-copies.md](../docs/backup-second-copies.md) estimates what the apps' second copies add.

## Development

From the repository root:

```sh
bazel test //storage:check
bazel build //storage
```

`//storage` holds the Worker and the console it serves (`web/dist`, the `ASSETS` binding). `//storage/web:ui_check`
draws its pages and some of its windows in a browser from the synthetic answers in `web/ui_check.json`.

The checks use synthetic objects and a fake native Dropbox API. The workerd suite exercises a real SQLite Durable
Object, its scan alarm and bounded content streams. The fault tests in `faults/` run the release bundle while Dropbox,
R2, Access or Home fails or is silent. The retention contract test reads cases Lean builds; to run it with
the app's own `vitest` outside Bazel, build them first (`bazel build //contracts/backup-retention-v1:cases`,
[tools/backup-contract](../tools/backup-contract/README.md)). Local checks do not establish a real Dropbox authorization or
upload.
The app exposes the repository's standard `:config` and `:release` targets; normal release uses protected Actions.
