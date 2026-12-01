# Handoff

Updated 2026-12-02 UTC. Read [AGENTS](AGENTS.md), then the target application's README/rules.
Documentation entrypoints are in [docs/README](docs/README.md).

## Current work

- Private application work, operating limits, and owner follow-ups are recorded only in [private/HANDOFF.md](private/HANDOFF.md).
- Storage owner console (live since `71f87df7`): while applications are idle, owner may disconnect and reconnect Dropbox in the Storage console so the space tile populates (no Dropbox App Console change needed), then run 扫描对象 to count each namespace's objects.
- Newsletter retrieval follow-ups on branch `claude/newsletter-followups` (based on `07dbfab7`, not yet merged): holds mapped node items rather than whole spans to per-attempt budgets; adds `Run.must_know_candidates` (`搜集标为必知`) and notes when the Wikipedia reference page is read early; keeps Law and crime and International relations in the reference; reads Nature and Nature Machine Intelligence via Crossref by ISSN (papers with abstracts only, [sources](newsletter/docs/content-config.md#研究员订阅源)). Main publication ships the Newsletter image under the drain contract, console Worker, and unchanged todofy Worker before publishing the two content-config registry entries. Verify on the first natural run after landing.
- Private source in public CI: `Private Bazel` streams build/test logs directly, shares single-pass planned target lists across shards via artifact, and caches non-secret Bazel repository/action state on `main` while keeping release/infra credentials isolated in protected workflows. Scheduled reconcile compares live private sources against the pinned gitlink (or its newest settled release).

Branch stack `claude/ops-00-edge-auth` … `claude/ops-21-ui` (rebased onto main and pushed
on 2026-12-02) builds the operations automation: each branch is one release and lands strictly in sequence.
`claude/ops-00-edge-auth` adds two opt-in Access policy options to `packages/edge-auth` (`audienceMatch: 'exact'` and
`serviceTokens`); every existing adapter keeps its behaviour. Tests: `//packages/edge-auth:check`.
`claude/ops-01-digest` stops Home's daily digest task in Tasks: Home drops its `TASK_INBOX` binding, the
`ops-digest` flow and the 运维摘要 card, keeps building the digest's items for the attention strip, the views and the
personal MCP, and serves the retired task fields neutrally (the proto is unchanged; Tasks is unchanged). Tests:
`//dashboard:check`, `//.github/scripts:check`, `//contracts:check` and `//mail-hero:check` pass (its
`native-backup-runner-runtime_test` only when rerun alone, after a loopback reset under parallel load), as does
`//tasks:check` on main's own fix of that clock-dependent test (`2a25db1a`).
Follow-ups: a later release makes comment-only edits where the daily task is still described (`ops_view.proto`,
`home_view.proto`, `attention.proto`, Mail Hero's `settings.proto`, `proto/tools/gen_wire_ts.py`,
`tasks/worker/src/inbox.ts`), and Tasks retires its `home` source once Home runs without the binding.
`claude/ops-02-infra-a` declares Personal MCP's two operations connections (whole-host Access applications on
`mcp-ops` and `mcp-owner` with Managed OAuth admitting only Claude's callback; the agent's connection also admits its
own service token, handed off encrypted like the inference token) and Home's and Storage's backup buckets ahead of
their bindings. Tests: `//infra:check`, `//.github/scripts:check`, `//tools/cloud-bootstrap:check`,
`//tools/cloud-config:check` (the handoff test runs on Linux CI only under Bazel; it passed locally outside Bazel).
After it lands it needs an owner-confirmed Infra apply; then record the new identities with the existing exporter
(the generator accepts the two new audiences until Personal MCP's multi-audience release takes them and drops that
allowance). `config/account-resources.toml` registers both buckets until the Home and Storage releases that bind them
each remove their entry.
`claude/ops-03-mailhero-op` adds `proto/ops/catalog/v1` (idempotent operation runs on an app's `Ops` entrypoint,
capability `op_catalog`) and Mail Hero's first operation `backup_now`, a manual native snapshot kept apart from the
scheduled rotation, and prunes Mail Hero's native backup request ledger to a 30-day window. Tests: `//mail-hero:check`,
`//proto:check`, `//contracts:check`, `//.github/scripts:audit_test` (the new proto package is in the repository
audits); it lands after the earlier branches of the stack, rebased with a green branch CI, and
nothing calls it until Home's catalog registration (a later branch). `backup_now` is refused while the deployment switch
keeps automatic backups off and leaves the daily schedule where it was; its last commit, `docs(rules): …` (the ops-v1
contract text), needs the owner's approval before landing, as do three choices: only the newest manual snapshot is
kept, a failed run counts toward the once-a-day limit, and `getOpRun` rejects with `not_found`, which is not an ops.v1
`ErrorCode`, so Home's catalog client must accept it.
`claude/ops-04-home-backup` (on `claude/ops-03-mailhero-op`) binds `home-backups` as `HOME_BACKUPS` and gives
HomeState its first Alarm: a daily backup of every table in Personal MCP's format, Home's own
`backup_stale`/`backup_failed` conditions, and `GetBackupStatus`/`RestoreBackup` into an empty store only
([backup](dashboard/docs/backup.md)). Rebased onto the infra branch, whose apply creates the bucket, it dropped
`home-backups` from `config/account-resources.toml` and the infra test's ahead-of-binding set, kept that branch's
registry line and regenerated the inventory; `//dashboard:check`, `//proto:check` and `//.github/scripts:check` pass.
It lands after `claude/ops-02-infra-a` and `claude/ops-03-mailhero-op` and releases only once that apply has created
the bucket (a deploy without it fails); after the release, check that `GET /api/v1/backupStatus` answers `job: ok`
soon after the first tick, with that backup's `manifest.json` and `latest.json` in the bucket, and that the next
configuration check on the Cloudflare page reports no `config_drift`.
`claude/ops-05-home-items` (on `claude/ops-04-home-backup`) adds HomeState's incident inbox, `ops_items` and
`ops_audit` ([design §11](dashboard/docs/design.md)): items projected from the digest's conditions in every tick, the
state machine, the audit, the Alarm's 180-day retention and a pure brief builder, with no new API yet; the backup
schema becomes version 2, a restore skips 10,000 item numbers, and the bundle budget rises to 165 KiB. Tests:
`//dashboard:check` passes, with a golden test that pins `readHome` and its attention occurrences byte for byte.
After review, the inbox shares the strip's recovery rule, `verified` waits for recovery, a failed verification voids
its approval, runtime plans act on their item's app and agent text refuses invisible characters. Open: the owner
confirms the 165 KiB budget; after the release, the Worker log shows no `{"event":"items","outcome":"exception"}`
after the first tick.
`claude/ops-16-storage-backup` (on `claude/ops-05-home-items`) binds `storage-backups` as `STORAGE_BACKUPS`:
StorageState backs itself up daily in Personal MCP's format, without the Dropbox connection, a pending authorization or
the cursor-signing key, and restores into an empty store only ([backup](storage/docs/backup.md)); one Alarm runs the
backup, a restore and the object scan, one job per invocation. It adds the quota (500 GB unless the owner lowers it;
tier-B writes refused with `QUOTA_EXCEEDED` at the limit, tier A writing on; running totals per write, reconciled by each
scan) and the `Ops` entrypoint (ops-v1 status and the ops.catalog.v1 operation `scan_sizes`), which nothing binds until
Home's catalog registration. Tests: `//storage:check`, `//proto:check`, `//contracts:check`, `//dashboard:check`,
`//.github/scripts:check`, `//infra:check`. Rebased onto `claude/ops-05-home-items`, its copy of the ops.catalog.v1
proto commit dropped out, and as for Home's backup it removed `storage-backups` from `config/account-resources.toml`
and the infra test's ahead-of-binding set (now empty), kept one `storage-backups` registry line, labelled the bucket
`storage (STORAGE_BACKUPS)` in `infra/storage.tf` and regenerated the inventory. It releases only once the infra
branch's apply has created the bucket (a deploy without it fails).
Its last commit, `docs(rules): …` (the ops-v1 and storage-objects-v1 contract text, including new contract text:
Storage's `scan_sizes` row in the ops.catalog.v1 operation table), needs the owner's approval. It builds on the rules
commit of `claude/ops-03-mailhero-op` (the shared `capabilities` line with its `op_catalog` explanation, and that
operation table): dropping that commit means reworking this one and the rules commit of `claude/ops-16b-storage-cleanup`.
`claude/ops-16b-storage-cleanup` (on `claude/ops-16-storage-backup`) adds the manifest cleanup: an owning app publishes a
deletion manifest in its namespace, and the ops.catalog.v1 operations `cleanup_by_manifest` and `restore_trash` (T2,
refused unless `via` is `owner_home`) move its entries into the namespace's trash after checking every considered root
and entry, keep them 14 days (restorable until then) and only then delete them at exactly their trashed revision, while
the owner has switched cleanup on for that namespace in the console (off by default; switching it off pauses a pending
purge, and the batch waits in the trash); never by age. Storage does not check the design's condition that the latest
restore verification is green: Home's rules must check it before approving `cleanup_by_manifest`, unless the owner
confirms dropping it. It also adds the `BackupObjects` entrypoint (create-only writes, stat and list into the namespace
an allowlist pairs with the caller's binding props, counted in the quota; no delete), which nothing binds yet: the
branch that adds its first caller sets `BACKUP_OBJECT_CALLERS` and pins that binding's props in
`.github/scripts/test_wrangler_configs.py`, as for `TaskInbox` and `Inference`. Tests: `//storage:check` (its CPU test
included), `//proto:check`, `//contracts:check`, `//dashboard:check`, `//.github/scripts:check`, `//infra:check`.
Its last commit, `docs(rules): …` (Storage's README, AGENTS and the root AGENTS line no longer say Storage never
deletes; Storage's row of the ops-v1 operation table and its implementation notes add the two cleanup operations),
needs the owner's approval. That commit holds the README's only description of the manifest cleanup, which the
feature commit's README already refers to, so it cannot be reverted without the feature commit.

`claude/ops-06p-private-pin` (on `claude/ops-16b-storage-cleanup`) only moves the `private` gitlink to the private
submodule's ops agent inputs (draft; Home parses their compiled form in a later branch of this stack). Release: the
private commit reaches the private `main` first, then this gitlink names that commit. Tests: `@private//:check`.

`claude/ops-06a-op-catalog` (on `claude/ops-06p-private-pin`) adds the operation catalog as declarations and plumbing
only: a closed `app.toml` `[[operations]]` table ([service catalog](docs/service-catalog.md#operations): id, Chinese
title and description, `run_op` or `set_guard`, tier T1/T2, undo, timed bound, target kind, the app's own daily limit,
accepted callers, per-run cost caps (a T1 operation always states its model spend), expected signals), generated
into Home's registry (`REGISTRY.operations`, not served by GetRegistry) and checked by the catalog and by Home's
registry check. ops-v1's guard becomes the operation
`shed` of Mail Hero, Todofy and Watch; Mail Hero declares `backup_now`, Storage `scan_sizes`, `cleanup_by_manifest`
and `restore_trash` (its status stays `none`, so Home reaches them only once a later release binds it). Each app's
own test (`operations_test`) holds the declaration equal to an operation table its code now reads (behaviour
unchanged; `smol-toml` is a new test-only dependency of both). Home's `op-catalog-client.ts` (runOp and getOpRun,
`not_found` kept) has no caller yet: the tick's outbound calls are unchanged. The next branch adds the guardrails
that call it, declares Home's own operations and compares the private policy's operations with the registry.
ops.catalog.v1's `OpRun.state` (published by `claude/ops-03-mailhero-op`) keeps its open list, but Home's client keeps
a newer state only when it is a code and answers free text there with `invalid_output`. Storage's quota
(from `claude/ops-16-storage-backup`) records its last successful reconcile, so a scan of a store without namespaces
clears `scan_stale` too.
Tests: `//tools/service-catalog:check`, `//dashboard:check` (bundle 160.3 of 165 KiB gzip), `//mail-hero:check`,
`//storage:check`, `//proto:check`, `//contracts:check`, `//.github/scripts:check` and the generator checks. It
releases Home, Mail Hero, Storage, Todofy and Watch (Todofy's and Watch's manifests only). Its last commit,
`docs(rules): …` (the ops-v1 contract's operation runs say what `app.toml` declares and what Home's client calls;
`docs/architecture.md` adds the declared operations to the catalog's inventory), needs the owner's approval.

`claude/ops-06-home-guardrails` (on `claude/ops-06a-op-catalog`) builds Home's server-side guardrails for the ops agent,
one slice after another; this paragraph grows with each. The policy: Home reads the ops agent's compiled policy
(`OPS_POLICY`, [design §13](dashboard/docs/design.md#13-ops-policy)) as the optional Worker secrets `OPS_POLICY_00` to
`OPS_POLICY_14`: Cloudflare caps each variable at 5 KB, so the release writes the text in parts of at most 4 KiB,
always all fifteen (the unused ones a single space), and Home's secrets-file writers refuse any value over 5 KB before
wrangler. `worker/src/ops-policy.ts`
accepts only the private generator's exact serialization with a matching SHA-256, closed shapes with generic bounds,
and a policy that agrees with the registry: a declared operation has the app's tier, undo and timed bound, `shed` is
the guard, an undeclared one is marked `planned`. Without a valid policy the agent mode is off, the owner's command
switch read-only, the inbox deletes, records and approves nothing, and Home keeps its own critical
`ops_policy_invalid` item open; a draft caps the agent at read-only and decides approvals only on Home's self-test
items (`dashboard`/`ops_selftest`, from a later slice). The inbox's retention, attempt window, shelving bound and
per-rule harmless validity, and the brief's thresholds, speak lists and security class (by the item's rules, the name
pattern only where none covers it; every item without a valid policy) come from the policy; the public constants are gone. A harmless verdict must cite
the rule Home itself finds for the item (`applicableRule`: the first whose conditions hold on its metrics and whose
explaining codes, if any, include an open item of its source). The inbox also projects the strip's
observed reasons; `readHome`'s golden test is unchanged. The Home release compiles the policy with the private
catalogue action from the same checked revision and checks it with Home's bundled parser before the deploy
(`deploy/ops-policy.mjs`), and the private check's plan job runs that check as the pull request gate. It needs the
private commits on `claude/ops-p1-rules` that mark the undeclared operations `planned`, add `ops_policy_invalid` with
its rule, describe the delivery in parts and make the policy's documents and generator inputs of the private
release graph (so a policy change alone publishes Home): `claude/ops-06p-private-pin` moves to that branch's tip
before this branch's CI can pass (a policy without the marks is refused).
The guardrails ([design §14](dashboard/docs/design.md#14-guardrails), `worker/src/guardrails/`) are the write paths of
`/ops` and `/ops-owner` on the inbox, each one SQLite transaction with its audit row, judged from the policy, the rule
Home finds for the item and HomeState's own tables, never from a call's arguments: the round's lease in the policy's
local windows (DST-safe, single holder, server-random token stored hashed), agent missing by missed slots, the fix
runs' item locks and CI-failure count, the rule's T1 operation on the item's own object or its T2 proposal, runtime
plan options only as the rule names them (Home's own operations for any app's item through the rule, so the machine's
`target_mismatch` stays), attempts per item and rule across a close and a reopen, the agent's and the owner's caps,
the opposite-operation block, server-made plan ids and fingerprints over the item's condition and a code change's
declared files (one that touches a guarded path is approved only on Home, and a fix run gets the files with its plan),
one-time decision tokens from the owner's item read, approval only once the proposing round is past its lease
maximum while no round holds the lease (a fix run's plan: past its lock's end), Home-only
requests answered with Home's path, request ids, tightening-only commands, switches only down through a connection
(up waits for the passkey of a later release) and the policy's automatic read-only triggers. HomeState creates their tables (backup schema 3,
the tokens left out of the backup), projects their items (`ops_out_of_window`, `ops_cap_exhausted`, `agent_missing`)
and prunes them; nothing calls the write paths until `OpsAgentApi`, which adds most of the facade to the bundle. The
inbox's audit now records a verification only for a taken `verified` or `verify_failed`.
The operation queue ([design §15](dashboard/docs/design.md#15-operation-queue), `worker/src/op-queue.ts`) runs the
runs and undos the guardrails accept from HomeState's Alarm, never from the tick: an app's operation over
ops.catalog.v1 (runOp with Home's run id, getOpRun on later Alarms with a growing interval and a bound, a lost answer
sent again with the same input only when the app has no such run), the guard's shed as the app's override through
setGuard (and its undo), and Home's own operations, which `dashboard/app.toml` now declares (method `home`:
`refresh`, `canary_run`, `website_sync`, `switch_quota_plan`; `worker/test/home-operations.test.ts` holds them equal
to `HOME_OPERATIONS`). Each ended run writes `run_result` to the audit, its counters and times to the ledger, and its
expected signals' time on the item; the agent's item view lists the item's runs with their verification, which waits
until Home read the item's condition again after the run (`verify_pending` before). One Alarm makes at most
`queueOutboundPerAlarm()` calls, runs the queue only when no backup step is due and no restore is unfinished, and arms
itself for the earliest due; a restore ends unfinished runs `lost`. An agent's run not sent yet is refused once the
agent may not act or the policy no longer offers its operation. Undo through a connection runs only for a shed so
far. The workerd suite drives the queue through HomeState's probe (`test/stubs/home-queue-probe.js`) and measures an
Alarm with a full queue.
The entrypoints ([design §16](dashboard/docs/design.md#16-ops-entrypoints), `proto/dashboard/ops/v1`) are the
guardrails' first caller. `OpsAgentApi` serves the `/ops` tools (role `agent`) and the `/ops-owner` tools (role
`owner`), taking the role only from its binding's props and refusing any other role, method or field; HomeState answers
through the guardrails (`worker/src/ops-calls.ts`) and checks every answer against its schema. `readItem` gives each
connection its own view, and `readBrief` is the brief with its read times, health and headline (no usage forecast yet,
stale backups counted, the reserved apps' reports), within 16 KiB. The fix runs' tools answer `not_yet_available`.
`OpsReportApi` takes a reserved private app's report (the policy's new `reserved_apps`), with the app's name only from
its binding's props. `resetSelftest` (the agent's within its round's lease, the owner's with a replayable request id)
creates or resets Home's synthetic self-test item, whose synthetic rules and no-op operations let the connections'
tests reach every write path while the policy is a draft and the agent read-only; nothing else is writable then, a fix
run never takes it, its runs count towards no cap of the policy, and the brief, overview and list leave it out. CI
holds that only Personal MCP binds `OpsAgentApi` (once per role, role `agent` or `owner`), that nothing here binds
`OpsReportApi`, and that only Home binds HomeState or an app's `Ops` entrypoint (`.github/scripts/ops_bindings.py`,
from `test_wrangler_configs.py`); the private check's plan job runs the same module over the pinned private Workers'
configs, which may bind only their own report, and logs only whether the rule holds.
A security review of the branch then fixed, each with a regression test: every `/ops-owner` decision on a security
item answers Home's path; a code change scoped to a directory on the way to a guarded entry's fixed start is Home's; a
switch lowered without a valid policy and with nothing stored is stored only at `off`; the newest round and the newest
normal one outlive the audit retention, so agent missing stays; a plan naming its `t2_proposal` rule's operation is
that rule's proposal whatever write carries it (the rule's hours, attempts and round cap); only a harmless rule may
have explaining codes; plan texts and relayed notes refuse default-ignorable code points, the blank Braille pattern,
every space but U+0020 and text without a letter or digit; the brief shows the last round only as `ok`, `expired` or
`failed`, lists only successful writes (refusals counted by code, `Activity.refused`), and a refused run or command
records a catalog operation or `op_unknown`; the unread-brief reason is `brief_unread_long`; a fix run's report is
taken with the lock of the item's last handout after it ended, every handout of the day takes one of its merges unless
it gave the item back, and an approval whose handouts twice ended without a report returns to the owner
(`reports_missing`).
Tests: `//dashboard:check` (bundle 219.8 KiB gzip; the budget rises to 225 KiB, for the owner to confirm),
`//.github/scripts:check`, `//tools/service-catalog:check`, `//proto:check`, `//contracts:check`, the generator
checks and `@private//ops:check`.

In all, `claude/ops-06-home-guardrails` gives Home the ops policy, the guardrails, the operation queue and their
entrypoints, and nothing calls `OpsAgentApi` until Personal MCP's ops tools (PR08) bind it; `OpsReportApi` waits for a
private app's own binding, and before one binds it the brief's private numbers name their app and report time (or
leave out a report older than its reporting period) and Home opens the missed-report item. Before this branch's CI and
release can pass, `claude/ops-06p-private-pin` must point at the private `claude/ops-p1-final` tip (its policy has the
`planned` marks, Home's declared operations, `reserved_apps` and the speak reason `brief_unread_long`); every Home release then compiles the policy and
checks it with Home's bundled parser before the deploy, and the pull request gate runs the same check. For the owner:
the bundle budget (225 KiB), the policy's new `reserved_apps` (the only apps `OpsReportApi` accepts), the self-test
item's writes passing while the agent mode or the command switch is `read_only` (never at `off`; only its synthetic
rules and no-op operations), and the branch's last commit, `docs(rules): …` (`docs/architecture.md`: Home forwards the
catalog's operations through the apps' Ops entrypoints, which still perform them, and keeps no business content;
`contracts/ops-v1/README.md`: the T1 conditions stay, with the bounded wait a run may declare, as `backup_now`'s write
lease does, and a T2 operation needs the owner's approval).

`claude/ops-09b-app-ops` (on `claude/ops-06-home-guardrails`) gives nine more apps' `Ops` entrypoints ops.catalog.v1
(`runOp`, `getOpRun`; capability `op_catalog` in every status) and declares their run operations in each `app.toml`,
pinned by the app's own `operations_test`, which the catalog's test reads. Home runs them only as runs its guardrails
accept, and they accept one only when Home's operations policy offers it; Home's model of the entrypoints (the `env.ts`
binding types, `CALLED_METHODS`, the contract test's services) now has `OpCatalogService` for all of them. Six apps gain
`backup_now` (T1, idempotent, no target or until, once a UTC day, a failed run included): the app's own scheduled backup
job, run at once or from its next alarm step and marked manual; only the newest manual backup is kept beside the
scheduled rotation, which it never moves; a complete one is the app's last backup, so `backup_stale` clears (and
`backup_failed` where the app has it); and it is refused while a backup job runs and within 20 hours of a complete
backup. Tasks writes it under `manual/<job start>/`, which `latest.json` then names (the restore tool takes `--backup
manual/<job start>`), and nothing pauses; the links app runs the daily job's own bounded steps from `LinksBackup`'s
Alarm (manifest metadata `trigger: manual`), and nothing pauses; Personal MCP keeps its run ledger in a store table the
daily backup holds, so its backup schema becomes version 2 (an earlier release refuses a version 2 backup), nothing
pauses, and while a restore is unfinished `runOp`/`getOpRun` answer `unavailable`; Watch queues the job for its next
alarm step, and while it copies the scheduler and every owner and WatchApi write wait (`BACKUP_RUNNING`), usually
seconds (ledger `op_runs`, schema 7, in the backup); Model Router copies the request log and the retained bodies under
`manual/<start>/` while inference goes on and a daily copy that comes due waits, and it is refused in maintenance;
mailsort's pipeline waits while the copy runs, as during the daily job (no Gmail sync, model request or label write, at
most 30 minutes; owner edits go on; ledger `op_runs`, schema 13, in the backup). The newest manual backup of Watch,
mailsort, Personal MCP and the links app is kept beside their 30 scheduled ones until the next `backup_now` replaces it.
recall gains `archive_sync_now` (T1, idempotent, once a UTC day): RecallState brings its alarm forward so the archive's
next Dropbox pass begins at once, past recall's own failure backoff but never a wait Dropbox asked for; the run follows
the bounded passes until one writes every change, or fails with the first failing pass's code, and uploads wait while
each pass runs, as they always do (ledger `op_runs`, schema 7, in no backup; bundle budget 136 KiB gzip). Mail Hero
gains `retry_failed_deliveries` (T1, idempotent, at most 4 runs a UTC day): the owner's single retry (same event ID,
frozen payload and revision) of at most 20 failed deliveries on the default target whose last error a retry may fix (an
expired attempt window, an unknown result, or a transient or route-class code), within the owner's 30-day window;
structural, authentication and policy failures stay failed for the owner. It declares `pending_stale` as its expected
signal (a retried event keeps its creation time), refuses the deployment's hold (`force_send_paused`) apart from the
owner's (`send_paused`), and, as the owner's retry does, a 404, 405 or redirect in answer blocks the target's revision
until its automatic recheck; a run never starts on a revision's last automatic recheck. Todofy gains
`retry_stuck_events` (T1, idempotent, at most 3 runs a UTC day, a failed run included): one more summary attempt, in
alarm invocations no due mail needs, for at most ten real mails whose automatic retries stopped after a model failure,
the least recently written first; a failed or lost attempt puts the mail back in `failed_summary`. A run stops at its
model spend cap (Model Router's estimates), or once the day has used half of its Gemini token budget, so new mail keeps
the rest; nothing pauses. TodofyCore reads RunOpInput and writes OpRun with generated ops.catalog.v1 Python code and
keeps its ledger in its own SQLite `op_runs`, in no backup; under maintenance a new run is refused and an unfinished one
ends `failed`/`maintenance`. The service catalog accepts a Python `operations_test` (`test_*.py` in the app's
directory), and the shared OpsStatus fixtures report `op_catalog` for Todofy, Watch, recall, mailsort and the links app.
`smol-toml` becomes a test-only dependency of seven Workers; mailsort's bundle budget rises from 148 to 156 KiB gzip.
Release scope: `proto/tools/gen_py.py` now lists ops.catalog.v1 among the Python packages, and every proto_codegen
target declares the Python generator as a tool, so landing this branch republishes every Worker, the recall extension,
and the Newsletter, Platform and Codex gateway images (only the static website is left out); content changes only in the
nine apps' and Home's Workers, the Newsletter image (the proto wheel's new module) and the Platform and Codex gateway
images (two empty namespace `__init__.py` files). Tests: each app's `//<app>:check`, `//dashboard:check` (bundle 221.0
of 225 KiB gzip), `//tools/service-catalog:check`, `//.github/scripts:check`, `//contracts:check`, `//proto:check` and
the generator checks. For the owner: the release scope above, recall's and mailsort's bundle budgets, whether
`retry_failed_deliveries` may block the default target after a route answer as the owner's retry does, and the branch's
last commit, `docs(rules): …` (`contracts/ops-v1/README.md`: the capabilities sentence, the backup signals a manual
backup now counts in, the nine apps' rows of the operation runs table and the D1 bound of `runOp`; the backup lines of
the Tasks, links, Watch, mailsort and Model Router `AGENTS.md` and the Ops line of Mail Hero's).

`claude/ops-09b2-pause` (on `claude/ops-09b-app-ops`) adds the timed pause and mode operations, and the rule that a
deployment variable bounds them ([adapter reference §1](contracts/ops-v1/IMPLEMENTATION.md)): an operational switch from
a GitHub variable stays the deployment's hard bound, still required at every deploy, and an app acts on the stricter of
it and the runtime state an operation sets; nothing at runtime lifts or writes the variable. A pause always names an
`until` within its declared bound, the latest run replaces the pause in force, and a run whose `until` is at or before
the app's clock ends it early (counter `ended`); while it holds, the status carries the info signal `op_paused`
(`seconds_left`, `since`). The operations (all T2): Mail Hero `pause_sending` (24 h; consumer delivery waits as under
`FORCE_SEND_PAUSED`, mail is still received, parsed and archived), Todofy `pause_processing` (24 h; summaries wait as
under `PROCESSING_PAUSED`), Watch `pause_checks` (24 h; scheduled checks and confirmations wait, the owner's check goes
on, and no watch is changed, so the owner's paused watches stay paused), recall `pause_capture` (12 h; uploads are
answered and dropped, so what is captured meanwhile is lost), Model Router `pause_background_callers` (24 h; the apps'
bindings and Newsletter get a retryable `UNAVAILABLE` with `Retry-After`, the owner's console and the private app's
stateless route, which reaches no Durable Object, go on),
and mailsort `mode_off` and `mode_live` (manual; they set the owner's mode as the settings do; `mode_live` runs only
when the owner starts it on Home, `via` `owner_home`, and is refused `mode_limited` while `MAILSORT_MODE` is below
live). Each pause lives in the app's own Durable Object storage beside its run ledger, never in D1 (Watch's meta rows
are in its daily backup like its guard), so the deployment variable stays what a restore relies on. Home's client still
sends only a future `until`; a sooner `until` than the pause in force would shorten it, so Home's guardrails must refuse
it as they refuse a shorter shed, and an early end or a shortening waits for Home's undo of run operations, which should
also take the latest run of an operation as the one in force. Tests: `//mail-hero:check`, `//todofy:check`,
`//watch:check`, `//recall:check`, `//model-router:check`, `//mailsort:check`, `//dashboard:check`,
`//tools/service-catalog:check`, `//contracts:check`, `//.github/scripts:check` and the generator checks. It releases
Home, Mail Hero, Todofy, Watch, recall, Model Router and mailsort. Release: the private ops inputs that give these
operations their declared bounds reach the private `main` first, and the `private` gitlink names that commit before or
with this branch; Home's policy check refuses a policy whose timed bound differs from the registry's. Its last commit,
`docs(rules): …` (the root and Mail Hero rules on operational switches, and the ops-v1 contract's timed operations,
`op_paused` and operation rows), needs the owner's approval.

`claude/ops-08a-mcp-connections` (on `claude/ops-09b2-pause`) serves Personal MCP's two operations connections,
declared by `claude/ops-02-infra-a`, on their own hosts, with no tools yet
([operations connections](personal-mcp/docs/connection.md#operations-connections)). The request's host alone decides
the connection (`PUBLIC_HOST` main, `OPS_HOST` the operations agent's, `OPS_OWNER_HOST` the owner's); a host the
Worker does not serve is not found, and the operations hosts serve only `/mcp`. Each operations connection accepts a
token only when its `aud` is exactly its own application's audience (edge-auth `audienceMatch: 'exact'`), so a token
of one connection is refused on every other: the agent's also takes an Access service token listed in the optional
manual binding `OPS_ACCESS_SERVICE_TOKENS`, the owner's only the owner, and neither has a development bypass. The main
connection is unchanged. Each connection has its own tool registry: the main one has no `ops_` tool and the two others
are empty (`ops-server.ts`). `[[access]]` rules of kind `connection` in `personal-mcp/app.toml`
([service catalog](docs/service-catalog.md)) generate `OPS_HOST`/`OPS_ACCESS_AUDIENCE`,
`OPS_OWNER_HOST`/`OPS_OWNER_ACCESS_AUDIENCE` and `infra/access.tf`'s connection map (the values
`claude/ops-02-infra-a` wrote, so its plan is empty); the two new Custom Domains come from the Worker's `hosts` in the
same file, and each connection's host must be one of them. The drift expectations follow from both. The generator
takes each recorded audience through its connection, which replaces that branch's temporary allowance; the outputs
check compares a recorded connection audience with its own `access_aud` key and passes an empty one over, and the
deploy wrapper refuses a real deploy while a connection's audience is empty, malformed or all zeros, though the dry
run still runs. After the deploy, `check-access.mjs` expects the managed OAuth challenge on all three hosts, repeating
while a new Custom Domain's DNS and certificate settle. Tests: `//personal-mcp:check` (including the new
`runtime_ops_gate_test`, five workerd tests), `//packages/edge-auth:check`, `//tools/service-catalog:check`,
`//tools/cloud-config:check`, `//infra:check` (its export test runs on Linux CI only), `//.github/scripts:check`,
Home's `drift_test` and `runtime_drift_test`, and the generator checks.
It lands after `claude/ops-02-infra-a`'s Infra apply and the export that records both audiences: rebased then,
`python3.14 tools/cloud-config/generate.py` fills both audiences into `personal-mcp/wrangler.toml` (until then a real
deploy is refused, naming the empty audience). After the release, check that the release log shows the challenge on
each of the three connections, that the next configuration check on the Cloudflare page reports no `config_drift` for
the new Custom Domains and variables, and that an owner login through each new connection in claude.ai lists no tool.
Each connection's own OAuth (discovery, registration and login, with each token refused on the other connections) and
the agent's service token are verified for real with the tools of the next branch.

`claude/ops-08b-mcp-tools` (on `claude/ops-08a-mcp-connections`) gives the two operations connections their tools
([operations connections](personal-mcp/docs/connection.md#operations-connections)).
Personal MCP binds Home's `OpsAgentApi` twice, `HOME_OPS_AGENT` with the props `role = "agent"` and `HOME_OPS_OWNER`
with `role = "owner"`, the only values Home's binding check allows, once each; the drift expectations follow. The
agent's connection lists `ops_checkin`, `ops_overview`, `ops_items_list`, `ops_item_get`, `ops_run`, `ops_item_update`,
`ops_fix_list`, `ops_fix_report` and `ops_selftest` (`personal-mcp/worker/src/ops-agent-tools.ts`, on `HOME_OPS_AGENT`
only), the owner's `ops_brief`, `ops_item_get`, `ops_decide`, `ops_command` and `ops_selftest` (`ops-owner-tools.ts`, on
`HOME_OPS_OWNER` only); `ops-server.ts` only composes them, and the main connection still has no `ops_` tool. Each tool
is one dashboard.ops.v1 method: no tool calls an app, `ops_run` and `ops_command` only ask Home for an operation of its
catalog, and Home's guardrails decide every call. A tool's input is its method's request, bounded as the descriptors
bound it and read strictly again before the call (`ops-tools.ts`); Home's answer is read with its schema and returned
as data (a refusal is Home's `ok: false` and code; `invalid_input`, `connection_not_allowed` and `restore_running`,
which Home throws, come back as the tool error's code with a fixed message of its own, anything else as
`OPS_UNAVAILABLE`), and every description says its text is data, not instructions. Every tool's input schema is built
once, when its module loads. Reads need no lease; the round's writes carry its lease, a fix run's report its lock, the
owner's writes a request id. `ops_decide` and `ops_command` are marked as writes that may be destructive, so claude.ai
can ask before each call. Nothing is kept on the operations connections (the main connection's tool-call bookkeeping
stays its own). Tests: `//personal-mcp:check` (the new `ops-tools_test`, six cases against fake bindings, and
`runtime_ops_gate_test`, eight workerd cases: each connection's exact tools, each tool reaching a fake Home
`OpsAgentApi` through its own binding with that binding's props, Home's `restore_running` crossing the binding as the
tool error's code, each connection's tools and tokens refused on the others, a round's write without its lease never
reaching Home; Personal MCP's workerd tests now bundle the proto package they declare, not one an earlier build left
beside the sources), `//proto:check`, `//tools/cloud-config:check`, `//tools/service-catalog:check`,
`//.github/scripts:check`, `//contracts:check` and the generator checks. Release order: Home's `OpsAgentApi` must be
live one release before this branch lands, since CI publishes Personal MCP before Home in a release;
`claude/ops-06-home-guardrails` lands first. After the release: in claude.ai, connect both operations connections as
their own connectors (each logs in through its own Managed OAuth; check that each lists only its tools and that a
token of one is refused on the others), re-upload the Claude skill, then run `ops_selftest` and a light `ops_brief` on
the owner's connection. On the agent's connection, only read (`ops_overview`) outside a round. The round's writes
(`ops_checkin` start, `ops_selftest` on Home's synthetic item, then always `ops_checkin` with action `end`) go only
inside an ops-round window that no scheduled round is using: a check-in outside the windows is refused, opens Home's
out-of-window incident and lowers the agent mode, and only Home undoes either, with the passkey of a later release; a
lease that is not ended expires as a failed round. Then connect the round through the agent's Access service token
(`OPS_ACCESS_SERVICE_TOKENS`); once that works, remove the agent's connection from the claude.ai account, so that only
the owner's connection stays there. For the owner: re-uploading the skill, removing the agent's connection from the
account once its service token works, and whether `ops_decide` and `ops_command` ask for a confirmation each time in
claude.ai. The branch's last commit, `docs(rules): …` (`personal-mcp/AGENTS.md`: the two connections and their tools,
and `ops_run` and `ops_command` dispatch only to catalog operations through Home; the skills: Claude's operations
section, and one sentence in ChatGPT's; root `AGENTS.md`: the operations connections' own audiences and what each may
do, and that they forward only to Home's `OpsAgentApi`), needs the owner's approval.

`claude/ops-09-onboarding` (on `claude/ops-08b-mcp-tools`) does the application side of onboarding the entries Home
does not monitor. The Newsletter console gets an `Ops` entrypoint (contracts/ops-v1 IMPLEMENTATION.md 3k): `status()`
reports only its own availability, from the owner surface's own Access verifier (no network), `NEWSLETTER_ORIGIN` and
its static assets on `PUBLIC_HOST`, each missing one a critical signal (`access_not_configured`,
`upstream_not_configured`, `ui_unavailable`); it reads nothing from Newsletter, whose engine stays Fleet's
`NewsletterOps`, writes nothing and refuses `setGuard`. A status `none` now declares why the entry is not monitored
([service catalog](docs/service-catalog.md)): a `reason` and a short Chinese `note`, refused without them by the catalog
and by Home's registry check. Storage and the console are `binding_pending` (their entrypoints answer; a later branch
binds both in Home with the `ci.yml` needs and turns them into `ops_v1`), the platform runtime `via_fleet` (Fleet's own
status already carries its release, drift and cluster signals, so it gets no projection of its own), and Home's
hand-kept resource entry `resource_only`; only a `binding_pending` entry may declare operations. GetRegistry still
serves only the status type: until that later branch binds them, Home's tiles for the console and Storage still show
未接入监控, and no page shows a declared reason or note. Self-hosted hosts and home devices get no public entry: they belong
in Home's private catalogue. Fleet's `last_backup_at` stays null: the signed host report carries no backup observation,
and nothing the observer reads records a complete backup of the VPS's state. It becomes real once a backup job there
(Newsletter's SQLite first) records its last complete copy where the observer can read it; the report, Fleet's parser
and the projections then take it. A backup time for the platform runtime's release records needs the deployment daemon
to back them up and report it in `platform.runtime.v1`, which this branch leaves alone. Tests:
`//tools/service-catalog:check`, `//newsletter-console:check`, `//fleet:check`, `//storage:check`, `//dashboard:check`
(bundle 222.3 of 225 KiB gzip), `//.github/scripts:check`, `//proto/test:ops_test`, `//proto/test/python:test_ops`,
`//platform:tests` and the generator checks. It releases Home, the Newsletter console, Storage (its manifest only) and
Fleet (a comment only). Its last commit, `docs(rules): …` (the ops-v1 contract's transport, modes, capabilities and
signal tables name the console; the console's rules and the architecture's Home section say what its `Ops` entrypoint
and a declared `none` are), needs the owner's approval.

`claude/ops-12-infra-b` (on `claude/ops-09-onboarding`) adds a path-scoped Access application for the deployment
daemon's operations path with Home's own service token (handed off encrypted like the inference and operations agent
tokens) and a Tunnel rule that requires that application's audience; the managed count is 65. Tests: `//infra:check`,
`//.github/scripts:check`, `//tools/cloud-bootstrap:check`, `//tools/cloud-config:check` (the handoff test runs on
Linux CI only under Bazel; it passed locally outside Bazel). After it lands it needs an owner-confirmed Infra apply
before the daemon serves the path.

`claude/ops-13-vps` (on `claude/ops-12-infra-b`) adds the deployment daemon's signed operations method
(`platform.ops.v1` under `/api/ops/v1/`: its own bearer, Ed25519 public keys only on the VPS, single-use nonces and
receipts in the release ledger, off until its settings exist) and Newsletter's two Notion operations routes with their
own token; release logic is unchanged. Nothing calls the method until Home's signed client (a later branch). Release
scope: it adds platform.ops.v1 to `proto/tools/gen_py.py` and `proto/tools/gen_wire_ts.py`, which every proto_codegen
target declares as tools, so landing it republishes every release target that uses generated proto code, as
`claude/ops-09b-app-ops` does. Tests: `//proto:check`, `//platform:tests`, `//newsletter:tests` and
`//tools/vps-bootstrap:check` (container-tagged tests left to CI). Before it lands: the `/api/ops/v1/` Access
application and tunnel route (`claude/ops-12-infra-b` and its Infra apply) and the owner's approval of its `docs(rules)`
commit; after it lands, the owner adds the operations settings to the VPS Secrets by hand, keeps them in the private
bootstrap input (which `tools/vps-bootstrap` now carries and checks) and restarts the pods (deployment README,
"Operations channel").

`claude/ops-10-home-bindings` (on `claude/ops-13-vps`) binds in Home Storage's `Ops` entrypoint
(`claude/ops-16-storage-backup`) and the Newsletter console's (`claude/ops-09-onboarding`): `STORAGE` (Storage's status
and its ops.catalog.v1 runs, which Home runs only as its guardrails accept them) and `NEWSLETTER_CONSOLE` (the console's
own availability). Both entries turn from `none`/`binding_pending` into `ops_v1` without a guard, every code their
status reports placed as an app-only signal, and Dashboard deploy needs Storage deploy and Newsletter console deploy
(`ci.yml`; a test derives the needs from every service binding of Home's config). Home also reads GitHub Actions on
`main` ([dashboard design §4.1](dashboard/docs/design.md#41-github-actions-on-main)): with the optional read-only Worker
secret `GITHUB_ACTIONS_TOKEN` and `GITHUB_REPOSITORY`, at most one GET a tick of one allowlisted workflow's latest
completed runs (CI and deploy, the personal cloud reconcile, the Newsletter content config), keeping only ids,
conclusion codes and times; only runs GitHub starts by itself (push, schedule, workflow_run) count, never a dispatched
one. A failed latest decisive run is the workflow's own warning (`actions_ci_failed`, `actions_reconcile_failed`,
`actions_content_config_failed`) until a later run succeeds, and reads that keep failing are one `actions_unavailable`
warning, with a backoff up to 12 hours that also honours rate limits; without the token nothing is read or reported. A
tick now makes at most 37 of its 45 outbound calls and a refresh 18 of 24 (the bound rises from 20, so a private
catalog's probes still fit beside the two new status reads); the Worker bundle is 225.4 KiB gzip and its
budget rises from 225 to 230 KiB, for the owner to confirm. Tests: `//dashboard:check`, `//.github/scripts:check`,
`//contracts:check`, `//tools/service-catalog:check`, `//tools/cloud-config:check`, `//proto:check` and the generator
checks. Release scope: the regenerated `tools/cloud-config/worker-secrets.json` is a release input of every Worker, so
landing it republishes every Worker (only Home's, Storage's and the console's bundles change; no VPS image). Release
order: Storage's entrypoint is live since `claude/ops-16-storage-backup`'s release and the console's since
`claude/ops-09-onboarding`'s, and within one push the `ci.yml` needs keep them first. After it lands the owner creates a
fine-grained GitHub token (repository access: this repository only; permission: Actions read, with the metadata read it
brings; an expiry of their choice), adds it as `GITHUB_ACTIONS_TOKEN` to Home's `DASHBOARD_WORKER_SECRETS` map and
releases Home; the value goes nowhere else. Its last commit, `docs(rules): …` (the architecture's Home section names the
GitHub read and its budget), needs the owner's approval.

`claude/ops-14-home-signed-client` (on `claude/ops-10-home-bindings`) gives Home the signed client of the deployment
daemon's operations method and declares Newsletter's two Notion operations in the catalog with the new method
`platform_op` ([dashboard design §17](dashboard/docs/design.md#17-vps-operations)): `newsletter_notion_reconcile` (T1:
read back the writes whose outcome is unknown) and `newsletter_notion_retry` (T2: also hand proven-absent writes back
to the consumer), neither with a parameter. Home runs them only as runs its guardrails accept, and they accept one only
when Home's operations policy offers it; the retry runs only after the owner's approval, and either only on a batch of
unknown Notion writes alone: Fleet's `newsletter_side_effect_unknown` now says how many of its records are delivery and
packet records (`delivery`) and how many Notion writes (`notion`), and an item with a delivery among them, or one an
older Fleet does not classify, reaches the owner. HomeState makes the Ed25519 key with WebCrypto on first use and no
backup holds it (schema version 4); `GetPlatformOpsKey` and a card on 操作与记录 (应用 › 个人控制台 from
`claude/ops-21-ui` on) show its public key, and
`RotatePlatformOpsKey` answers `PASSKEY_REQUIRED` until Home can take a passkey. Requests carry Home's service token
for the operations path's Access application and the operations bearer (three optional manual Worker secrets), are
signed over the daemon's canonical bytes with the run's id as their nonce and expire after five minutes; each is one of
the Alarm's bounded calls, never a tick's. The Worker bundle is 232.2 KiB gzip and its budget rises from 230 to
235 KiB, for the owner to confirm. Tests: `//dashboard:check`, `//newsletter:tests`, `//fleet:check`,
`//tools/service-catalog:check`, `//.github/scripts:check`, `//contracts:check`, `//tools/cloud-config:check`,
`//proto:check` and the generator checks. Release scope: the regenerated `tools/cloud-config/worker-secrets.json`
republishes every Worker, and Newsletter's route table its image. Release order: `claude/ops-12-infra-b` and its Infra
apply, then `claude/ops-13-vps`'s method, first. After it lands the owner adds `PLATFORM_OPS_TOKEN` (the daemon's
operations bearer) and Home's service token from the encrypted Infra handoff (`PLATFORM_OPS_ACCESS_CLIENT_ID`,
`PLATFORM_OPS_ACCESS_CLIENT_SECRET`) to Home's `DASHBOARD_WORKER_SECRETS` map, releases Home, then copies Home's public
key from 应用 › 个人控制台 (VPS 运维签名) into the VPS's `PLATFORM_OPS_PUBLIC_KEYS` and the private bootstrap input and restarts
`platform-runtime`; after a restore of Home the new key goes there again. Its last commit, `docs(rules): …`, needs the
owner's approval.

`claude/ops-07a-passkeys` (on `claude/ops-14-home-signed-client`) keeps the owner's passkeys in HomeState
([design §18](dashboard/docs/design.md#18-passkeys)): WebAuthn checked with WebCrypto only (ES256, attestation `none`,
the flags UP and UV, Home's exact origin and RP ID, a sign count that never goes back, every input bounded and a small
CBOR reader), at most four credentials, and single-use hashed challenges and proofs bound to one purpose (an approval
or a Home-only operation by item, plan ID and fingerprint, a switch to a value, a passkey's removal). The owner API
adds GetPasskeyStatus, the registration and assertion ceremonies and RemovePasskey (reasons `PASSKEY_*` and
`NO_PASSKEYS`, ErrorInfo metadata `code`); its body limit goes from 1 to 2 KiB for the ceremonies' answers.
Registration needs the new deploy variable `DASHBOARD_PASSKEY_REGISTRATION_UNTIL`
([setup](dashboard/docs/setup.md#2-authentication-and-publication-inputs)): `closed` when unset, empty or past, else an
instant at most 24 hours after the release; the drift check lists it. A backup leaves `passkeys` and
`passkey_challenges` out beside the guardrails' `ops_tokens` and the VPS signing key's `platform_ops_key` (schema
version 5), so a restored store has none and the owner registers again ([backup](dashboard/docs/backup.md)). Nothing
consumes a proof yet: `Passkeys.consumeProof` is the guardrails' check, and the Home pages that ask for a passkey come
in `claude/ops-07b-home-pages`, which also lets the VPS signing key's rotation take one;
`dashboard/web/src/lib/passkey.ts` wraps `navigator.credentials` for them. Tests: `//dashboard:check` (bundle
242.4 of 245 KiB gzip, raised from 235; the WebAuthn checks also run against a known-answer registration and
assertion made outside the repository), `//proto:check`, `//.github/scripts:check`, `//contracts:check` and the
generator checks. Landing it re-releases every Worker: `.github/workflows/worker-release.yml`, which passes the new variable, is part of
`//tools/cloud-release:release_inputs`, which every `release:worker:*` filegroup includes; only Home's behaviour
changes (the release planner was not run). After the release, to register: set the variable to an instant about an
hour ahead, release Home, register on Home, set it back to `closed`, release again, and check that the status lists
only the passkeys registered.

`claude/ops-07b-home-pages` (on `claude/ops-07a-passkeys`) gives the owner Home's pages of the incident inbox
([design §19](dashboard/docs/design.md#19-homes-pages)). 首页 now shows the agent's health (Duet's last read of the brief,
the last round, the agent mode), the changes in effect only while there are any (an operation's, and a switch Duet or
Home's own triggers lowered), the cards that need the owner (the guardrails' incidents, then the items, each with one
line of reason, its recommendation and one primary action), the agent's latest work, the apps, the two switches and the
website sync; the flow rows and today's Cloudflare usage leave 首页 (their tabs keep them). The new 事项 tab lists the items
by state and shows one in full with its plan, runs, history and the decisions open now; the owner's passkeys sit below
the list. While the inbox has something for the owner, the strip says how many and links to 事项 instead of 全部正常. The
guardrails take Home's writes as the connection `home`: every decision on any item, an approval with a passkey proof for
exactly that option (`approve`, or `home_op` for what only Home takes), spent after every other check; a switch down at
once and up only with a proof and while no incident that lowered it is open; an incident cleared only with a proof of
the new purpose `clear_incident`; a change in effect undone (a shed so far). The owner API adds GetOpsInbox,
ListOpsItems, GetOpsItem, DecideOpsItem, SetOpsSwitch, UndoOpsChange and ClearOpsIncident and the reason OPS_REFUSED
(its code in ErrorInfo's metadata); `/ops-owner`'s pointer for what only Home takes becomes `/#/items`. The VPS
operations signing key is now replaced only with a passkey proof for exactly the key in place (purpose
`rotate_platform_ops_key` with its `key_id`; RotatePlatformOpsKey takes the proof and a `request_id`, 更换密钥 on the
key's card), instead of always answering `PASSKEY_REQUIRED`; after a rotation the owner installs the new public key on
the VPS, removes the old one and restarts `platform-runtime`. Tests:
`//dashboard:check` (bundle 254.0 of 260 KiB gzip, raised from 245; the UI's JavaScript 190.9 of 192 KiB gzip; both as Bazel's node
measures them),
`//proto:check`, `//.github/scripts:check`, `//contracts:check` and the generator checks. Landing it re-releases Home,
and also Personal MCP with what should be an unchanged bundle: Personal MCP's generated `dashboard.mcp.v1` code takes
`dashboard.ui.v1`'s single `proto_library` (which holds `dashboard_ui_service.proto` and `errors.proto`) as an input, so
Target Determinator marks `//personal-mcp:release` affected (the release planner was not run). After the release, on a
real device: open a registration window, register on 事项 › 通行密钥 (Home accepts attestation `none` only, so a device that
sends its own self-attestation is refused; no real device has registered yet), close the window, then approve Home's
self-test item's plan on Home to see a proof spent end to end. Home does not yet record when the owner authorized the
`/ops-owner` connection.

`claude/ops-19-usage` (on `claude/ops-07b-home-pages`) gives Home a usage history
([design §20](dashboard/docs/design.md#20-usage-history)). HomeState keeps each per-period quota line's UTC days (the day's
last read, written when the next day's first read replaces it; a line read only as a period's total, Workers CPU and R2
operations, as its growth since the day before) with their largest consumers by app, for 400 days, and the windows of
expected usage, both in its backup (schema 6; an older backup restores without them). With four weeks of days, yesterday
above three times the median of the same weekday is the digest's `cloudflare` `<line>_anomaly` unless a window covers it;
each monthly row of the active plan is forecast from the last seven complete days, the windows' expected extra taken out,
and is `<line>_exhaustion` when it runs out before its period ends (Durable Object requests first; on Paid such a line
no longer raises the straight-line `<line>_projected_high`, which stays for a line without a forecast). A window changes
only what Home reports; it starts, stops and cancels nothing. Home's new operation `usage_window` (T1, ends by itself
within 72 hours) registers one for an agent's rule (run from a line's anomaly item, from the start of the day that item
is about, so the item clears) or for Duet's `ops_command` (whose `usage_window` kind now takes hours or an end, like
`tighten`); the owner registers and ends them on 用量, the tab Cloudflare 监控 was, at the same route, with forecast and
window cards and one line's daily bars. The owner API adds GetUsageHistory, AddUsageWindow, EndUsageWindow and the
reason USAGE_WINDOW_LIMIT; `HomeService.ReadUsage` answers the forecasts too, and the brief's headline names the line
that runs out first. Texts that still assumed Workers Free follow the Paid plan: Mail Hero's README, the storage
console's request bar (now against the billing period's Durable Objects requests), Home's cron comment and the guard
line on 操作与记录. Tests: `//dashboard:check` (bundle 264.0 of 270 KiB gzip, raised from 260; the UI's JavaScript 197.2 of
200 KiB gzip, raised from 192; both as Bazel's node measures them),
`//proto:check`, `//.github/scripts:check`, `//contracts:check`, `//storage:check`, `//mail-hero:check`, `//fleet:check`
and the generator checks. Release: an ops policy that lists `usage_window` must give it the same bound as
`dashboard/app.toml`, or Home refuses the whole policy; align it before or with this release. Landing it re-releases
Home, Storage (its console) and Personal MCP, whose generated `dashboard.mcp.v1` code gains the forecasts (the release
planner was not run).

`claude/ops-21-ui` (on `claude/ops-19-usage`) gives Home its six tabs ([design §6, §19](dashboard/docs/design.md#19-homes-pages)):
首页, 事项, 应用, 用量, 备份 and 流程 (业务流程 renamed); on a phone the bottom bar holds 首页, 事项, 应用 and 更多, which
opens 用量, 备份 and 流程. 操作与记录 is gone, each part moved: 应用 lists every app by launcher group and gives each a page
(`#/apps/<entry>`, which reminders and items link to) with its status (the entry's level as its card says it, with its
reason) and three numbers, then 信号, 操作 (the catalog's operations with their tier, undo, daily limit and latest runs;
the guard's shed, the canary and the website sync where the owner ran them before), 备份, 用量, 历史事项 and what the
registry says about it. Home's own page holds the passkeys (they leave 事项) and the VPS operations signing key (it leaves
操作与记录), its level from its last tick and its own
conditions (its backup, its ticks, the canary), which its reminders now open; the 网站同步 page holds the website sync
(it leaves 首页). 备份 shows each app's last complete backup as the
app reports it and Home's own; second copies and verification are not shown before Home learns them. 首页's apps are
one card each, opening its page; the strip explains a code only when it has guidance of its own, on 首页 (folded under
说明 elsewhere). `#/cloudflare` and `#/ops` still open 用量 and 应用 and are replaced in place. The styles converge on
design tokens, light only (the dark scheme and `color-scheme: light dark` are gone), and base components
(`dashboard/web/src/styles/base.css`, `components/ui.tsx`); `styles/ops.css` is gone. The owner API adds the read
GetAppRecord (an app's operations with their latest runs, and its items). The usage panel's own tests were in no test
suite; they now run in `//dashboard:check`. Every code `claude/ops-10-home-bindings` and
`claude/ops-14-home-signed-client` bring to a page reads in words: the GitHub Actions items' metrics, and a VPS run's
code (the signed channel's refusals, the daemon's receipt, Newsletter's answers through it). The parts of a line wrap
whole and no line keeps a dangling 「·」 (an item's id and app, an app card's level and reason, the canary's heading); on a
phone 应用's cards show their description (two lines at most) and give the chevron's room to the name, and a flow's
已监测 n/m has a line of its own; the quotas of a row stay level, an amount keeps its line, and the daily chart keeps a
margin on its right. Tests: `//dashboard:check` (bundle 265.3 of 270 KiB gzip, the UI's JavaScript 204.9 of 205 KiB
gzip, both as Bazel's node measures them; the JavaScript budget raised from 200 for the app pages' review fixes),
`//proto:check`, `//.github/scripts:check`, `//contracts:check`, `//tools/service-catalog:check`,
`//tools/cloud-config:check` and the generator checks. Landing it re-releases Home, and Personal MCP, whose generated `dashboard.mcp.v1` code takes `dashboard.ui.v1` as
an input (the release planner was not run).

`claude/ops-17a-backups` (on `claude/ops-21-ui`) is the first part of the backup work.
Model Router keeps its newest seven complete daily copies in code: after each complete daily copy its Alarm deletes the
older daily copies and failed jobs' parts in bounded steps, and a manual copy once it started before the oldest daily
copy kept ([backup](model-router/docs/backup.md)). `claude/ops-18-infra-c`, which drops the backup bucket's seven-day
expiry, lands after this release, and its `test_only_the_router_body_bucket_expires_objects` also calls
`assert_router_keeps_its_backups_in_code(self)` from `.github/scripts/test_infra_config.py`. Tasks and Todofy back up
daily at 10:00 UTC instead of weekly (the next Sunday's slot the weekly releases stored counts as the release day's
10:00, so the first daily backup comes that day) and keep
the newest seven complete backups and the newest of each of the last six ISO weeks; their `backup_stale` fires after
three days, Todofy's shed holds a new backup back for at most 36 hours, and Todofy's backup now holds its ledger (owner
writes answer 503) for a few minutes every day. Tasks and Personal MCP declare `backup_verify` (T1, once a UTC day): the
app reads its newest backup back in its own Alarm, at most 20 parts a step and 10,000 in all, checks each part's size,
SHA-256 and rows against the manifest, and changes nothing; its status then reports `backup_verify_at_ms`,
`backup_verify_ok` and `backup_verify_backup_at_ms`, and the warning `backup_verify_failed` with each problem counted by
its code (Home's 备份 shows the last one beside the last backup, on the app's page and on 备份, and names its codes), while `backup_now` is busy during a
verification. Home runs it only as a run its guardrails accept, and they accept one only when Home's operations policy
offers it. Home verifies its own backup the same way (`dashboard/worker/src/backup-verify.ts`, its own condition
`backup_verify_failed`): `backup_verify` is one of Home's own operations (`dashboard/app.toml`, method `home`, T1,
idempotent, once a UTC day; `HOME_OPERATIONS`), the operation queue starts it with `startBackupVerify`, which only
records the run, and reads it with `backupVerifyOutcome`, and the Alarm takes its steps after a due backup step and
before the queue's.
[docs/backup-second-copies.md](docs/backup-second-copies.md) estimates the requests the second copies (the next part)
would add. Tests: `//model-router:check`, `//tasks:check`, `//todofy:check`, `//personal-mcp:check`, `//dashboard:check`
(bundle 267.7 of 270 KiB gzip; the UI's JavaScript 205.7 of 210 KiB gzip, raised from 205; both as Bazel's node
measures them), `//tools/service-catalog:check`, `//.github/scripts:check`, `//infra:check` and the
generator checks. It releases Model Router, Tasks, Todofy, Personal MCP and Home. Its last commit, `docs(rules): …` (the
ops-v1 contract's Tasks and Personal MCP signals and operation runs, and the Model Router and Tasks backup rules), needs
the owner's approval. After the release: a week later Model Router's bucket holds seven daily copies, and Tasks' and
Todofy's buckets a backup for each day.

`claude/ops-17b-copies` (on `claude/ops-17a-backups`) is the first part of the second backup copies
([layout and request estimate](docs/backup-second-copies.md)). The new shared library `packages/backup-copy` copies an
app's newest complete backup from its own bucket into its Dropbox namespace through Storage's `BackupObjects`: the
objects its manifest names in order and the manifest last, each under its key in the bucket, at most ten objects or
32 MiB a step from the app's own Alarm, never while a backup job or a restore runs; each object is read once, or twice
above one 4 MiB content-hash block, never held whole. A key already there with the same content hash is taken as
copied, one with other content ends the copy `copy_conflict` and is never overwritten; a failed step resumes at its
object after reading its metadata, and a failed copy is tried again an hour later, three times for a backup. Tasks,
Personal MCP, the links app, Mailsort and Watch bind it as `BACKUP_COPIES` (props `{ app, namespace }`,
`<app>-copies`); Watch's evidence copies go under `evidence/`, each once. Their state is each object's key
`second_copy`, in no backup (Personal MCP adds it to its backup's excluded KV keys). Each status reports the copy, and
ops-v1 the counters `second_copy_at_ms` and `second_copy_backup_at_ms` and the warnings `second_copy_failed` (its code
counted) and `second_copy_stale` (the copied backup older than the app's three days), both app-only in Home's
registry; without the binding nothing is copied or reported. The bundle budgets rise for it: Tasks 180, the links app
96 and Mailsort 160 KiB gzip (175.7, 92.0 and 156.3 measured). Storage's `BACKUP_OBJECT_CALLERS` names the five pairs, and a namespace BackupObjects writes into
starts at tier A (the owner may set it to B in the console). Nothing deletes a copy; a rolling retention by manifest
comes later. Mail Hero and Todofy follow in `claude/ops-17b2-copies`, Home in `claude/ops-17c-home-copy`. Release
order: CI releases Storage (its allowlist) before
the five apps, whose deploy jobs wait for it; only an app released alone before Storage (an app-only dispatch) gets
`CALLER_NOT_ALLOWED`, which surfaces as `second_copy_failed` until Storage is released and a retry (an hour later,
three times for a backup) or the next backup is copied. Tests: `//packages/backup-copy:check`, `//storage:check`,
`//tasks:check`, `//personal-mcp:check`, `//links:check`, `//mailsort:check`, `//watch:check`,
`//dashboard:check`, `//tools/cloud-config:check`,
`//tools/service-catalog:check`, `//.github/scripts:check` and the generator checks. It releases Storage, the five
apps and Home (drift-desired). Its last commit, `docs(rules): …` (the ops-v1 contract's signal rows of the five apps,
their backup rules and the architecture's package and Storage rows), needs the owner's approval. After the release:
Tasks, Personal MCP, Mailsort and Watch copy their newest existing backup by Home's first status call, and the links
app its next daily backup within minutes of it completing; Home's status for each then shows `second_copy_at_ms`.

`claude/ops-17b2-copies` (on `claude/ops-17b-copies`) is the second part: Mail Hero's snapshots and Todofy's backups
get their second copies too. The shared library gains objects with a namespace `target` other than their bucket key,
and a `listed` prefix the copy lists once a job (BackupObjects `list`, ten pages a step) when no last complete copy's
manifest is in the bucket to say what is copied already. Mail Hero (`mail-hero/cloudflare/src/native/second-copy.ts`,
props `mail-hero`, `mail-hero-copies`) creates only new objects: a snapshot's object files are named by their
mail-store key, so the namespace keeps each once under `objects/`, the snapshot's other files stay under
`snapshots-v2/<date>/<id>/` with the manifest last; the last copy's manifest (yesterday's snapshot, kept a week) says
which are there, else one listing does. Its coordinator takes a copy step only in an Alarm invocation with no snapshot
running, no maintenance mode and no job or maintenance pass due, and the step reads `BACKUP_STORE` and calls
BackupObjects only, no D1 query; its newest snapshot is the one the runner last completed, recorded in the object's
key-value storage beside the copy's state. Todofy's Python core (`todofy/worker/todofy/runtime/second_copy.py`, the
library's rules in `core/second_copy.py`, props `todofy`, `todofy-copies`) calls BackupObjects over JS RPC and streams
each part to it, in alarm invocations without a summary or run step and never while a backup job holds the ledger;
its state is the object's SQLite row `second_copy_state`. Both report `second_copy_at_ms`, `second_copy_backup_at_ms`,
`second_copy_failed` and `second_copy_stale` (Mail Hero's after its `backup_stale` 36 hours, Todofy's three days),
app-only in Home's registry. Nothing deletes a copy, so Mail Hero's namespace would keep the object files of mail its own
retention or the owner deleted: by the owner's choice (2026-12-02) Mail Hero's binding is held until a rolling
retention by manifest exists, its copy code is in the release but production binds nothing, Storage's
`BACKUP_OBJECT_CALLERS` names only Todofy's new pair, and CI releases Storage before Todofy only. Tests: `//packages/backup-copy:check`,
`//mail-hero:check` (a workerd test copies four snapshots through a fake BackupObjects and restores the copied
namespace with the offline restore tool), `//todofy:check` (a workerd test streams a part above one 4 MiB block from
Python through a real service binding), the five first-part apps' second-copy tests and bundle budgets,
`//storage:check`, `//dashboard:check`,
`//tools/cloud-config:check`, `//tools/service-catalog:check`, `//.github/scripts:check` and the generator checks. It
releases Storage, Mail Hero, Todofy, the five first-part apps (the library) and Home (drift-desired). Its last commit,
`docs(rules): …`, needs the owner's approval. After the release, Todofy copies its newest existing backup at its next
cron wake (within ten minutes); Mail Hero copies nothing while unbound.

`claude/ops-18-infra-c` (on `claude/ops-17b2-copies`) drops the seven-day expiry rule of Model Router's backup bucket
by an in-place update that keeps only the multipart-upload abort: the pinned provider never deletes a lifecycle in
Cloudflare, so removing the resource would leave the expiry in force. Model Router keeps its newest seven daily copies
in code since `claude/ops-17a-backups`, whose release restated the retention in `model-router/wrangler.toml` and its
docs, and `test_only_the_router_body_bucket_expires_objects` requires that code
(`assert_router_keeps_its_backups_in_code`), so this branch cannot land without that code. Tests: `//infra:check`,
`//.github/scripts:check`. It releases no Worker; after it lands, the reconcile's Infrastructure summary shows one
in-place update (`cloudflare_r2_bucket_lifecycle.model_router_backups`), which needs an owner-confirmed Infra apply
with the `expect` it prints (no destructive confirmation). The test sees only the code in the tree, so run that apply
only once Model Router's release with the code is live: once a push run of "CI and deploy" on main that contains this
branch has succeeded (a failed Model Router publication stays in the next push run's release diff and keeps main red
until it succeeds). Take the `expect` from the reconcile that follows that run, not from a daily or dispatched one
while main is red.

`claude/ops-17c-home-copy` (on `claude/ops-18-infra-c`) gives Home's own backup its second copy and the owner API the
facts the 备份 tab needs. HomeState's Alarm copies the newest complete backup into `home-copies` through Storage's
`BackupObjects` (binding `BACKUP_COPIES`, props `home`, `home-copies`; `dashboard/worker/src/second-copy.ts` with
`@ziyixi/backup-copy`): the parts its manifest names, in order, then the manifest, so `latest.json` and the tables a
backup leaves out (the guardrails' one-time tokens, the VPS operations signing key `platform_ops_key`, and the passkeys)
are in no copy and never reach Dropbox. Each step is an Alarm invocation of its own, after a due backup or
verification step and before the queue's, at most ten objects and 42 calls; none while a backup job runs or a restore
is unfinished; the tick only arms the Alarm when a copy is due before it. The state is the KV key `second_copy`. Home
raises its own `second_copy_failed` and `second_copy_stale` (warnings, source `dashboard`), which its pages name;
GetBackupStatus also answers `second_copy` and the newest `verification`. `GetBackupOverview`
(`GET /api/v1/backupOverview`) answers Home's own and each ops-v1 app's last complete backup, second copy and newest
verification, from the stored statuses and HomeState's state, with no app call, at most 32 entries; 备份 and each
app's page show the copy and the verification beside the last complete backup, in words (a failure's code, 过旧,
已校验，未演练), and nothing for what an app does not report, and 全部计数 no longer lists their counters as numbers.
Storage's `BACKUP_OBJECT_CALLERS` names the new pair, and CI already releases Storage before Home
(`claude/ops-10-home-bindings` made Dashboard deploy need Storage deploy). The Worker bundle is
273.5 KiB gzip (Bazel's node), its budget raised from 270 to 275 KiB; the UI's JavaScript 206.9 of 210 KiB gzip. Tests: `//dashboard:check` (unit and workerd
second-copy and overview tests, the API CPU test with the overview), `//storage:check`, `//packages/backup-copy:check`,
`//.github/scripts:check`, `//tools/cloud-config:check`, `//tools/service-catalog:check`, `//proto:check` and the
generator checks. It releases Storage, Home and Personal MCP (`dashboard.ui.v1` changed); there is no `docs(rules)`
commit. After the release, the first tick arms Home's Alarm and it copies the newest existing backup within seconds;
GetBackupStatus then shows `second_copy.status` `ok`. Home released alone before Storage gets `CALLER_NOT_ALLOWED`,
raised as `second_copy_failed`, until Storage is released and a retry (an hour later, three times for a backup) or
the next daily backup is copied.

`claude/ops-19b-shed-ops` (on `claude/ops-17c-home-copy`) gives Personal MCP ops-v1's guard, the only app with deferrable
background load and no way to shed it: while a subscription needs them, its Alarm checks each event source
(`task.changed`, `task.must_start`, `mail.ready`, `service.attention`) and the Work Watch feed every minute, each check
reading Tasks, Todofy's mail, Home or Watch through its binding. `personal-mcp/app.toml` declares `shed` (method
`set_guard`, T1, expires within 36 hours) and the status entry `guard = true`, so the status names `guard` and Home's
guard and operation queue reach it like Mail Hero's, Todofy's and Watch's. While shed, each check runs once its last
check is 15 minutes old (`personal-mcp/worker/src/guard.ts`), except that a source that may have more to read (a Tasks
page with `has_more`, a mail poll that moved its cursor, a full Watch page) keeps its normal cadence until it has
caught up; every source reads on from its cursor, so changes arrive later and none is lost, and tool calls, a Work
tool's refresh, subscriptions, callback deliveries and their retries and the backups never wait. The shed is the
store's KV key `guard`, outside every backup and restore, and the status reports `guard_shed` (info) while it lasts.
The other apps get none: their background work is a daily backup or a few small scheduled jobs (Tasks, links, the
website sync, and Recall's archive, its only backup, so deferring it would only defer that backup), inbound traffic
(Storage's copies, Fleet's reports, and Recall's uploads, which `pause_capture` covers), or real processing (Mailsort's
pass, and Model Router's inference, whose non-interactive callers `pause_background_callers` already pauses); a shed
never stops intake or real processing. The DO requests those checks cause land in Tasks', Todofy's, Home's and
Watch's objects as well as Personal MCP's own, so a high count there can be Personal MCP's polling. Home's pages name
the two deferred job codes (`source_checks` 事件来源检查, `work_watch_checks` Watch 动态检查), and its confirmation of
a shed on Personal MCP's page says what it defers and what it never does. Tests:
`//personal-mcp:check`, `//dashboard:check`, `//tools/service-catalog:check`, `//contracts:check` and the generator
checks. It releases Personal MCP and Home (registry and labels). Its last commit, `docs(rules): …` (the ops-v1 contract's
capabilities sentence and Personal MCP's polling rule), needs the owner's approval.

## Latest verified release

Main `23887083` (research SDK `packages/research-datasets` `2.8.4`, which reports reads served from the private application's cold tier, alongside a series of pinned private application releases on 2026-12-02 that reduced its background Durable Object requests, added release admission and a weekly health probe, and shipped its planned console and data-path improvements) passed `CI gate`, production deployment, and same-SHA `Personal cloud reconcile` (`Require resolved infrastructure drift` green); private application details are tracked in `private/HANDOFF.md`. Earlier releases are recorded in the [December 2 archive](docs/history/handoff-2026-12-02.md), [December 1 archive](docs/history/handoff-2026-12-01.md), [November 29 archive](docs/history/handoff-2026-11-29.md), [November 27 archive](docs/history/handoff-2026-11-27.md), [November 25 archive](docs/history/handoff-2026-11-25.md), [November 24 archive](docs/history/handoff-2026-11-24.md), and [November 15 archive](docs/history/handoff-2026-11-15.md).

Shared Worker receipt recovery (`7ef001fe`) adds fixed failure stages, exact committed-result readback and a guarded receipt-only path without application redeployment. Earlier release archives live in [November 2](docs/history/handoff-2026-11-02.md), [November 1](docs/history/handoff-2026-11-01.md#shared-storage), [October 31](docs/history/handoff-2026-10-31.md), and [October 30](docs/history/handoff-2026-10-30.md).

## Separate acceptance and follow-ups

- Home's retired `TASK_INBOX` binding is listed in `RETIRED_BINDINGS` (`tools/cloud-release/control.py`) so the release after `claude/ops-01-digest` can remove it; drop that entry once a verified Home release no longer has the binding.
- Not yet observed after the November 2 review's Storage release (`c5c1b7e0`): Storage's owner console showing its connection and no `INSUFFICIENT_SPACE`, `CONNECTION_INVALID` or `BAD_REQUEST` timed after that release (the console keeps the newest provider error until a reconnect; `UNAVAILABLE` alone is a transient rate limit), and Home showing every Worker, Storage and the private probes healthy. Only Storage's synthetic unknown-key 401 is recorded.
- Natural Newsletter/send/researcher runs, daily/weekly backup observations, Recall cold archive reads and a complete clean-account/clean-VPS historical restore remain distinct from the build migration. Follow each app's verification page and [rebuild verification](docs/rebuild-verification.md); do not infer them from uploads or replay real work.
- Durable Object errors on November 2 are all `clientDisconnected`, none a failed invocation (Home closes Ops calls after reading status, inflating the usage error column without failing status ticks).
- Recall phone acceptance is paused by the owner's choice. Stopped scheduler observations remain stopped. Do not request device reinstallation or restart retired Compose services for this task.
- Model Router's Ops currently reports maintenance in `modes` while deriving health from request/backup signals; this differs from the general ops-v1 maintenance/down rule and is tracked separately.

## Operating boundaries

The repository introduction is available in [Chinese](README.md) and [English](README.en.md), with matching application and documentation links. Its editorial update is recorded in the [October 30 archive](docs/history/handoff-2026-10-30.md#repository-introduction).

The [architecture](docs/architecture.md), [CI/CD](docs/ci-cd.md), [Bazel](docs/bazel.md), [resource catalog](docs/service-catalog.md) and [rebuild](docs/rebuild.md) guides are current entrypoints. Application runbooks own recovery and runtime semantics.

Keep the dated [old-client compatibility windows](docs/history.md#owner-api-compatibility), frozen webhook/schema bytes, resource identities and database migrations. Dates do not authorize automatic data deletion or early route removal.
