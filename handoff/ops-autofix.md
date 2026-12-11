# Fix code-change items without the owner

Branch: claude/project-thread-6s3z37
Status: in-progress
Updated: 2026-12-11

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

- Merge order: the private PR first, then this one, re-pinned to the private merge commit.
- After the release: create the scheduled fix-run task in the owner's Claude project (it runs the private fix-run
  prompt); at the next fix-run window check that the open code-change items were approved by the policy and taken,
  and that the next full report names the outcome in one line without asking the owner.
