# ops-v1 adapter reference

The [contract](README.md) defines RPC and wire semantics; this file records each producer's bounded reads,
reported counters and deferrable work. IDL and generated codecs live in
[`proto/ops/v1`](../../proto/ops/v1/ops.proto). Entry points use same-account service bindings, with no public Ops
route. Each application owns its storage, tests and release.

## 1. Switches and timed operations

**A deployment variable is the hard bound.** An operational switch that comes from a GitHub variable (Mail Hero's
`FORCE_SEND_PAUSED` and `MAINTENANCE_MODE`, Todofy's `PROCESSING_PAUSED`, mailsort's `MODE`, ...) is still validated
and injected at every deploy, and a deploy without it is still refused. An app may also keep a runtime state that an
operation of its catalog sets (ops.catalog.v1); the value it acts on is the stricter of the two. The runtime state can
only add to the deployment's hold: it never lifts one, and nothing at runtime writes a deployment variable, so a
restore and maintenance keep relying on them. `modes` reports the deployment variables as before (`deployment-modes.json`
lists them, present even on a `status_unavailable` status); the runtime state is read from storage and reported as a
signal.

**A runtime pause always ends by itself.** An operation that pauses work is declared `undo = "expires"` with its
`until_max_hours`, and every run of it names an `until`:

- No `until`, or a target, is refused `invalid_argument`; an `until` more than `until_max_hours` after the app's clock is
  refused `until_too_far`. No other refusal is shared: maintenance refuses where the app's other operations are refused
  in it (Mail Hero, Todofy, Model Router), an end run included, and the pause then ends by itself.
- An `until` after the app's clock holds the work until then, in place of the operation's pause in force: the last
  writer wins, so a run can shorten a pause as well as extend it. For Home a shortening run is a loosening like the
  early end, so Home sends one only as an undo. The run reads `succeeded` at once, `finished_at` its start,
  `effect_until` its until.
- **An `until` at or before the app's clock ends the operation's pause now** (the early end). It reads `succeeded`,
  `effect_until` null, counter `ended` 1 when a pause was in force and 0 when none was (ending nothing is harmless).
  Home's undo of a timed run is this run; Home's client sends only a future `until` until its undo does.
- The pause in force is the latest succeeded run's. A finished run is never rewritten: an earlier run whose pause a later
  one replaced or ended keeps the `effect_until` it set, and a reader takes the latest run of the operation as the one in
  force.
- The pause lives in the app's own Durable Object storage beside its run ledger, like the guard. An app whose backups
  copy that table (Watch) restores a pause whose `until` has mostly passed; elsewhere a new object has none. Losing it
  ends the pause early; the deployment variable is the hold a restore relies on.
- While it is in force, `status()` carries the info signal `op_paused` with metric `seconds_left` (rounded up) and
  `since` when the pause began (a run that replaces a pause in force keeps that beginning). The operation declares it
  in `expected_signals`, with the warnings the paused work raises. Work the pause stopped resumes at its end without a
  caller: the effective value is read against the clock (`now < until`), and an app whose scheduler sleeps through a
  pause wakes it at the `until`.
- What the pause stops is the operation's alone: work the owner paused stays paused when it ends (Watch's watches the
  owner paused, Mail Hero's owner switch), and the deployment variable keeps holding whatever it holds.

