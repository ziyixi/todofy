# Pin the private guarded-path check and run it in Private Bazel

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-04

## Done
- Shared guarded-path cases: `dashboard/worker/test/fixtures/guarded-path-cases.json` (30 synthetic cases, the 21
  former inline ones plus 9, two of them a `*` meeting \r and U+2028), read by Home's guardrails test and by the
  private check's `--cases`.
- Private Bazel plan job: `Check the guarded public paths`, right after the submodule revision is verified, unverified
  runs only, env `GUARD_SINCE` (the private commit that adds the check) and `BASE_SHA`. A pinned revision that
  descends from `GUARD_SINCE` must contain the check (`GUARDED_PATHS_CHECK_MISSING` otherwise); an older one is
  skipped (`GUARDED_PATHS_CHECK_SKIPPED_OLD_PIN`); one that carries the check without descending from it fails
  (`GUARDED_PATHS_GUARD_SINCE_STALE`), so a stale `GUARD_SINCE` cannot switch the missing-check rule off unnoticed.
- `test_bazel_ci.py`: the step's position, condition, env and arguments, and its behaviour on a synthetic private
  history. `docs/ci-cd.md` "Private checks": the check, its codes and the rename rule.
- The pin: the gitlink is at the private check's merge commit (first parent the previous pin; the private branch
  added its handoff file, the check, the check's star stopping at JavaScript's line terminators as Home's does, and
  the handoff archive).
## Remaining
- None on this branch. `CI gate` at the merge-commit pin is the last check before the squash merge.
## Merge order
1. The private PR (merge commit). 2. This PR moves the gitlink to that merge commit, `CI gate` green (the first
   green one: before the merge the pin job fails), squash-merge.
## Evidence
- Local, with the pinned private head at `private/`: the check over this tree prints `GUARDED_PATHS_OK` (exit 0)
  without a base and with the merge base of `origin/main` as base. The step's script prints `GUARDED_PATHS_OK` here,
  `GUARDED_PATHS_CHECK_SKIPPED_OLD_PIN` (exit 0) with the old pin, `GUARDED_PATHS_CHECK_MISSING` (exit 1) with a
  synthetic later revision that drops the check, and `GUARDED_PATHS_GUARD_SINCE_STALE` (exit 1) with a synthetic
  rewritten copy of the commit that adds it.
- Home's guardrails test passes on the shared fixture and fails when one case's expectation is flipped.
- Release impact (bazel query): no public release target depends on a changed file; the private release closure and
  its rule text are unchanged from the old pin; the private test list grows by exactly one test.
- Bazel: `//dashboard/worker/test:guardrails_test`, `//dashboard:check`, `//.github/scripts:audit_test`,
  `//.github/scripts:docs_test`, `//handoff:check` and the private ops and handoff checks pass.
- Branch CI at the private branch head: the plan job printed `GUARDED_PATHS_OK` and `PRIVATE_PLAN_SUMMARY mode=single
  count=4 total=229 release=false verified=false` (main's 228 plus one); `PRIVATE_TEST_COUNTS targets=4 passed=4
  failed=0`; no Worker deploy selected; the pin job failed with `PRIVATE_CHECKOUT_NOT_ON_MAIN` as expected.
## After release
- Nothing deploys (release=false). On main, Private Bazel runs the step only when it runs unverified (a reuse
  decision other than `full`); every branch push of a later pin runs it.
