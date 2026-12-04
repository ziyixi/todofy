# Pin the private guarded-path check and run it in Private Bazel

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done
- Shared guarded-path cases: `dashboard/worker/test/fixtures/guarded-path-cases.json` (28 synthetic cases, the 21
  former inline ones plus 7), read by Home's guardrails test and by the private check's `--cases`.
- Private Bazel plan job: `Check the guarded public paths`, right after the submodule revision is verified, unverified
  runs only, env `GUARD_SINCE` (the private commit that adds the check) and `BASE_SHA`. A pinned revision that
  descends from `GUARD_SINCE` must contain the check (`GUARDED_PATHS_CHECK_MISSING` otherwise); an older one is
  skipped (`GUARDED_PATHS_CHECK_SKIPPED_OLD_PIN`); one that carries the check without descending from it fails
  (`GUARDED_PATHS_GUARD_SINCE_STALE`), so a stale `GUARD_SINCE` cannot switch the missing-check rule off unnoticed.
- `test_bazel_ci.py`: the step's position, condition, env and arguments, and its behaviour on a synthetic private
  history. `docs/ci-cd.md` "Private checks": the check, its codes and the rename rule.
- The pin: the gitlink is at the private branch head (two private commits: its handoff file, then the check).
## Remaining
- Branch CI evidence (below). Then the private branch archives its handoff file, the gitlink moves to that head and
  later to the private merge commit, CI green again each time, and this file is archived in the last commit.
- If the private commit that adds the check is rewritten (rebase, amend), `GUARD_SINCE` in the step moves with it;
  until it does, the step fails with `GUARDED_PATHS_GUARD_SINCE_STALE`.
## Merge order
1. The private PR (merge commit). 2. This PR moves the gitlink to that merge commit, CI green again, squash-merge.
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
- Branch CI: to record (plan log `GUARDED_PATHS_OK`; `PRIVATE_PLAN_SUMMARY` with `release=false` and a total of
  main's plus one; no Worker deploy selected).
## After release
- Main's Private Bazel plan job prints GUARDED_PATHS_OK; nothing deploys (release=false).
