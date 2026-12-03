# Handoff

Updated 2026-12-03 UTC. Read [AGENTS](AGENTS.md), then the target application's README/rules.
Documentation entrypoints are in [docs/README](docs/README.md).

## Current work

- Private application work, operating limits, and owner follow-ups are recorded only in [private/HANDOFF.md](private/HANDOFF.md).
- Storage owner console (live since `71f87df7`): while applications are idle, owner may disconnect and reconnect Dropbox in the Storage console so the space tile populates (no Dropbox App Console change needed), then run 扫描对象 to count each namespace's objects.
- Newsletter retrieval follow-ups on branch `claude/newsletter-followups` (based on `07dbfab7`, not yet merged): holds mapped node items rather than whole spans to per-attempt budgets; adds `Run.must_know_candidates` (`搜集标为必知`) and notes when the Wikipedia reference page is read early; keeps Law and crime and International relations in the reference; reads Nature and Nature Machine Intelligence via Crossref by ISSN (papers with abstracts only, [sources](newsletter/docs/content-config.md#研究员订阅源)). Main publication ships the Newsletter image under the drain contract, console Worker, and unchanged todofy Worker before publishing the two content-config registry entries. Verify on the first natural run after landing.
- Operations follow-ups (#218, released): Home's any-app rules (source `*`) cover only the public registry's apps, so a private catalog's probe failures reach the owner instead of spending Home's refresh cap; edge-auth SPEC §5.4 names Personal MCP's three connections and their parameters.
- Backup verification due on branch `claude/ops-verify-due`: once the private policy is approved, Home's own inbox condition `backup_verify_due` (info) asks for a verification of each app that declares `backup_verify` (Tasks, Personal MCP, Home) when its newest one is 30 days old or missing; a private T1 rule (prepared with the policy approval) runs it. Tests: `//dashboard:check`. It releases Home.
- Private source in public CI: `Private Bazel` streams build/test logs directly, shares single-pass planned target lists across shards via artifact, and caches non-secret Bazel repository/action state on `main` while keeping release/infra credentials isolated in protected workflows. Scheduled reconcile compares live private sources against the pinned gitlink (or its newest settled release).

## Latest verified release

Main `24600709` (the operations automation: pull requests #186 to #216, landed one release at a time with three Infra
applies; [December 3 archive](docs/history/handoff-2026-12-03.md)) passed `CI gate`, production deployment and
same-SHA `Personal cloud reconcile` (`Require resolved infrastructure drift` green). Home lists every app with its
operations, backups, second copies and usage; the agent stays read-only until the owner approves the private policy.
Earlier releases are recorded in the [December 2 archive](docs/history/handoff-2026-12-02.md), [December 1 archive](docs/history/handoff-2026-12-01.md), [November 29 archive](docs/history/handoff-2026-11-29.md), [November 27 archive](docs/history/handoff-2026-11-27.md), [November 25 archive](docs/history/handoff-2026-11-25.md), [November 24 archive](docs/history/handoff-2026-11-24.md), and [November 15 archive](docs/history/handoff-2026-11-15.md).

Shared Worker receipt recovery (`7ef001fe`) adds fixed failure stages, exact committed-result readback and a guarded receipt-only path without application redeployment. Earlier release archives live in [November 2](docs/history/handoff-2026-11-02.md), [November 1](docs/history/handoff-2026-11-01.md#shared-storage), [October 31](docs/history/handoff-2026-10-31.md), and [October 30](docs/history/handoff-2026-10-30.md).

## Separate acceptance and follow-ups

- Operations automation, owner steps (in order; dashboard/docs/setup.md and the apps' READMEs say how): store the
  encrypted handoffs of the latest Infra apply (`personal-mcp-ops-bootstrap`, `platform-ops-bootstrap`, one day; a
  no-change Infra apply exports them again) in the private bootstrap input; run 扫描对象 once in the Storage console
  (clears `scan_stale`); add the `/ops-owner` (mcp-owner) and `/ops` (mcp-ops) connectors in claude.ai, set `ops_decide`
  and `ops_command` to confirm every time, upload the Claude skill again, and run only reads until a passkey exists;
  register a passkey through a `DASHBOARD_PASSKEY_REGISTRATION_UNTIL` window; optionally give Home `GITHUB_ACTIONS_TOKEN`;
  set the VPS operations channel (`PLATFORM_OPS_TOKEN`, Home's public key, `NEWSLETTER_OPS_TOKEN`) and Home's
  `PLATFORM_OPS_*` secrets; approve the private policy; then create the scheduled operations round and Duet reads.
- Tasks and Todofy moved from weekly to daily backups with a three-day `backup_stale`: both show `backup_stale` and
  `second_copy_stale` until their first daily job at 10:00 UTC on 2026-12-03.
- Not done with the stack: the live connector, service-token and Duet read tests, fix runs (`not_yet_available`), an initiator for
  `backup_verify`, Mail Hero's second copy (held until a rolling retention), and the private policy's `planned` drops
  and approval (private/HANDOFF.md).
- Not yet observed after the November 2 review's Storage release (`c5c1b7e0`): Storage's owner console showing its connection and no `INSUFFICIENT_SPACE`, `CONNECTION_INVALID` or `BAD_REQUEST` timed after that release (the console keeps the newest provider error until a reconnect; `UNAVAILABLE` alone is a transient rate limit), and Home showing every Worker, Storage and the private probes healthy. Only Storage's synthetic unknown-key 401 is recorded.
- Natural Newsletter/send/researcher runs, daily/weekly backup observations, Recall cold archive reads and a complete clean-account/clean-VPS historical restore remain distinct from the build migration. Follow each app's verification page and [rebuild verification](docs/rebuild-verification.md); do not infer them from uploads or replay real work.
- Durable Object errors on November 2 are all `clientDisconnected`, none a failed invocation (Home closes Ops calls after reading status, inflating the usage error column without failing status ticks).
- Recall phone acceptance is paused by the owner's choice. Stopped scheduler observations remain stopped. Do not request device reinstallation or restart retired Compose services for this task.
- Model Router's Ops currently reports maintenance in `modes` while deriving health from request/backup signals; this differs from the general ops-v1 maintenance/down rule and is tracked separately.

## Operating boundaries

The repository introduction is available in [Chinese](README.md) and [English](README.en.md), with matching application and documentation links. Its editorial update is recorded in the [October 30 archive](docs/history/handoff-2026-10-30.md#repository-introduction).

The [architecture](docs/architecture.md), [CI/CD](docs/ci-cd.md), [Bazel](docs/bazel.md), [resource catalog](docs/service-catalog.md) and [rebuild](docs/rebuild.md) guides are current entrypoints. Application runbooks own recovery and runtime semantics.

Keep the dated [old-client compatibility windows](docs/history.md#owner-api-compatibility), frozen webhook/schema bytes, resource identities and database migrations. Dates do not authorize automatic data deletion or early route removal.
