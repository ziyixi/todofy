# Retry failing private tests and keep private target names out of passing check logs

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- `.github/workflows/private-check.yml`: the private build, the private tests and the pinned rollback drill write
  their output to a runner file that the step deletes. A passing step prints none of it (the drill only its fixed-code
  workflow commands); a failing one prints all of it, failing tests' logs included (`--test_output=errors`), and keeps
  its exit status. Progress, result paths and the per-test summary are off. Each shard prints
  `PRIVATE_SHARD <i>/<n> targets=<count> list_sha256=<12 hex>` instead of its target list. A failing private test runs
  up to three times (`--flaky_test_attempts=3`). Step and job names are unchanged.
- `tools/bazel/ci/private_test_summary.py` reads the build event file and prints `PRIVATE_TEST_COUNTS ...` and one
  `PRIVATE_TEST_<STATUS> <hash> attempts=<n>` line per test that did not pass or ran more than once, also into the job
  summary ("Private tests"). `--map` maps hashes back locally and refuses to run in Actions.
- `tools/bazel/ci/private_diagnostics.py` accepts a fixed-vocabulary release retry event and prints
  `PRIVATE_DIAGNOSTIC=RELEASE,RETRY,<DEPENDENCY>_<OPERATION>_<REASON>`. It does nothing until the pinned private
  revision reports retries; that acceptance is tracked in the private repository.
- Deploys nothing: the changed files are in no public or private release closure (bazel query, see Evidence).

## Remaining

1. Branch CI of this pull request: Changes green; the `bazel-plan-<tree>` artifact has `"releases": []`; the Private
   Bazel plan log shows `PRIVATE_PLAN_SUMMARY ... release=false`; Bazel (python) runs `//tools/bazel/ci:check`,
   `//.github/scripts:audit_test`, `docs_test`, `metrics_test` and `//handoff:check`; `CI gate` green. This pull
   request's own CI never runs the private test steps.
2. Drill on a throwaway branch (never merged, deleted afterwards), for example `claude/drill-private-check-log`: this
   pull request's code commits without this file, plus the `private` gitlink at the revision pinned by #224 (its diff
   to the #234 revision selected all three shards). For each private shard and plan job:
   `gh api repos/ziyixi/todofy/actions/jobs/<id>/logs | grep -cE '@@?[^ /]*private//[A-Za-z0-9_]'` must print 0 on a
   passing job (about 240 per passing shard and 14 in single mode before). Confirm `PRIVATE_SHARD i/3 targets=` and a
   `PRIVATE_TEST_COUNTS targets=` line with the same count and passed+flaky equal to it, and the "Private tests" job
   summary. If a test fails, confirm its output is printed.

## Merge order

Independent of the private release retry work. Merge on a weekday once the gate and the drill are green, before the
next pin pull request opens, so that its branch CI exercises the new steps. If a sibling branch adds a step to the
Private Bazel plan job, rebase: this change touches only the test and drill steps and their tests.

## Evidence

- Unit tests: `tools/bazel/ci` (`test_private_*`, `test_metrics`) and `.github/scripts` (`test_bazel_ci`,
  `test_private_release_workflow`, `test_target_determinator_setup`); the workflow tests run the real step scripts
  with a stub Bazel that prints label-bearing progress, INFO, WARNING and PASSED lines.
- A synthetic Bazel 9.3.1 workspace (a `local_repository` named `private`) confirmed the build event fields
  (`testSummary.overallStatus`, `attemptCount`, `testResult` `attempt`) and the label form
  `@@+local_repository+private//`. It also showed why the output must be captured: with only the quiet flags, a
  passing run still printed a flaky test's failed attempt with its label, `INFO: From ...` lines of noisy actions
  and `Executed N out of M` (`--test_summary=none` keeps that line). The step scripts printed no label on a passing
  run there.

## After release

- The `main` run deploys nothing (no deploy job; Private Bazel plans in skip mode).
- The next pin pull request's branch CI is the first natural run: read its private job logs as in the drill.
- For 7 days, count `PRIVATE_TEST_FLAKY` lines and `retried=` totals in private job logs (counts only) and check 0
  label lines on passing private jobs. Then archive this file; open a `Branch: none` follow-up for anything left.
- Rollback: revert the squash commit (weekday); nothing to undeploy. A revert streams every label again.
