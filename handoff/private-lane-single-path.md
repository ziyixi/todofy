# Remove CI's own private release: the private lane is the only path

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-08

## Done

- Nothing yet; this branch starts from `main` at c8bba23a.

## Remaining

1. ci.yml: remove `Private deploy`, `Build Home artifact for private publication`, the mode step, the `private_lane`
   output, the gate's mode check and `HAS_PRIVATE_HOME_ARTIFACT`, the mode marker job, and Dashboard deploy's old
   release clause and trigger branch. Keep `Defer Home to the private lane`, `private_pending`, Private Bazel and
   Observer workload access.
2. Private lane: remove the read-only check, the shadow report, the calibration inputs and the old-mode branches.
3. Personal cloud reconcile and the private revision check: remove the CI trigger and the old-mode settle rule.
4. The `PRIVATE_LANE` allowlists, metrics, docs and tests in single mode.
5. Archive this file and add the follow-up with the checks after the merge.

## Evidence

- None yet.

## After release

- The next `main` push lists no private release job in CI, the lane settles and its reconcile is green.
- The owner deletes the unused repository variable `PRIVATE_LANE`.