An operation that changes a mode until someone changes it back (mailsort's `mode_off`, `mode_live`) is declared
`undo = "manual"` and takes no `until` (`invalid_argument`); its change is the owner's own setting, which the owner UI
shows and changes.

## 2. Mail Hero

Sources: `mail-hero/cloudflare/src/native/ops.ts`, `ops-core.ts`, `ops-guard.ts`, `ops-catalog.ts`, `coordinator.ts`,
`native-backup-runner.ts` and `pipeline.ts`.
The guard, the last completed deferrable-job times and the operation runs live in MailCoordinator SQLite, outside D1
and backups.
Losing the object state yields a normal guard and jobs that may run now.

### 2.4 Status and query budget

`status()` makes at most six D1 statements and one coordinator request:

| Read | Bound |
| --- | --- |
| `alertSnapshot` | Five indexed reads of settings/current endpoint, live unsettled mail and delivery queues; no history scan |
| Active alert episodes | At most 16 rows, with their current `active_since` |
| Coordinator | Pending/failed jobs, capacity totals, today's bounded ingress reservations, backup lease and guard |

Counters: `jobs_pending`, `jobs_failed`, `parse_failed`, `delivery_failed`, `policy_error`, `blocked_waiting`,
`paused_waiting`, `oldest_pending_age_seconds`, `capacity_used_bytes`, `capacity_limit_bytes`, `logical_bytes`,
`ingest_today_messages`, `ingest_today_bytes`, `ingest_limit_messages`, `ingest_limit_bytes`.
`last_backup_at` is the last complete backup. Capabilities are `canary_producer`, `guard` and `op_catalog`.
A failed snapshot produces `status_unavailable`, empty counters and only deployment-derived modes.

### 2.5 Guard: keep or defer

`mail-hero/app.toml` declares the guard as the operation `shed` ([service catalog](../../docs/service-catalog.md#operations)).
`raw_reconcile`, `lifecycle_retention` and `canary_cleanup` may defer for at most 48 hours since their last
complete pass. A multi-page raw scan or retention backlog keeps its normal cadence once due; a partial batch does
not restart that bound. `GuardState.deferred` lists exactly these three jobs while shed.

Intake, parsing, delivery/retries, route-block rechecks, capacity reconciliation, pending owner deletion,
integrity repair, alert evaluation, backup receipts and lease handling continue. Deferral never moves the
maintenance phase cycle or strands accepted mail.

### 2.6 Canary

`startCanary` validates `run_id`, then looks up `canary:<run_id>` before checking pause or maintenance. An existing
run returns its original event ID even if those modes changed. Otherwise it reads the current default endpoint and
revision, applies the contract's pause/block/capacity checks, and asks the coordinator to create one synthetic
message and automatic delivery. There are at most two D1 reads before writes. Backup holds return
`unavailable/backup_active`.

The action ID fixes the message identity; delivery freezes its event identity, target revision and bytes.
An owner resend of a canary message retains its marker. A connection-test event remains distinct and carries no
canary marker. `canaryDelivery` uses one indexed event lookup with endpoint/revision state and the latest attempt;
it returns the effective paused/pending state, rather than treating a held delivery as failed.

Canary cleanup uses the indexed live-canary range, at most one message per pass, and the normal content-deletion
path. It removes content after seven days only when no delivery remains pending, retrying or sending.
Golden fixtures, real-binding tests and CPU/read-bound checks live in Mail Hero's `:check` closure.

### 2.7 Operation runs

`runOp` reads its input strictly in the Worker, then the coordinator records the run in `ops_runs` (its own SQLite)
and answers it; `getOpRun` reads that ledger only. A started run is kept 30 days after it started and a refused one a
day (both pruned on the next new run); a repeated `run_id` within that time answers the recorded run. At most 1,000
started and 1,000 refused runs fit those windows, each bound apart: beyond one, `runOp` rejects a new run of that
kind with `unavailable`, so a burst of refusals never blocks a run that may start.
These rules, the strict input reading and the answer's codec are the shared ledger's (`packages/ops-kit`), which
every app's ledger below uses. So is the entrypoint's result of runOp and getOpRun (`answers.ts`: the input read before
the ledger's object is reached, every rejection an ops-v1 code or `not_found`) for every app but Mail Hero and Todofy,
which answer over HTTP; the backup_now host whose run queues the daily backup's job (`jobs.ts`: Mailsort, Watch and
Personal MCP); and the status writer and meta-row guard of the apps whose state is one SQLite object (`status.ts`:
Mailsort, Watch and Recall, shed support a parameter that only Watch passes, with its 36-hour bound).

`mail-hero/app.toml` declares `backup_now` and `retry_failed_deliveries` as `ops-catalog.ts`'s `OPERATION_TABLE` holds
them (both T1, idempotent, no target or until, any caller; once and four times a UTC day), and `pause_sending` (T2,
expires within 24 hours, no target, no daily limit, any caller); `test/ops-catalog.test.mjs` compares the two.
`backup_now` starts the daily backup's own snapshot (`native-backup-runner.ts`) marked manual. It holds the same
write lease for up to 30 minutes: parsing, delivery, cleanup and owner writes wait while it copies, new mail is still
received and goes into the next snapshot. Its verified marker carries `trigger=manual`, so it never takes one of the
scheduled snapshots' 7 days and 4 weeks; only the newest manual snapshot is kept beside them. It leaves the daily
schedule where it was: once it ends, the scheduled snapshot is due when it was before (at once if that time passed
while it ran), so a manual snapshot never replaces a day's scheduled one. Refusals, checked in this order: `invalid_argument` (a target or until), `maintenance`, `backup_unconfigured` (no backup bucket),
`backup_disabled` (the deployment switch `NATIVE_BACKUP_ENABLED` keeps automatic backups off; the owner's explicit
request still runs one), `manual_required` (the runner stopped after a structural failure; the operation never clears
that stop, only the owner's explicit request does), `daily_cap` (a run already started this UTC day, a failed one
included), `busy` (another snapshot runs or waits for its lease), `recent_backup` (a complete backup finished within
`RECENT_BACKUP_MS` of `ops-catalog.ts`). Only a run that passes every other rule makes the coordinator's one D1 read
(`app_settings.last_backup_at`). An accepted run is `queued` until the snapshot holds its lease and `running` until it
ends; the runner records `succeeded` (counters `files` and `bytes` of the verified snapshot) or `failed` (its error
code) with its final phase, in the same synchronous step.

`retry_failed_deliveries` is the owner's retry of a delivery (`api-deliveries.ts` `RETRY_ONCE_SET`: the same event ID,
frozen payload and target revision, one attempt due now, never a new event) for at most `MAX_RETRIES_PER_RUN` (20)
failed deliveries, chosen and set pending by one D1 statement (`ops-retry.ts` `RETRY_SQL`) that walks the
`messages_unsettled_idx` range the `delivery_failed` signal counts over, the next attempt due first, then the oldest
mail. Each run gives an event at most one attempt, and a retry that fails again sets its next attempt after its
backoff, behind the events not retried since: failures that keep failing never hold every place. A delivery qualifies
only when it is real mail's last event, nothing of that message is delivered or in flight, the message is parsed, needs
no review and has no policy error, the event was created within the owner's 30-day retry window (past the automatic
seven days or 48 attempts) and still has its payload, its revision is the default target's current one (forward mode,
sending not paused, the target neither paused nor archived, the revision unblocked or due for an automatic recheck
other than its last) and its last error is one a retry may fix (`RETRYABLE_ERRORS`: `retry_window_expired`,
`result_unknown`, `network_error`, `timeout`, `http_408`, `http_429`, 5xx, and the route class `http_404`, `http_405`,
3xx). Structural,
authentication and policy failures (other 4xx, 401/403, an invalid target or credential, `payload_integrity`, an event
that was never built) stay failed for the owner. It runs inside `runOp`, which answers `succeeded` (counter `retried`)
or `failed` (`retry_unavailable`: the statement may still have committed, and the next repair pass schedules any event
it left without a job); the coordinator schedules each retried event's job at once, which then waits for the target's
and the global rate. A retried event keeps its creation time, so `pending_stale` is on while retried events wait to be
sent: `app.toml` declares it as the operation's expected signal. A retry is the owner's single attempt, with no route
grace: a 404, 405 or redirect in answer blocks the revision at once until its automatic recheck six hours later
(`ROUTE_BLOCK_COOLDOWN_MS`), and new mail to the target waits until then, where automatic events would first retry for
30 minutes. As for any route block, once its eight automatic rechecks (`ROUTE_BLOCK_MAX_RECHECKS`) are used up the
revision stays blocked until the owner lifts it; a run never starts on that last recheck. Otherwise nothing pauses;
while the statement runs, a snapshot's cut waits for it, as for Alarm work.
Refusals, checked in this order: `invalid_argument`, `maintenance`, `force_send_paused` (`FORCE_SEND_PAUSED`),
`daily_cap` (four runs started this UTC day, failed ones included), `backup_active` (a snapshot holds the write lease),
`busy` (another run's statement is in flight); then, after the one D1 read (`RETRY_TARGET_SQL`), `send_paused` (the
owner's pause), `forwarding_off`, `endpoint_paused` (paused or archived), `endpoint_blocked` (blocked with no recheck
due, or due for its last automatic recheck, which stays with the automatic events and the owner) and
`nothing_to_retry`. A run whose object restarted while its statement was in flight reads `failed` with `run_lost` and
is never run again under its `run_id`. While `pause_sending` holds sending it is refused `op_paused`, after
`force_send_paused`.

`pause_sending` holds consumer delivery until its `until` (§1), as `FORCE_SEND_PAUSED` does: intake, parsing and
archiving go on, new mail's events are created and wait, a delivery job that comes due ends held (`deliverJob`) and the
repair pass schedules it again after the hold. Sending obeys the deployment variable, this hold, the owner's switch and
the target's pause together. The hold is one row of coordinator SQLite (`ops_pause`), beside the ledger and outside D1
and every backup, so it costs no D1 statement and no write lease, and a backup or restore never carries it. The
coordinator's alarm is due at its end, which clears it and makes the repair pass due at once; an end run does the same,
so held deliveries go out within a minute or two of either. A held delivery's automatic window (seven days or 48
attempts) keeps running, which the 24-hour bound keeps to a day. Refusals: `invalid_argument` (a target, or no until),
`until_too_far` (more than 24 hours ahead), `maintenance` (an end too). `status()` reports `op_paused` (info,
`seconds_left`, `since`) from the same coordinator request; `startCanary` answers `paused` with reason `send_paused`,
the hold above the owner's switch as for `FORCE_SEND_PAUSED`, `canaryDelivery` a held canary `paused`, and the owner API shows sending held (`effective_send_paused`,
a waiting delivery's effective state `paused`), each with one coordinator read (`GET /ops/pause`) and no D1 statement.
A held mail older than an hour raises `pending_stale`, the operation's second expected signal.

## 3. Todofy

Sources: `todofy/gateway/src/ops.ts`, `worker/src/runtime/ops.ts`, `core/ops.ts`, `core/op-catalog.ts`,
`runtime/op-catalog.ts` and `runtime/coordinator.ts`.
The gateway forwards the generated services to TodofyCore. The object stores only the guard, last completed job times
and the operation runs; structured RPC inputs cross as JSON text, and the core returns a value or a bounded error
code. Todofy creates no Tasks tasks and implements no `reportOps`/digest service.

