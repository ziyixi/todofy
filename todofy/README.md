# Todofy

Todofy receives Mail Hero events, summarizes mail through Model Router, and supplies Tasks' Mail page, daily reports
and recommendations. It keeps the mail ledger and summaries; Tasks alone converts a mail into a task.

```sh
bazel test //todofy:check
bazel build //todofy
```

The TypeScript gateway owns host routing, Access/CSRF, machine credentials, static UI and cron. The private TypeScript
Worker hosts `TodofyCore`, the single D1 writer and scheduler. Daily backups go to its private R2 bucket. See the
[architecture diagram](architecture-diagram.md) and [gateway contract](docs/gateway-contract.md).

## Use

- Owner UI: the configured `PUBLIC_HOST`, protected by Access. It is the 日报 tab of the 邮件 suite: `/digest` is one
  board of 30 days' mail, the delay and tokens of its summaries and the latest report. The mail is counted as on
  `/events`, by the browser's days with today, and a day opens there; delay and tokens are those of finished UTC days,
  and a day of them opens its charts. The report and recommendations are checked separately when read, and both can be
  made again there; the recommendation shown and made is the ten the Newsletter reads. After 26 hours the report shows
  its generation date, a warning and a button to start a new report. The events list moves its rolling range forward
  on a new local day, preserving any dates chosen by hand.
- Mail Hero: `POST /hooks/mail` on a configured hooks host, with its existing Bearer credential.
- Newsletter: summary/recommendation endpoints on the hooks host, with Basic authentication; with the same
  credential, the hooks host relays its edition headlines and its reads of the owner's feedback and dated tasks to
  Personal MCP, and its archive copies to a private application.
- Tasks, Personal MCP, Mail Hero and Mailsort: the private [Mail entrypoint](docs/mail-api.md), each with the access
  its binding declares.

The owner selects mail and report models separately in settings. Changes apply to future calls; completed mail stays
frozen. Provider keys belong only to Model Router. The existing daily token budget keeps its physical legacy name,
`GEMINI_DAILY_TOKEN_BUDGET`; changing models does not reset usage. Automatic summaries spend at most 80% of it each UTC
day, so on-demand reports keep the rest; a summary reads at most the first 48 KiB of a body and says so. Mail the
budget deferred waits behind newer mail, and the owner UI says how many wait for the next UTC day. A link in a summary is written as its host (`[链接: host]`).

Mail progresses from pending to summarizing to complete. Failed summaries expose retry/dismiss actions in the owner
UI. Completed summaries remain until the owner deletes them; the event ledger remains for deduplication. Task
conversion, categories, Plan, Focus and GTD belong to Tasks.

## Operations

`TODOFY_PROCESSING_PAUSED` accepts mail while deferring summaries. `TODOFY_MAINTENANCE_MODE` refuses ingestion and owner
writes and stops ledger work. Both are explicit production variables applied through the existing deploy wrapper.
Do not bypass it with a bare Wrangler deploy.

Home may run `retry_stuck_events` (ops.catalog.v1, declared in `app.toml`): one more summary attempt for at most ten
mails whose automatic retries stopped after a model failure, within a model spend cap per run, when no due mail
waits. A failed attempt leaves the mail where it was. A run spends from the day's Gemini token budget only until the
day has used half of it, so the rest stays for new mail. Home may also run `pause_processing` (T2): summaries wait
until the run's `until` (at most 24 hours ahead, always given) as under `TODOFY_PROCESSING_PAUSED`, while mail is
still taken over and stored; an `until` at or before now ends it at once. The hold lives in the core object's own
SQLite, adds to the switch and never lifts it; the status reports it as `op_paused`. See the
[adapter reference](../contracts/ops-v1/IMPLEMENTATION.md) (sections 1 and 3).

A daily backup (the declared job `todofy-backup`) copies D1 and is kept for six weeks; the newest also goes to Dropbox
through Storage's `BackupObjects`. An empty ledger restores itself from that backup. New mail waits for recovery.
Replacing a damaged database that still has rows needs an explicit decision. See
[setup and recovery](docs/cloudflare-setup.md). Tasks has its own backups.

Each day's stored summary, with that day's recommendation, is also copied into the owner's notes: one document per UTC
day in Todofy's own archive notebook, through the notes application's `ArchiveDocument` on the core's `NOTES_ARCHIVE`
binding (worker/src/runtime/notes-archive.ts). The alarm loop looks at most every 30 minutes and sends only a changed
copy. It waits up to 110 s for the answer, because a write there may take that long; a mail that comes meanwhile is
summarized after it. Failures back off and lose no report, newsletter or mail. Without the binding nothing is sent.

CI selects actual dependencies and publishes the tested core/gateway/UI archive. The core deploys before the gateway;
Tasks deploys afterwards. Require matching main publication and Personal cloud reconcile. See
[CI/CD](docs/ci-cd.md), [developer notes](docs/dev-notes.md) and [verification](docs/verification.md).

`worker/src/core/` contains pure rules; `worker/src/runtime/` contains the DO, SQL, scheduling and model bridge.
`gateway/` and `web/` own transport and UI; `migrations/`, `tools/`, `deploy/` and `docs/` hold schema, operations and
runbooks.
