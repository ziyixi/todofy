# Fix code-change items without the owner

Branch: claude/project-thread-6s3z37
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

The owner (2026-12-11): Duet's scheduled ops reports asked "fix it?" for items that development caused, and a
"fix it" answer changed nothing, because no fix run ever took an approved code change (`FIX_RUNS_OPEN` was false).
The owner wants no approvals: code fixes run and merge behind machine gates; Duet only says what happened.

## Done

- Home (`dashboard/worker`): with the private policy's `fix_run.auto_approve`, Home approves an escalated code change
  itself (`auto_approve`, actor `system`, audited via `home`): never a security item's, a guarded path's or the
  self-test's, only at agent mode `allow_t1`, bounded per item by the policy's attempts; again at a fix-run window's
  `readFixes` for items a run gave back. `ops_fix_report` takes `explained` (reason `dev_change`, `handed_off`,
  `transient`, `expected`; days up to `shelve_max_days`; optional pull request), which makes the item `harmless`.
  `FIX_RUNS_OPEN` is true. The brief gains `fixes` (queued, merged, explained, failed; waiting count); infra merges no
  longer make a full read speak; a recovered security item is no longer listed or counted.
- Proto `dashboard.ops.v1`: `ReportFixRequest` `explained` + `reason`, `days`, `pull_request`; `ReadBriefResponse.fixes`.
- CI: Private Bazel runs the pinned private fix-run gate on every branch push
  (`Check a fix run's change against the guarded paths and its size bounds`).
- Docs: Home design §11, CI/CD, AGENTS (`/ops` approvals), the personal-cloud skill's report steps.

## Remaining

- Merged after the private change it pins. The first fix-run window and the next full report are checked in
  `handoff/ops-autofix-acceptance.md`.