`status()` runs one batch of five bounded D1 reads: `ACTIVE_COUNTS`, `ATTENTION_COUNT`, `RECEIVED_SINCE`,
`OLDEST_DUE` and `mailbox.PENDING_BETWEEN`. Object storage supplies usage, backup and guard facts.
Counters: `active_events`, `attention_events`, `received_24h`, `oldest_due_age_seconds`, `carryover_open`,
`gemini_used_tokens`, `gemini_reserved_tokens`, `gemini_token_budget`, `gemini_calls` and `backup_age_seconds`.
The `gemini_*` names are the existing wire counters. Capabilities are `canary_consumer`, `guard` and `op_catalog`;
modes are `maintenance`, `processing_paused` and `backup_active`.

`todofy/app.toml` declares the guard as the operation `shed`. A shed may defer a new daily backup until the last
complete backup is 36 hours old, and retention/metrics-rollup
until 72 hours since a completed pass. Already-running backups and incomplete cleanup/rollup passes continue.
Intake, real-mail processing, canaries, integrity recovery, report precomputation and scheduling continue.
Ending shed makes deferred jobs due again. `GuardState.deferred` is `weekly_backup`, `retention`, `metrics_rollup`
(the backup's code keeps its name although the backup runs daily).

A canary takes the normal model-summary step, consumes its real budget and ends `complete` or `ignored`; transient
failures retry up to three attempts. Its summary never enters reports or the mailbox. Canary rows remain excluded
from real-mail counts, owner lists, attention and analytics. `canaryResult` uses one primary-key read; unknown or
non-canary IDs return `not_seen`. Pauses and retry waits remain `processing` with the waiting code. The result is
keyed by event ID, including after restore.

With capability `op_catalog` the same entrypoint answers ops.catalog.v1 (`worker/src/core/op-catalog.ts` has the
rules, `worker/src/runtime/op-catalog.ts` the ledger and the alarm's step). The core reads the input strictly with the generated
TypeScript code of `proto/ops/catalog/v1` and writes every OpRun with it; the gateway passes JSON text, as for setGuard.
The run ledger is TodofyCore SQLite (`op_runs`), beside the guard: not D1, so no backup holds it and a restore
into a new database leaves it (a run accepted before reads `failed`/`maintenance`). A started run is kept 30 days and
a refused one a day, at most 1,000 of each; a repeated `run_id` answers the recorded run, another input with it
`run_id_reused`, and getOpRun answers `not_found` for a run the ledger does not hold.

`todofy/app.toml` declares `retry_stuck_events` as `core/op-catalog.ts`'s `OPERATION_TABLE` holds it (T1, idempotent, no
target or until, three runs a UTC day, any caller, a model spend cap per run), and `pause_processing` (T2, expires within
24 hours, no target, no daily limit, any caller); `worker/test/op-catalog-declared.test.ts` compares the two.
`retry_stuck_events` takes at most ten real mails in `failed_summary` with a model failure code (`summary_failed`,
`llm_quota`, `llm_request_rejected`), the least recently written first (a run's failed attempt writes its row, so mail
that keeps failing goes behind the rest), in one indexed read (`ledger.STUCK`), and gives each one more summary attempt:
the alarm's usual step, in an invocation no due mail needs, so intake and new mail go on and nothing pauses. A failed
attempt puts the mail back in `failed_summary` with the new code, and the next alarm's recovery does the same for an
attempt the object lost midway (`summary_failed`): no new round of automatic retries. A mail that is no longer stuck
when its turn comes is skipped. Each attempt is accounted at Model Router's estimate; the run starts none once its
account reaches the cap (`spend_cap`) or an attempt's cost was not reported, an attempt the object lost midway included
(`cost_unknown`). Its attempts spend from the UTC day's Gemini token budget only while the day's use of it, every
summary and report counted, stays within half of it (`TOKEN_SHARE_PERCENT`): the rest is left for new mail and reports,
and an attempt the share does not hold ends the run `llm_budget_exhausted`, the mail untouched. Refusals, checked in
this order: `unknown_op`, `invalid_argument` (a target or until), `maintenance`, `processing_paused`, `daily_cap`
(failed runs count), `busy`, `llm_budget_exhausted` (the share holds no summary), `nothing_stuck`; only a run that
passes every other rule makes the D1 read. An accepted run is `queued` until its first mail's turn and `running` until
every mail had its turn (`succeeded`) or a rule stopped it (`failed`, also `maintenance`/`processing_paused` when a
deployment switched one on meanwhile and `run_expired` after 12 hours; while the alarm runs, only its own step ends a
run for its age, so every attempt's model call is charged to an open run). Counters: `events`, `completed`, `failed`,
`skipped`, `spent_microusd` (the estimates Model Router reported) and `cost_unknown_attempts` (attempts whose cost is
unknown, which `spent_microusd` leaves out; on the last mail's attempt it stops nothing, so that run still ends
`succeeded`). While `pause_processing` holds processing a new run is refused `op_paused` (after `processing_paused`) and
an unfinished one ends `failed`/`op_paused`.

`pause_processing` holds processing until its `until` (§1), as `PROCESSING_PAUSED` does: intake goes on, mail is
stored and waits, and the alarm makes no summary step (`Switches.holds_processing`: the switch or the hold). The hold is
one row of TodofyCore SQLite (`ops_pause`), beside the guard and the run ledger: no D1 statement, never in a weekly
backup, so a restore into a new database leaves it. The alarm sleeps until its end (or the next tick) and summarizes
the waiting mail then; an end run wakes it at once. Refusals: `invalid_argument` (a target, or no until),
`until_too_far` (more than 24 hours ahead), `maintenance` (an end too). `status()` reports `op_paused` (info,
`seconds_left`, `since`) beside the deployment switch's `processing_paused` mode and signal, which it never sets; a held
canary reads `processing` with `waiting_code` `processing_paused`, the switch's code; the owner status's
`processing_paused` flag is the switch or the hold. Mail due more than an hour raises `due_backlog`, and held mail
older than six hours counts in `attention`: the operation's other expected signals.

Unit/golden tests and real workerd scenarios in `//todofy:check` preserve these exclusions, guard bounds and bytes.

## 3c. Watch

Sources: `watch/worker/src/ops.ts` and `ops-status.ts`, over WatchState SQLite; no D1.
`status()` reads at most 50 watches, 1,000 new changes, 500 pending notifications, indexed TaskInbox delivery counts
and bounded meta/backup facts. The runtime read meter holds it to 1,750 rows. It re-arms a missing scheduler alarm.

Counters: `watches_active`, `watches_paused`, `watches_broken`, `watches_failing`, `changes_new`, `fetches_today`,
`notifications_pending`, `intents_open`, `intents_sent_today`, and `backup_age_seconds` once known. Backup stale
means three days without a complete backup, counted from the first backup step when none exists.

`watch/app.toml` declares the guard as the operation `shed`. A shed defers `scheduled_checks` only until each watch's
last check is a day old, and defers `daily_sweep` until the
guard ends. Owner checks, pending-change confirmation, previews, owner APIs and notifications to Tasks continue.
No name, URL, page text or diff leaves through Ops.

With capability `op_catalog` (in every status, the store answering or not) it runs `backup_now` (no target, no
until) from `op-runs.ts`. `runOp` and `getOpRun` read their input strictly in the Worker, then WatchState records the
run in `op_runs` with the shared ledger (`packages/ops-kit`), a table of its SQLite that the daily backup holds; a refused run is no data there (it never makes a
store non-empty, and a restore's first step clears it). A started run is kept 30 days and a refused one a day, at most
1,000 of each, as Mail Hero's (2.7). `watch/app.toml` declares `backup_now` as `OPERATION_TABLE` holds it (T1,
idempotent, no target or until, once a UTC day, any caller); `test/op-runs.test.ts` compares the two. An accepted run
queues the daily backup's job marked manual, which holds no write; the next alarm step starts it, before a scheduled
job that is due. From then on it is the daily job: the scheduler and every owner and WatchApi write wait
(`BACKUP_RUNNING`) while it copies, usually seconds. Its manifest says `"trigger": "manual"`, so it never takes one of
the 30 scheduled places; only the newest manual backup is kept beside them. It leaves the daily slot and a failed
job's retries (`next_run`, `failed_jobs`) where they were, and ends like a scheduled job: a success is the newest
backup, a failure raises `backup_failed`, which stays up while later jobs run until one succeeds. Refusals, in this
order: `invalid_argument`, `backup_unconfigured` (no `BACKUPS` binding, the only backup switch), `store_empty`,
`daily_cap` (a run already started this UTC day, a failed one included), `busy` (a job runs, a manual one waits, or
the scheduled one is due), `recent_backup` (a complete backup within 20 hours). A run is `queued` until the alarm
starts its job, `running` until it ends, then `succeeded` (counters `rows`, `parts`, `bytes`, `evidence_objects`,
`evidence_missing`) or `failed` (the job's code), recorded in the transaction that ends the job; a run whose job is
gone reads `failed` (`run_lost`, or `backup_unconfigured` without the binding). While a restore is unfinished, `runOp`
and `getOpRun` reject with `unavailable` and write nothing. Unit tests on node:sqlite, real-binding tests through the
entrypoint and the Alarm, the row meter and the CPU test cover it.

`watch/app.toml` declares `pause_checks` too (T2, expires within 24 hours, no target, no daily limit, any caller). It
pauses the scheduled checks of every watch until its `until` (§1): the scheduler takes only the watches the owner
asked to check (`check_requested`), so no scheduled check and no pending change's confirmation runs, while the owner's
"check now", previews, notifications to Tasks, the sweep and backups go on, and the alarm sleeps until the pause's end
or the next owner check. Every run of it wakes the alarm, so the pass after a run that shortens or ends the pause arms
the next alarm from the pause now in force. It changes no watch: a watch the owner paused stays paused at its end, one
the owner resumes meanwhile is checked after it, and the watches it held are due at its end. The pause is three `meta`
rows (`checks_paused_run`, `checks_paused_until`, `checks_paused_since`) beside the guard's, so the daily backup holds
them like the guard and a restore brings back a pause whose `until` has mostly passed. A run is `succeeded` at once;
refusals: `invalid_argument` (a target, or no until) and `until_too_far` (more than 24 hours ahead); while a restore is
unfinished it is `unavailable` like every run. `status()` reports `op_paused` (info, `seconds_left`, `since`); the
scheduler keeps passing, so `scheduler_stale` does not rise.

## 3d. Mailsort

Sources: `mailsort/worker/src/ops.ts` and `ops-status.ts`, over MailsortState SQLite and backup facts.
Reads are bounded meta/usage records and indexed pending/review counts. A missing alarm is re-armed and a nearer
backup deadline advances it.

The one capability is `op_catalog` and the effective guard is always normal. Shed requests return `invalid_input`;
legacy normal requests clear stored guard fields when writes are allowed. No current provider work is deferred.
Old Clef-era fixtures remain frozen compatibility inputs, not the current provider policy.

With capability `op_catalog` (in every status, the store answering or not) it runs `backup_now` (no target, no
until) from `op-runs.ts`. `runOp` and `getOpRun` read their input strictly in the Worker, then MailsortState records
the run in `op_runs` with the shared ledger (`packages/ops-kit`), a table of its SQLite that the daily backup holds; it is no record of the owner's (a new object's
refused runs never make it non-empty, and a restore drops it with every table). A started run is kept 30 days and a
refused one a day, at most 1,000 of each, as Mail Hero's (2.7). `mailsort/app.toml` declares `backup_now` as
`OPERATION_TABLE` holds it (T1, idempotent, no target or until, once a UTC day, any caller); `test/op-runs.test.ts`
compares the two. An accepted run queues the daily backup's job marked manual; the next Alarm step starts it, before a
scheduled job that is due. While it copies (a minute or so, at most 30 minutes) the pipeline waits as during the daily
job: no Gmail sync, model request or label write; owner edits go on. Its manifest, and the manifest object's R2
metadata, say `"trigger": "manual"`, so it never takes one of the 30 scheduled places; only the newest manual backup is
kept beside them. It leaves the daily start and a failed job's retries (`next_run`, `failed_jobs`) where they were,
and ends like a scheduled job: a success is the newest backup, a failure raises `backup_failed`, which stays up while
later jobs run until one succeeds. Refusals, in this order: `invalid_argument`, `backup_unconfigured` (no `BACKUPS`
binding, the only backup switch), `store_empty`, `daily_cap` (a run already started this UTC day, a failed one
included), `busy` (a job runs, a manual one waits, or the scheduled one is due), `recent_backup` (a complete backup
within 20 hours). A run is `queued` until the Alarm starts its job, `running` until it ends, then `succeeded`
(counters `rows`, `parts`, `bytes`) or `failed` (the job's code), recorded in the transaction that ends the job; a run
whose job is gone reads `failed` (`run_lost`, or `backup_unconfigured` without the binding). While a restore is
unfinished, `runOp` and `getOpRun` reject with `unavailable` and write nothing. Unit tests on node:sqlite, real-binding
tests through the entrypoint and the Alarm, the row meter and the CPU test cover it.

`mailsort/app.toml` declares `mode_off` and `mode_live` too (T2, manual, no target or until, no daily limit; `mode_off`
from any caller, `mode_live` with `via = ["owner_home"]`). Each sets the owner's mode in the settings row exactly as the
owner's UpdateSettings of `mode` does (a new etag, the next pass soon) and reads `succeeded` at once with counter
`changed` (0 when the mode was already that one). The mode in force stays the lower of it and the deployment's `MODE`
ceiling (§1): `mode_off` stops the pipeline, and `mode_live` lets it write labels to Gmail within its own write limits,
so only the owner starts it on Home: any other caller is refused `owner_home_only`, before any other refusal (as Storage
refuses its cleanup), and it is refused `mode_limited` while the ceiling is below live. A target or an until is
`invalid_argument`. Nothing ends them by itself: the owner's settings or the other operation change the mode back, and
the status's `live`, `sorting_off` and `mode_limited` modes show the mode in force. The settings row is backed up and
restored like every owner setting.

Counters: `decided_today`, `applied_today`, `unsure_today`, `review_pending`, `pending`, `gmail_calls_today`,
`last_sync_minutes` once known, `claude_spent_usd`, `claude_monthly_limit_usd`, `claude_input_tokens`,
`claude_cache_write_tokens`, `claude_cache_read_tokens`, `claude_output_tokens`, optional `claude_thinking_tokens`,
backup counters, and while a comparison run has counts the last seven UTC days' `comparison_7d_total`, `_agree`,
`_p1_missed`, `_p1_extra` and `_failed` (mailsort/docs/design.md "Comparison model"). Claude spend is observed even when another provider is selected.

Gmail auth/configuration/freshness and backup signals remain separate from the selected provider's failure.
Provider signals use `<provider>_not_configured`, `<provider>_auth` or `<provider>_unavailable`; Codex can report
`codex_quota`, and Claude's budget reports `claude_spend_limit`. No mail subject, sender or label name is returned.

## 3e. Recall

Sources: `recall/worker/src/ops.ts` and `ops-status.ts`, over RecallState SQLite. Reads cover devices, at most eight
consumers' oldest unarchived changes through indexes, a week of usage and bounded meta rows. They do not count the
archive backlog. A missing alarm is re-armed; these reads count toward Recall's daily read budget.

Counters: `visits_today`, `texts_today`, `rows_written_today`, `rows_read_today`, and `restore_drill_age_hours` once
the archive's monthly read-back passed (recall/docs/design.md §7.2). Archive signals describe Recall's own Dropbox
writer and its read-back. Guard writes are refused. No URL, host, title or text is returned.

With capability `op_catalog` (in every status, the snapshot readable or not), `ops-catalog.ts` runs
`archive_sync_now` (no target, no until). `runOp` reads its input strictly in the Worker. RecallState records the
run in `op_runs` (its own SQLite, schema 7, through the metered store) and answers in one transaction, without
waiting for an alarm pass; `getOpRun` reads that ledger only. Started runs are kept 30 days after they start and
refused runs a day, at most 100 of each: below Mail Hero's 1,000 (2.7), because every row counts toward Recall's
daily write budget. The Dropbox archive holds only the change feed, and Recall has no object restore, so the ledger
is in no backup. `recall/app.toml` declares the operation as `OPERATION_TABLE` holds it (T1, idempotent, once a UTC
day, any caller); `worker/test/ops-catalog.test.ts` compares the two. An accepted run brings the alarm to now. The
pass that begins it skips Recall's own backoff after failures (failures keep counting) but keeps a wait Dropbox asked
for (Retry-After): the run stays `queued` until then, and the alarm is not brought forward. The passes are the
archive's own: each is bounded by its subrequests and wall time, a minute apart while work is left. Captures,
searches and owner edits go on; uploads and Dropbox connection changes wait while each pass runs, as for the
archive's own passes (the extension keeps uploads in its outbox). Nothing at Dropbox is deleted or moved, and the
daily alarm keeps its hour. A run is `running` while its passes leave work, `succeeded` once a pass writes every
change (counter `passes`), or `failed` with the code the failing pass recorded: a Dropbox or R2 code,
`dropbox_refused`, `archive_not_connected` if the connection went away, or `alarm_failed` if the alarm fails before
the pass settles; `archive_failed` is used for any other code. The archive then retries by itself. Refusals, in
order, are `invalid_argument` (target or until), `archive_not_connected`, `daily_cap` (including a failed run),
`busy` (a run is queued or running, or a non-failing pass scanned changes it has not finished writing: a pass is
running, the last left work, or a new target is being written again), and `up_to_date` (every change and
`state.json` is already in Dropbox). Recall has no maintenance mode, restore mode or other switch: the Dropbox
connection is the switch of every pass. Unit tests on node:sqlite and a real-binding test through the entrypoint, the
alarm and a fake Dropbox cover it. The CPU test measures `runOp` and `getOpRun`.

`recall/app.toml` declares `pause_capture` too (T2, expires within 12 hours, no target, no daily limit, any caller):
the shortest bound of the timed operations, because what it stops is lost. Until its `until` (§1) RecallState reads
each upload strictly and answers it with every item accepted and the owner's denylist, so the extension drops the
items, and keeps nothing: no row is written and no object put. Search, owner edits, the change feed and the archive go
on, so a pause leaves nothing for the archive to catch up. The pause is three meta rows (`capture_paused_run`,
`capture_paused_until`, `capture_paused_since`); a run's row records the `ended` count of an end run in `passes`. A run
is `succeeded` at once and never makes `archive_sync_now` busy; refusals: `invalid_argument` (a target, or no until) and
`until_too_far`. `status()` reports `op_paused` (info, `seconds_left`, `since`). A desktop's heartbeats are dropped
too, so its device row keeps its last kept upload: `device_stale` can rise during a pause and lasts until the first
kept upload after it; the operation declares both signals.

## 3g. Tasks

`tasks/worker/src/ops.ts` runs one batch of two D1 reads: newest change and newest GTD-day rows. TaskJobs supplies
backup facts and re-arms or advances its alarm when needed.

Counters: `database_ready`, `change_sequence`, available `inbox_open`, `inbox_oldest_days`, `overdue`, `completed_7d`,
`backup_age_seconds`. Backup stale means three days without a complete backup (daily or manual),
counted from its first step when none exists. Other signals are `gtd_stale` and `backup_failed`. Tasks stopped creating
the weekly review task on 2026-12-07, so `review_age_days` and `review_overdue` are no longer reported (Home keeps the
label for older statuses).
After the Mac app's first report TaskJobs also supplies its state (`mac-app.ts`): counters `mac_app_build`,
`mac_feed_build` (0 before a feed read succeeded) and `mac_report_age_hours`, and `mac_app_behind` once the reports
counted six hours behind the update feed's newest release; all go away after seven days without a report.
There is no guard capability; `maintenance` is false. Runtime Ops/jobs/backup tests cover the adapter.

With capability `op_catalog`, `runOp` and `getOpRun` read their input strictly in the Worker (`op-runs.ts`), then
TaskJobs records the run in `op_runs` (its own SQLite, beside the backup's state; not D1, so no backup holds it and a
restore leaves it alone) and answers it; `getOpRun` reads that ledger and the backup's state only, never D1, and
rejects with `not_found` for a run it has none of. Retention and bounds are Mail Hero's (2.7): a started run 30 days,
a refused one a day, at most 1,000 of each. `tasks/app.toml` declares `backup_now` as `op-runs.ts`'s
`OPERATION_TABLE` holds it (T1, idempotent, no target or until, once a UTC day, any caller); `test/op-runs.test.ts`
compares the two. `backup_now` starts the daily backup's own job (`backup-runner.ts`) marked manual, at once from the
Alarm: it writes under `manual/<job start>/`, becomes `latest.json`, and only the newest manual backup is kept beside
the daily ones; it never moves the daily schedule (a daily job due meanwhile runs right after it). Nothing
pauses while it copies (about a minute; owner edits made meanwhile may or may not be in it). A complete manual backup
is the last backup (`backup_stale` and `backup_failed` clear); a failed one ends its run `failed` (`storage_error`)
and raises `backup_failed`; neither moves the daily schedule or its retries. Refusals, in this order:
`invalid_argument` (a target or until), `backup_unconfigured` (no `BACKUPS` binding, so no backup at all),
`daily_cap` (a run already started this UTC day, a failed one included), `busy` (a daily or manual job runs; a daily
job is stored before its first D1 read, so one that just started counts), `recent_backup` (a complete backup within
`RECENT_BACKUP_MS`, 20 hours, of `backup-runner.ts`). A run is `queued` until its job planned and `running` until it
ends; the ledger records `succeeded` (counters `tables`, `rows` and `bytes`) or `failed` the first time a read finds it
ended, or at the latest when the next run starts. Without the `BACKUPS` binding a stored manual job's run reads
`failed` (`backup_unconfigured`) and the next Alarm drops the job.
The ledger is the shared one (`packages/ops-kit`).

`backup_verify` (T1, idempotent, no target or until, once a UTC day, any caller; `backup-verify.ts`) reads the newest
complete backup back from the bucket in the Worker: from the Alarm, a step a second apart while no backup job runs,
each step reading the manifest and at most 20 parts (16 MiB), at most 10,000 parts in all. Each part must exist and
match the manifest's size, SHA-256 and row count; it creates and deletes nothing, and only counts and codes leave it.
Refusals: `invalid_argument`, `backup_unconfigured`, `backup_missing` (no complete backup yet), `daily_cap`, `busy` (a
backup job or a verification runs); `backup_now` is also `busy` while a verification runs. The run ends `succeeded`
(counters `parts`, `rows`, `bytes`, `failed_parts`) or `failed` with the first problem (`manifest_missing`,
`manifest_invalid`, `too_many_parts`, `part_missing`, `sha256_mismatch`, `rows_mismatch`, `storage_error` after three
failed steps in a row, `backup_unconfigured`). The status then carries `backup_verify_at_ms`, `backup_verify_ok` (1 or
0) and `backup_verify_backup_at_ms` (the checked backup's `last_backup_at`), and while the last verification failed the
warning `backup_verify_failed`, whose metrics count each problem by its code.

## 3h. Personal MCP

`personal-mcp/worker/src/ops.ts` reads SubscriptionStore's bounded subscription, delivery, source and Work counts,
plus backup/restore facts. Reading re-arms a missing alarm or brings it forward to a nearer backup deadline.

Counters: `active_subscriptions`, `pending_deliveries`, `accepted_deliveries`, `failed_deliveries`, `open_work`,
`waiting_work`, `unhandled_work_reports`, bounded `last_*_ms` times and `backup_age_seconds` once known.
Backup stale means three days without completion. An unfinished restore sets maintenance/down; backup and restore
signals are app-only. No subscription content is returned. Capabilities are `guard` and `op_catalog` while the store
answers, none in the stand-in status.

`personal-mcp/app.toml` declares the guard as the operation `shed` (`guard.ts`). While a subscription needs them,
SubscriptionStore's Alarm checks each event source (`task.changed`, `task.must_start`, `mail.ready`,
`service.attention`) and the Work Watch feed once a minute, each check reading Tasks, Todofy's mail, Home or Watch
through its binding: the app's own background load. While shed, a source or the feed is checked only once its last
check is 15 minutes old (`SHED_CHECK_SPACING_MS`), so a shed renewed forever still checks every source that often. Each
reads on from its cursor, so nothing is lost: a deferred change arrives with a later check. Once due, a source keeps
its normal cadence until it has caught up: a business source that may have more to read (a `task.changed` page with
`has_more`, or a `mail.ready` poll whose cursor moved, since it reads at most 50 transitions) is checked again a minute
later, and a full page of the Watch feed a second later (a page read just before the shed began waits for the shed's
spacing). So a backlog of several pages arrives a minute per further page after the first. Tool calls (a Work
tool's refresh reads Watch at the minute's spacing), subscriptions and their baselines, callback deliveries and their
retries, the daily backup, its verification and second copy, and a restore are never deferred. `GuardState.deferred`
is `source_checks`, `work_watch_checks`. The guard is the store's KV key `guard`, one of the backup's excluded state
keys: no backup holds it, no restore writes it, and losing it reads as normal. The Alarm wakes at its `until` to take
up the minute again, and a normal or sooner guard re-arms it at once. setGuard reads its input strictly in the Worker
and is `unavailable` while a restore is unfinished. While shed, `status()` reports the guard and `guard_shed` (info,
`seconds_left`); an info signal leaves health `ok`.

With capability `op_catalog` it runs `backup_now` (no target, no until) from `op-runs.ts`. Its ledger, `op_runs`, is
a SubscriptionStore table the daily backup holds; a refused run is no data there (it never makes a store non-empty,
and a restore's start deletes it). A started run is kept 30 days and a refused one a day, at most 1,000 of each.
`personal-mcp/app.toml` declares the operation as `OPERATION_TABLE` holds it (T1, idempotent, no target or until,
once a UTC day, any caller); `test/ops.test.ts` compares the two. It starts the daily job's own steps at once, marked
manual (the manifest's `trigger`, also its R2 metadata), and nothing pauses while they run; only the newest manual
backup is kept beside the 30 scheduled ones, and the daily schedule stays where it was. Refusals, in this order:
`invalid_argument`, `backup_unconfigured`, `store_empty`, `daily_cap` (a failed run included), `busy`,
`recent_backup` (a complete backup within 20 hours). A run is `queued` until the job's first step, `running` until
it ends, then `succeeded` (counters `rows`, `parts`, `bytes`) or `failed` (`storage_error`), recorded in the step that
stores the job's end. While a restore is unfinished, `runOp` and `getOpRun` reject with `unavailable` and write
nothing.
The ledger is the shared one (`packages/ops-kit`).

`backup_verify` is Tasks' (3g) in SubscriptionStore (`backup-verify.ts`): the same refusals, steps, bounds, outcomes
and status counters and signal, over the manifest's tables and its KV family; `backup_now` is `busy` while it runs.
Its run's end is recorded in the step that stores it, with its counters also when it failed. Its state is the KV key
`verify`, one of the backup's excluded state keys: no backup holds it and no restore writes it.

## 3i. Links

Sources: `links/worker/src/ops.ts`, `ops-status.ts` and `ops-catalog.ts`. `status()` checks one D1 row and the
backup's `state.json`, then arms the backup object's alarm. D1 failure is `status_unavailable`; bucket failure is
`backup_failed`. Counters are `database_ready` and known `backup_age_seconds`. Backup stale means three days without
completion. There is no guard capability; `maintenance` is false. `ui_url` names the `/_/` launcher. No link key,
target or inventory count is returned. Golden and real-binding backup tests protect the adapter.

With capability `op_catalog` (in every status, the database answering or not) it runs `backup_now` (no target, no
until). `runOp` reads its input strictly in the Worker, then the `LinksBackup` object records the run in `op_runs` (its
own SQLite, not D1, so in no backup) and answers it; `getOpRun` reads that ledger only. A started run is kept 30 days
after it started and a refused one a day, at most 1,000 of each, as Mail Hero's (2.7). `links/app.toml` declares
`backup_now` as `ops-catalog.ts`'s `OPERATION_TABLE` holds it (T1, idempotent, once a UTC day, any caller);
`worker/test/ops-catalog.test.ts` compares the two. An accepted run brings the object's Alarm forward to now, whose
run starts the daily backup's job marked manual (`backup-runner.ts`), before a scheduled job that is due. Its steps
are the daily job's, five minutes apart; redirects and owner edits go on, so nothing pauses. Its manifest carries the
custom metadata `trigger: manual`, so it never takes one of the 30 scheduled places; only the newest manual backup is
kept beside them. It leaves the daily slot and a failed job's retries (`next_run`, `failed_jobs`) where they were, and
ends like a scheduled job: a success sets `last_backup_at` and clears `backup_failed`, a failure raises it. A job that
runs after a failed one keeps `backup_failed` until it succeeds, so the condition clears only on a success. The Alarm
and `runOp` run one at a time in the object. Refusals, checked in this order: `invalid_argument` (a target or until),
`backup_unconfigured` (no bucket), `daily_cap` (a run already started this UTC day, a failed one included), `busy` (a
job runs or is due now: a scheduled one, a queued manual one, or no `state.json` yet), `recent_backup` (a complete
backup finished within `RECENT_BACKUP_MS`, 20 hours). The app has no maintenance mode, restore mode or automatic-backup
switch, so none of Mail Hero's other refusals apply. Only a run that passes every other rule reads `state.json`. An
accepted run is `queued` until the Alarm starts its job and `running` until it ends; `state.json` keeps the last manual
job's end (`manual`), from which the Alarm records `succeeded` (counters `rows` and `bytes` of the backup) or `failed`
(the job's error code; `run_lost` for a job gone from `state.json` without its end; `backup_unconfigured` when the
bucket's binding went away). Unit tests on node:sqlite and a real-binding test through the entrypoint and the Alarm
cover it, and the CPU test measures `runOp` and `getOpRun`.

## 3j. Storage

Sources: `storage/worker/src/ops.ts`, `ops-status.ts` and `op-runs.ts`. `status()` reads StorageState's own SQLite
and KV (the settings rows, the namespace totals by tier, the backup and restore state), never Dropbox, and re-arms a
missing Alarm when the object starts. Counters are `total_bytes`, `tier_a_bytes`, `tier_b_bytes`, `namespace_count`,
`quota_limit_bytes` and known `backup_age_seconds`. An unfinished restore sets maintenance/down, and `runOp` and
`getOpRun` reject with `unavailable` until it is done. There is no guard; `setGuard` is refused with `invalid_input`.
With capability `op_catalog` it runs `scan_sizes`, the read-only object scan, at most once per UTC day from its Alarm,
and the T2 operation `restore_trash` (target `<namespace>:<manifest id>`, refused with `owner_home_only` unless `via`
is `owner_home`), which moves a batch a rolling-retention plan put in the namespace's trash back (`storage/README.md`
"Manifest cleanup"); nothing on Home starts a cleanup. `storage/app.toml` declares the two as `op-runs.ts`'s
`OPERATION_TABLE` holds them (state.ts hosts and reads it); `test/ops.test.ts` compares the two. No key, path, label or
provider content is returned. Unit and real-binding runtime tests cover the adapter.

## 3k. Newsletter console

Sources: `newsletter-console/worker/src/ops.ts` and `ops-status.ts`. `status()` reports the console's own
availability: whether an owner request can be verified (the owner surface's verifier answers a request without a
login from its policy alone, no network), whether `NEWSLETTER_ORIGIN` is an exact https origin, and whether the page
is served: `PUBLIC_HOST` is a plain host name (the owner surface answers 404 to every other host) and the static assets
answer the page. Each missing one is a critical signal: `access_not_configured`, `upstream_not_configured`,
`ui_unavailable`. It reads nothing from Newsletter (it cannot without the owner's login), sends nothing and writes
nothing; the engine is Fleet's `VpsOps` for `newsletter`. No counters, capabilities or backup (the console holds no data);
`maintenance` is false and `setGuard` is refused with `invalid_input`. Home binds the entrypoint as `NEWSLETTER_CONSOLE`.
Unit and real-binding runtime tests cover the adapter.

## 3l. Second backup copies (Tasks, Personal MCP, Mailsort, Watch, Links, Money, Traces, Todofy, Mail Hero)

These apps copy their newest complete backup into their Dropbox namespace through Storage's `BackupObjects`
(binding `BACKUP_COPIES`; `@ziyixi/backup-copy`, Todofy's core included;
[docs/backup-second-copies.md](../../docs/backup-second-copies.md)); Mail Hero's keeps only its newest seven snapshots
there (rolling retention). Without the binding an app copies and reports nothing.
With the binding, `status()` also carries `second_copy_at_ms` (when the newest complete copy's manifest was created)
and `second_copy_backup_at_ms` (when the backup it holds completed) once a copy completed, and two app-only warnings:
`second_copy_failed` (metrics: the code of the last copy job that ended failed, while none completed after it:
`storage_error`, `caller_not_allowed`, `quota_exceeded`, `object_too_large`, `bad_request`, `key_invalid`,
`copy_conflict`, `part_missing`, `part_mismatch`, `manifest_missing`, `manifest_invalid` or `too_many_objects`; or what
an app that fetches its copy back on a new account waits for, `caller_not_allowed`, `storage_not_connected`,
`storage_restoring`, `list_failed` or `storage_error`) and
`second_copy_stale` (`age_seconds`, `has_copy`: the backup the newest complete copy holds completed more than the
app's `backup_stale` bound ago, three days, Mail Hero's 36 hours; or there is none that long after the copy found its
binding); the TypeScript apps also `second_copy_missing` (`copy_missing`: the files of the last complete copy that a
copy job's first step found gone from the namespace or changed in size, until a later check finds none). Mail Hero has
one more, `second_copy_retention_held` (`lineage_changed` or `lineage_unchecked`, and
`days_left`): its rolling retention holds snapshots of another lineage (a new account, or a coordinator that lost its
state) for 60 days before retiring them. Without the binding nothing is reported. The two counters and every warning
above but Mail Hero's `second_copy_retention_held` come from the package's `copyOps`; only the stale bound is the app's.
Tasks, Personal MCP, Mailsort, Watch, Money and the links app take them through `copySignals`, which gives each warning as an
ops-v1 signal of the app's own WARNING; Mail Hero and Todofy map `copyOps`' warnings to their signals themselves (Home,
not one of these apps, maps them the same way to its own conditions, source `dashboard`). Each reads only its object's
copy state (the key-value key `second_copy`, Mail Hero's also `second_copy_newest` and `second_copy_retention`;
Todofy's the SQLite row `second_copy_state`) and the backup
state the status already reads, no D1 and no R2; the links app's `status()` makes one more call to its backup object,
which reads `state.json` once, and only with the binding. The copy runs from the app's own Alarm, never while a backup job or a restore runs, and never
through an operation; a restore never reads it.

## Fleet, Newsletter and Codex gateway

`fleet/worker/src/ops.ts` exports `Ops` (bound by Home to `FLEET`) and `VpsOps`, which Home binds once per VPS app with
props `{ app }` (`NEWSLETTER`, `CODEX_GATEWAY`; generated from the app.toml files, and refused for an app outside the
generated `STATUS_APPS`). Each reads FleetState's latest signed host observation; none controls a VPS or accepts a guard.
Every VPS app's status carries its own labelled workloads' `workload_unready`, `workload_job_failed` and
`workload_image_pull_failed` with counters
`workloads`, `workloads_unready`, `jobs_failed` (Newsletter's and the gateway's main Deployment are judged by their
process evidence instead); Fleet's own status carries the remaining workloads' (other apps', private and unlabelled).
Replaying the same receipt never refreshes its receive time. Stale business counters are omitted and unavailable
counts remain unknown.

The embedded `platform.runtime.v1` message keeps desired and verified physical release identities separate.
A recent receipt or healthy process does not prove model execution, a Notion write or email delivery.
The gateway's `/healthz` adds `login_state` from its own recent calls; the status daemon reports `invalid` as a degraded
process, which Fleet shows as `codex_login_invalid` (warning) rather than `codex_gateway_unavailable`.
Fleet reports heartbeat and available capacity counters; Newsletter adds fresh queue/in-flight/unknown counts.
`last_backup_at` remains null unless an actual backup observation exists.

Newsletter unknown records warn only for delivery/packet/Notion side effects. Interrupted activities alone remain
informational. `unknown_revision` keys dismissal, so reducing a count does not reopen an incident. Delivery is
independently overdue once 09:30 America/Los_Angeles passes with no accepted delivery on that calendar day (before
09:30, on the previous day), or 2.5 hours while the latest send is unknown;
a rejected latest send reports `newsletter_delivery_rejected`. These observations never authorize an uncertain retry.

## Traces

Sources: `traces/worker/src/ops.ts`, `ops-status.ts` and `backup.ts`. `status()` reports whether an export can be verified
(`ingest_not_configured`), whether exports still arrive (`ingest_silent`), whether closed days reach the archive
(`archive_late`), an unfinished restore (`maintenance_mode`, and `modes.maintenance`) and the daily backup and its second
copy, from one call of the `TracesState` object. An object that does not answer fails the call, which Home reads as an
unreachable app. Counters are the requests and failed requests of the last day, the archived days, the backup's and the
second copy's (§3l); no capabilities yet. `setGuard` is refused with `invalid_input`. Home binds the entrypoint as
`TRACES_OPS`. No request's name or ID leaves through it.

## Model Router

`model-router/worker/src/ops.ts` reads today's indexed request counts, running requests older than 15 minutes in a
bounded two-day window, and RouterEngine backup and restore drill facts. Counters are `requests_today`,
`succeeded_today`, `failed_today`, `interrupted` (the still-running count), known `backup_age_seconds`,
`restore_drill_age_hours` once a drill passed (model-router/docs/backup.md 恢复演练) and Router's own
`anthropic_estimated_month_usd`, `openai_estimated_month_usd` and `gemini_estimated_month_usd`
(model-router/docs/design.md "Anthropic estimate" and "Ops signals"), and the model budget premise
checks `budget_calls_over_bound_month` and `budget_batches_over_reservation_month` (D1 `budget_breaches`, at most a
row per caller and kind; contracts/model-budget-v1 README "Premises"), left out when that read fails. The capability is
`op_catalog`. Shed is refused and normal returns normal. During maintenance the Router reports `down` and a critical
`maintenance_mode` signal alongside the other observations. A caller pause alone leaves health unchanged.

Operation runs: `runOp` reads its input strictly in the Worker, then RouterEngine records the run in `op_runs` (its own
SQLite, beside the daily backup's cursor; not D1, never in a backup, kept as it is by a restore into a new D1 and body
bucket) and answers it; `getOpRun` reads that ledger only. Neither makes a D1 statement. A started run is kept 30 days
after it started and a refused one a day (both pruned on the next new run), at most 1,000 of each.
`model-router/app.toml` declares `backup_now` as `ops-catalog.ts`'s `OPERATION_TABLE` holds it (T1, idempotent, no
target or until, once a UTC day, any caller); `worker/test/ops-catalog.test.ts` compares the two. `backup_now` copies the
request log with the daily backup's own bounded steps (`backup.ts`) under `manual/<start>/`, run from RouterEngine's
Alarm before a due daily job, which continues after it; inference goes on. The run's row holds the
job's cursor, so the run and its job are one record. A successful copy is the last complete backup Ops reports; then
every other `manual/` copy is deleted in bounded steps (only the newest complete one stays, `daily/` is never touched),
and the daily prune deletes it once it started on a day before the oldest daily copy kept. Refusals, in this order: `invalid_argument` (a target or
until), `maintenance` (the restore runbook keeps maintenance on), `daily_cap` (a run already started this UTC day, a
failed one included), `busy` (a backup_now job runs, or a daily job advanced within 15 minutes: one whose Alarm retries
ended is not running), `recent_backup` (a complete backup within `RECENT_BACKUP_MS`, 20 hours). A run is `queued` until
the Alarm's first step, `running` until the copy ends, then `succeeded` (counters `requests`, `bodies`, `body_bytes`)
or `failed` after five failed steps in a row, a minute apart (the run's row holds the next attempt's time, and an
earlier Alarm takes no step; a step's own code, e.g. `backup_retained_body_missing`, else `storage_error`). There is
no automatic-backup switch to honour: the daily copy always runs.

`model-router/app.toml` declares `pause_background_callers` too (T2, expires within 24 hours, no target, no daily limit,
any caller). Until its `until` (§1) every new call of a non-interactive caller (`BACKGROUND_CALLERS`: the `mailsort`,
`todofy` bindings and the Newsletter credential) is answered `UNAVAILABLE` with reason
`MODEL_MAINTENANCE` and a `Retry-After` header at the pause's end (no RetryInfo in the body); the owner's console, calls
already running and the closing of a conversation go on. Each caller retries in its own way, with no inference IDL
change: mailsort reads the reason and defers its whole pass, spending no mail's attempts, 5 minutes doubling to an hour
(it does not read the header), so it resumes within an hour of the end. Todofy's client keeps only the code, so Todofy
retries each mail on its own backoff, up to 256 minutes inside its 12-attempt, 7-day window, and a 24-hour pause fails
no mail; its mail can resume up to that backoff after the end, mail waiting more than six hours raises `attention`, and
each refused attempt's token reservation is charged to the day's Gemini budget (`gemini_budget_80`, `gemini_budget_95`,
at worst `LLM_BUDGET_EXHAUSTED` until the next UTC day). Newsletter's editor fails that edit as unavailable.
`expected_signals` names only Model Router's or Home's signals, so Home's rules explain these. The pause is one row of
RouterEngine SQLite (`ops_pause`) beside the ledger: no D1 statement, never in a backup. The engine checks it for the
calls it handles. The private app's stateless route is not held: it reaches no Durable Object, and reading the pause
there would add an engine request per isolate every half minute while the private app's pump runs, which paces itself
by Home's usage instead. Refusals: `invalid_argument` (a target,
or no until), `until_too_far` (more than 24 hours ahead), `maintenance` (an end too). `status()` reports `op_paused`
(info, `seconds_left`, `since`), and health now counts only warning and critical signals.

## Money

Sources: `money/worker/src/ops.ts`, `ops-status.ts` and `backup.ts`. `status()` reports whether an owner request can be
verified (`access_not_configured`), whether the daily hand-over of the ledger still arrives (`ledger_stale`), an
unfinished restore (`maintenance_mode`, and `modes.maintenance`) and the daily backup and its second copy, from one call
of the `MoneyState` object. An object that does not answer fails the call, which Home reads as an unreachable app.
Counters are the backup's (`backup_age_seconds`) and the second copy's (§3l); no capabilities yet. `setGuard` is refused
with `invalid_input`: only the backup runs in the background. Home binds the entrypoint as `MONEY`. No amount, merchant,
account or count leaves the app.

## Checks and compatibility

`//proto:check` checks shared codec/Schema/fixture behavior. Producer and Home `:check` roots include their own
golden, runtime, query-bound and CPU checks. CI follows those declared dependencies. Legacy schemas and fixtures
remain frozen; new current fixtures are reviewed with their producers and consumers. Baseline compatibility uses
`bazel run //proto:breaking -- BASE`, including retirement and wire-profile rules.
