# Fast lane for main pushes whose reused plan is empty

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- Changes decides a fast lane before any Bazel step. A lookup-only probe of the exact repository cache key (main
  pushes only, the fast lane included, nothing downloaded; step `Probe the repository cache key (lookup only)`) runs
  first; the baseline step, which needs no Bazel, now runs before the Bazel set-up and takes the probe's
  `cache-hit`. `fast_lane` is `true` only on a `main` push in `tree` mode with scope `full`, an exact probe hit,
  and a verified plan of this tree and base that leaves main nothing to run or release: no `main_always` leaf (so
  no check), no recipe, no release with or without an artifact, and no `Release-All` trailer over main's own range.
  Any other case, and any error reading the plan or the trailers, is `false`.
- One fixed log line per Changes run: `REUSE_FAST_LANE=true` or `REUSE_FAST_LANE=false reason=<code>`
  (`NOT_MAIN_PUSH`, `SHA_MODE`, `SCOPE_NOT_FULL`, `REPOSITORY_CACHE_MISS`, `PLAN_HAS_CHECKS`,
  `PLAN_HAS_MAIN_ALWAYS`, `PLAN_HAS_RECIPES`, `PLAN_RELEASE_ALL`, `PLAN_HAS_ARTIFACTS`, `PLAN_HAS_RELEASES`,
  `FAST_LANE_CHECK_FAILED`). The `REUSE_SHADOW` line is unchanged.
- On the fast lane Changes skips the Bazel set-up, the Target Determinator install and the repository cache restore
  and save. The plan step passes `plan.py --fast-lane`, which writes the same full-scope document the normal full
  path writes, with no Bazel command, and refuses a plan that is not empty or has another tree or base. The normal
  full path still runs three Bazel queries (release catalog and recipes), so it was not Bazel-free; the fast lane
  skips those queries only, because the tree is equal and an empty plan releases nothing from the catalog.
- With `fast_lane` anything but `true` the job behaves as before: the plan step hands `plan.py` the same arguments
  (tested against the released script), `REUSE_FULL_PLANS_PARTIAL` still reads the real restore, and the save keeps
  its condition. The plan artifact, every Changes output (plus `fast_lane`), `CI gate` and the private path
  (Prepare private verification, Private Bazel, Home's private publication, private release, observer access) are
  unchanged; `fast_lane` is read only inside Changes.
- docs/ci-cd.md (reuse section) and tools/bazel/ci/README.md (tree reuse) describe it.

## Remaining

1. Branch CI: `CI gate` green at the head of `claude/project-thread-gvj3gz` (a branch push never takes the fast lane;
   its Changes log shows `REUSE_FAST_LANE=false reason=NOT_MAIN_PUSH`).
2. The lander's last commit archives this file to `docs/history/handoff/2026-12-04-main-fast-lane.md`
   (`Status: merged`, `Archived: 2026-12-04`) and folds the first-push check into
   `handoff/tree-reuse-switch-acceptance.md`: on the first `main` push with an empty `full` plan the Changes log shows
   `REUSE_FAST_LANE=true`; the Bazel set-up, the Target Determinator install and the repository cache restore and
   save were skipped, and of the repository cache steps only `Probe the repository cache key (lookup only)` ran; the
   Changes time drops; `CI gate` and the same SHA's `Personal cloud reconcile` pass.

## Merge order

Independent. It needs the landed #246 (tree reuse by default). No private change and no release.

## Evidence

- On the first tree-reuse `main` push the Changes job took 56 s: the repository cache download 29 s, the baseline
  9 s, the plan 7 s, the Bazel set-up and the Target Determinator install 1 s each; no check or artifact job ran. The
  fast lane removes the download, both installs and the plan step's Bazel queries on such a push.
- Unit tests of `tools/bazel/ci` and `.github/scripts` cover the decision (true only when every condition holds;
  false on `sha` mode, branch pushes, dispatches, `partial` and `none`, a probe miss, a check, a `main_always`
  leaf, a recipe, the trailer, a release with and without an artifact, and an unreadable plan), `plan.py --fast-lane`
  with Bazel and Target Determinator stubs that record any call, the step order and conditions, and unchanged
  outputs when `fast_lane` is false. Each guard was mutated once and a test failed.
- The release query over the changed files selects no release.

## After release

Rollback: revert the pull request, or set the repository variable `CI_REUSE_MODE=sha`, which disables `full` scope
and so the fast lane.
