# Handoff

Updated 2026-12-03 UTC. Read [AGENTS](AGENTS.md), then the target application's README/rules.
Documentation entrypoints are in [docs/README](docs/README.md).

## Current work

- Private application work, operating limits, and owner follow-ups are recorded only in [private/HANDOFF.md](private/HANDOFF.md).
- Storage owner console (live since `71f87df7`): while applications are idle, owner may disconnect and reconnect Dropbox in the Storage console so the space tile populates (no Dropbox App Console change needed), then run 扫描对象 to count each namespace's objects.
- Newsletter retrieval follow-ups on branch `claude/newsletter-followups` (based on `07dbfab7`, not yet merged): holds mapped node items rather than whole spans to per-attempt budgets; adds `Run.must_know_candidates` (`搜集标为必知`) and notes when the Wikipedia reference page is read early; keeps Law and crime and International relations in the reference; reads Nature and Nature Machine Intelligence via Crossref by ISSN (papers with abstracts only, [sources](newsletter/docs/content-config.md#研究员订阅源)). Main publication ships the Newsletter image under the drain contract, console Worker, and unchanged todofy Worker before publishing the two content-config registry entries. Verify on the first natural run after landing.
- Personal MCP's OAuth grant on branch `claude/mcp-grant-one-year`: the main, operations and owner-operations
  connections keep a refresh token for 8760h instead of 336h, so the owner's scheduled Duet reads and ops rounds in
  claude.ai need a sign-in once a year, not every 14 days. After merge the reconcile shows three in-place updates of
  the Personal MCP Access applications; Infra apply with that plan's `expect`. The private policy's
  `renewal_after_days` (at most 11) stays: Home reports no connection renewal yet.
- Private source in public CI: `Private Bazel` streams build/test logs directly, shares single-pass planned target lists across shards via artifact, and caches non-secret Bazel repository/action state on `main` while keeping release/infra credentials isolated in protected workflows. Scheduled reconcile compares live private sources against the pinned gitlink (or its newest settled release).

## Latest verified release

Main `69a079c8` (operations follow-ups #218 and #219 on top of the operations automation `24600709`, pull
requests #186 to #216; [December 3 archive](docs/history/handoff-2026-12-03.md)) passed `CI gate`, production deployment
and same-SHA `Personal cloud reconcile` (`Require resolved infrastructure drift` green). Home lists every app with its
operations, backups, second copies and usage; the owner approved the private policy on 2026-12-03 (pinned below).
Earlier releases are recorded in the [December 2 archive](docs/history/handoff-2026-12-02.md), [December 1 archive](docs/history/handoff-2026-12-01.md), [November 29 archive](docs/history/handoff-2026-11-29.md), [November 27 archive](docs/history/handoff-2026-11-27.md), [November 25 archive](docs/history/handoff-2026-11-25.md), [November 24 archive](docs/history/handoff-2026-11-24.md), and [November 15 archive](docs/history/handoff-2026-11-15.md).

Shared Worker receipt recovery (`7ef001fe`) adds fixed failure stages, exact committed-result readback and a guarded receipt-only path without application redeployment. Earlier release archives live in [November 2](docs/history/handoff-2026-11-02.md), [November 1](docs/history/handoff-2026-11-01.md#shared-storage), [October 31](docs/history/handoff-2026-10-31.md), and [October 30](docs/history/handoff-2026-10-30.md).

## Separate acceptance and follow-ups

- Operations automation, owner steps (dashboard/docs/setup.md and the apps' READMEs say how). Done on 2026-12-03:
  Storage's 扫描对象; the VPS operations channel and Home's `PLATFORM_OPS_*` and Personal MCP's
  `OPS_ACCESS_SERVICE_TOKENS` secrets, released; one passkey registered (window closed again); the private policy
  approved and pinned. Left: raise Agent mode to 允许 T1 on Home with the passkey; add the `/ops-owner` (mcp-owner) and
  `/ops` (mcp-ops) connectors in claude.ai, set `ops_decide` and `ops_command` to confirm every time, upload the Claude
  skill again; then create the scheduled operations round and Duet reads. Not yet observed live: a signed Home call
  through the VPS operations channel (the first operation that runs through it is the check).
- Tasks and Todofy moved from weekly to daily backups with a three-day `backup_stale`: both show `backup_stale` and
  `second_copy_stale` until their first daily job at 10:00 UTC on 2026-12-03.
- `Newsletter Content Config` fails on main pushes that change no content: its engine search walks back over many CI
  runs to the last Newsletter image publish, and GitHub's jobs listing for one heavy run times out (HTTP 502). Nothing
  is published either way; a bounded retry on 5xx in `newsletter/scripts/publish_content_config.py` would fix it.
- Not done with the stack: the live connector, service-token and Duet read tests, fix runs (`not_yet_available`) and
  Mail Hero's second copy (held until a rolling retention). With the policy approved, Home asks for `backup_verify`
  (`backup_verify_due`) and the private T1 rules run it once Agent mode allows T1.
- Not yet observed after the November 2 review's Storage release (`c5c1b7e0`): Storage's owner console showing its connection and no `INSUFFICIENT_SPACE`, `CONNECTION_INVALID` or `BAD_REQUEST` timed after that release (the console keeps the newest provider error until a reconnect; `UNAVAILABLE` alone is a transient rate limit), and Home showing every Worker, Storage and the private probes healthy. Only Storage's synthetic unknown-key 401 is recorded.
- Natural Newsletter/send/researcher runs, daily/weekly backup observations, Recall cold archive reads and a complete clean-account/clean-VPS historical restore remain distinct from the build migration. Follow each app's verification page and [rebuild verification](docs/rebuild-verification.md); do not infer them from uploads or replay real work.
- Durable Object errors on November 2 are all `clientDisconnected`, none a failed invocation (Home closes Ops calls after reading status, inflating the usage error column without failing status ticks).
- Recall phone acceptance is paused by the owner's choice. Stopped scheduler observations remain stopped. Do not request device reinstallation or restart retired Compose services for this task.
- Model Router's Ops currently reports maintenance in `modes` while deriving health from request/backup signals; this differs from the general ops-v1 maintenance/down rule and is tracked separately.

## Operating boundaries

The repository introduction is available in [Chinese](README.md) and [English](README.en.md), with matching application and documentation links. Its editorial update is recorded in the [October 30 archive](docs/history/handoff-2026-10-30.md#repository-introduction).

The [architecture](docs/architecture.md), [CI/CD](docs/ci-cd.md), [Bazel](docs/bazel.md), [resource catalog](docs/service-catalog.md) and [rebuild](docs/rebuild.md) guides are current entrypoints. Application runbooks own recovery and runtime semantics.

Keep the dated [old-client compatibility windows](docs/history.md#owner-api-compatibility), frozen webhook/schema bytes, resource identities and database migrations. Dates do not authorize automatic data deletion or early route removal.
