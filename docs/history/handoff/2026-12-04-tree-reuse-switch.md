# Main reuses a green branch run of the same code tree

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-04

## Done

- Tree mode is the default: `CI_REUSE_MODE` unset, empty or `tree`. `sha` restores the exact-SHA rule exactly; any
  other value stops Changes with `REUSE_MODE_INVALID`, and so the gate.
- On a `main` push the Changes job acts on the decision it used to log only. `full` (green branch run of this tree,
  its `CI gate` passed, same plan base): the plan is the branch plan restricted to `main_always`, with no Target
  Determinator, after checking that tree, base, release catalog, releases and recipes match this commit; proto
  compatibility is not compared again. `partial` (another base): the normal plan minus the leaves that run proved,
  keeping `main_always`. `none`: the whole plan, as before. `release_all` is always main's own.
- A push that missed the exact repository cache (a changed lockfile) saves it, so it plans `full` as `partial`
  (`REUSE_FULL_PLANS_PARTIAL`): Target Determinator fills the cache before the save.
- `releases.py select --reuse-run`: Worker archives come from that run all or nothing (every selected Worker's
  `Build artifact (worker, <app>)` passed and every `worker-<app>-<tree>` has at least 24 hours left before it
  expires, so a re-run of a failed deploy can still download it); images and the extension only when its head SHA
  is main's SHA. New outputs `image_artifact_run_id`, `extension_artifact_run_id` and `extension_artifact_run_url`;
  every image and extension consumer in `ci.yml` reads them.
- `CI gate`: same name, runs on every push, the existing producer lines unchanged, and it also requires
  `reuse_run_id` when the scope is `full` or `partial`.
- Private Bazel changes behaviour on `main`: a `full` decision whose branch run passed Private Bazel marks the pinned
  private revision verified (the tree-mode rule the shadow already had), so the private test shards, ops policy and
  binding checks are not repeated there. Prepare private verification's `REUSE_SHADOW` line names the run. `sha`
  mode restores exact-SHA-only private verification. Private release, Home's private publication, observer access
  and k3s OIDC are unchanged.
- The `REUSE_SHADOW` line is still printed on every main push, now describing the live decision. `metrics.py reuse`
  reports `sha`-mode (shadow) and `tree`-mode (acted on) minutes apart.
- AGENTS.md rule, docs/ci-cd.md (with the operations row), docs/bazel.md, the CI tools and cloud-release READMEs, and
  the docs that said "same green SHA" or "merge the same SHA".

## Remaining

None on this branch. The branch's `CI gate` passed at the head before this archive commit. The first-push checks
and the rollback continue in `handoff/tree-reuse-switch-acceptance.md`.

## Merge order

Independent. It needs the landed #230 (archives named by tree), #232 (the shadow decision) and #233 (the recipe
canary); no private change and no release.

## Evidence

- Shadow report on 2026-12-04 (`metrics.py reuse --runs 20`): 7 main pushes with a decision, all `full`
  (`SAME_TREE_SAME_BASE`); would-be savings p50 3.97 / p90 29.49 runner minutes per push; Worker archive digests
  main vs branch 14 match, 0 mismatch. The owner chose to switch before 20 decisions.
- The same report re-run later that day (11 decisions): 10 `full`, 1 `none` (`NO_GREEN_TREE_RUN`); p50 3.94 / p90
  25.01; 15 match, 0 mismatch, 0 invalid, 0 unreadable. The Changes baseline step took 8 to 12 s (median 9 s) on
  those 11 runs against 6 to 11 s (median 7 s) on the 29 main pushes before the shadow.
- Unit tests of `tools/bazel/ci` and `.github/scripts` cover mode parsing, full/partial/none, the full-scope plan and
  its refusals, the cache-miss fallback, all-or-nothing archive reuse with the expiry margin, SHA-only image and
  extension reuse, unchanged `sha` mode outputs, the gate and the consumers' run IDs.
- The release query over the changed files selects no release.

## After release

See `handoff/tree-reuse-switch-acceptance.md`.
