# Remove CI's own private release: the private lane is the only path

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-08

## Done

- ci.yml: removed `Private deploy`, `Build Home artifact for private publication`, the `Read the private lane mode`
  step and the `private_lane` output, the gate's `PRIVATE_LANE_MODE_INVALID` check and `HAS_PRIVATE_HOME_ARTIFACT`,
  the `Private release in the private lane` marker (only `metrics.py lane` read it), and Dashboard deploy's old
  release clause, its old trigger branch and its `private` and `private-deploy` needs. Kept: `Defer Home to the
  private lane`, `private_pending` and its comparison (every `main` push), Private Bazel with `forward: when-base`,
  and Observer workload access, now CI's only Private release caller. Dashboard deploy and the Home marker decide
  every row as they did with the lane as the default (a test compares them with those conditions).
- Private lane: removed the read-only check, the shadow report, the `calibrate_base` and `compare_with` inputs, the
  old-mode branches and the old-mode part of the concurrency group. Kept `admit` (`busy` is the only deferral), the
  release with `require_current_main: true`, the plan's `require_on_main: true` and `forward: required`, Home's
  `owed`, `digest` and `force_home`, and the settled and deferred jobs. `private_lane.py` lost `mode`, `MODES`,
  `DEFAULT_MODE`, `MODE_INVALID`, the release marker's name and the `mode` operation.
- Personal cloud reconcile follows, as before, each Private lane run on `main` that decided and each successful CI run
  on `main` the lane does not follow (a dispatch), plus its daily run and dispatches; its condition, its `standing`
  step (daily and CI-triggered runs) and the private revision check read no variable. `private_revision.py` lost the
  old rule where a CI push run settled a pin; a settled lane run is the only rule. Everything #322 added stays.
- The workflow variable allowlists no longer admit `PRIVATE_LANE`, and tests assert nothing reads it. `metrics.py`
  keeps its historical job rules and reads a CI push with neither the release marker nor any of CI's own private
  release jobs as new mode.
- Docs: `docs/ci-cd.md` (single path, rollback is a revert, no switch or old-mode runbooks), `docs/dashboard-state.md`
  (the lane's settle rule), `tools/bazel/ci/README.md` (`metrics.py lane`).
- `handoff/private-lane-reconcile-acceptance.md`: items 1 (the failed lane runs of 2026-12-07 and the settled run
  that cleared them) and 2 moved to Done; Home's lookback follow-up stays its only Remaining item.

## Evidence

- Before the change, read-only `metrics.py lane` for 2026-12-05 to 2026-12-08: 49 new-mode `main` pushes, none with a
  private release or private Home artifact job in CI. The report's 10 old-mode pushes are one real old-mode run before
  the switch (47481512096, 05:00Z on 2026-12-05) and nine cancelled runs that never reached the marker. 64 lane runs on
  `main`: 18 released, 29 settled, 2 failed; 6 lane Home redeploys (`digest` 2, `owed` 4).
- Direct tests against the same suites on `main` c8bba23a: no new failure. test_private_lane 59, lane workflow 30,
  release workflow 28, reconcile workflow 28, private revision 37, bazel_ci 54, workflow_sources 16, wrangler 50,
  worker release 20, doc references 2, private checkout 9, docs_audit 8; `tools/bazel/ci` 198; all OK.
- Bazel: `//.github/scripts:audit_test`, `//.github/scripts:docs_test`, `//handoff:check_test` and
  `//tools/bazel/ci:check` pass; `python3 tools/handoff/handoff_check.py --repo .` has no finding.
- 11 mutations each fail a test: Dashboard deploy without the pending deferral or needing Private Bazel, the Home
  marker or the pending step on a dispatch, a step or the lane reading the switch, reconcile following a CI push run
  or running `standing` after a lane run, a pin settled without a lane run, the marker-only metrics rule, a second CI
  caller of Private release. 7 more on reconcile's CI trigger each fail one: dropping CI from its `workflow_run` list
  or its CI dispatch clause, following a CI push run, a failed CI dispatch or another branch's CI run, `standing` on
  the daily run only, and Workers compared after CI.
- Workflows parse as YAML; actionlint is clean on the three changed workflows.
- Release impact: none. No `release:` or `recipe:` target depends on a changed file, and no changed file is an input
  of the private `:release`, directly or through the public labels it lists, so the merge selects no private release
  and the gitlink does not move.

## After release

Tracked in `handoff/private-lane-single-path-acceptance.md`.

## Rollback

Revert the squash commit. It moves no gitlink, so neither does the revert.
