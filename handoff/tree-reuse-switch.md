# Main reuses a green branch run of the same code tree

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- Tree mode is the default: `CI_REUSE_MODE` unset, empty or `tree`. `sha` restores the exact-SHA rule exactly; any
  other value stops Changes with `REUSE_MODE_INVALID`, and so the gate.
- On a `main` push the Changes job acts on the decision it used to log only. `full` (green branch run of this tree,
  its `CI gate` passed, same plan base): the plan is the branch plan restricted to `main_always`, with no Target
  Determinator, after checking that tree, base, release catalog, releases and recipes match this commit; proto
  compatibility is not compared again. `partial` (another base): the normal plan minus the leaves that run proved,
  keeping `main_always`. `none`: the whole plan, as before. `release_all` is always main's own.
- `releases.py select --reuse-run`: Worker archives come from that run all or nothing (every selected Worker's
  `Build artifact (worker, <app>)` passed and every `worker-<app>-<tree>` is unexpired); images and the extension only
  when its head SHA is main's SHA. New outputs `image_artifact_run_id`, `extension_artifact_run_id` and
  `extension_artifact_run_url`; every image and extension consumer in `ci.yml` reads them.
- `CI gate`: same name, runs on every push, the existing producer lines unchanged, and it also requires
  `reuse_run_id` when the scope is `full` or `partial`.
- A `full` decision whose branch run passed Private Bazel marks the pinned private revision verified (the rule the
  shadow already had for tree mode). Private release, Home's private publication, observer access and k3s OIDC are
  unchanged.
- The `REUSE_SHADOW` line is still printed on every main push, now describing the live decision.
- AGENTS.md rule, docs/ci-cd.md (with the operations row), docs/bazel.md, the CI tools and cloud-release READMEs, and
  the app docs that said "same green SHA".

## Remaining

1. Branch CI: the full `CI gate` passes on this branch.
2. After merge, on the first `main` pushes check in the Changes log and step summary:
   - the decision is `full` with `SAME_TREE_SAME_BASE`, and `reuse_run_id` names the branch run;
   - no `Build artifact (worker, <app>)` job ran (archives came from the branch run); an image or the extension is
     rebuilt only when the branch head SHA differs from main's SHA (always after a squash merge);
   - only `main_always` leaves ran (the `cpu` and `container` groups, and any leaf tagged `main_always`), and
     `CI gate` passed;
   - the selected Worker, image and private deploys passed, and the `Personal cloud reconcile` of that SHA passed.
3. `python3 tools/bazel/ci/metrics.py reuse --runs 20` after a few pushes: the minutes column for `full` runs now
   counts what main still ran of the skipped jobs, so it should be near zero.
4. Rollback, if a decision looks wrong or a deploy fetches the wrong artifact: set the repository variable
   `CI_REUSE_MODE=sha` (Settings, Secrets and variables, Actions, Variables) and re-run or push; delete it to turn
   tree reuse back on. A `full` plan that does not match fails Changes on its own (fail closed), and the same
   variable gets main going again.

## Merge order

Independent. It needs the landed #230 (archives named by tree), #232 (the shadow decision) and #233 (the recipe
canary); no private change and no release.

## Evidence

- Shadow report on 2026-12-04 (`metrics.py reuse --runs 20`): 7 main pushes with a decision, all `full`
  (`SAME_TREE_SAME_BASE`); would-be savings p50 3.97 / p90 29.49 runner minutes per push; Worker archive digests
  main vs branch 14 match, 0 mismatch. The owner chose to switch before 20 decisions.
- Unit tests of `tools/bazel/ci` and `.github/scripts` cover mode parsing, full/partial/none, the full-scope plan and
  its refusals, all-or-nothing archive reuse, SHA-only image and extension reuse, unchanged `sha` mode outputs, the
  gate and the consumers' run IDs.
- The release query over the changed files selects no release.

## After release

Archive this file once the first `full` main pushes reused as expected and their deploys and reconcile passed.
