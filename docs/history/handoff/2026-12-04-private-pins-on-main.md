# Production jobs take only private commits already on the private main branch

Branch: claude/project-thread-ahgvcp
Status: merged
Archived: 2026-12-04

## Done

- `.github/actions/private-checkout` takes a required `branch` input. `main` first fetches the private repository's
  `main` history into a scratch repository inside the step's temporary directory and refuses a pinned commit that
  history does not contain, with the fixed code `PRIVATE_CHECKOUT_NOT_ON_MAIN`, before anything is checked out.
  `any` keeps the earlier behaviour. Both fetches share the existing quiet, retried fetch and its fixed error codes.
- The private release workflow and the `private-catalog` action (Home release and resource reconciliation) use
  `main`. Private Bazel uses `main` on `main` runs, whose plan and shard jobs run pinned private code and save the
  caches production restores, and `any` on branch pushes, so a branch can still be built and tested before its private
  commit lands. The baseline checkout stays `any`: it is a commit the parent's `main` already pinned.
- A branch push's new `pin` job checks the pinned commit with `branch: main`, and the private check's final job
  requires it, so `CI gate` is red before the merge, not on `main` after it. CI/CD says how to recover.
- Docs: [CI/CD](../docs/ci-cd.md#private-checks), [Bazel](../docs/bazel.md) and AGENTS say to land the private commit
  on its `main` before the parent change that pins it merges.

## Merge order

Changes no gitlink, but the changed actions are release inputs of Home and of the private release, so the merge
publishes Home and runs a full private release, the first production use of the check. Merge on a weekday outside the
private release admission windows and the weekly phases. Open parent branches that pin a private commit not yet on
its `main` turn red at the `pin` job after this merges; landing the private change and re-running clears it.

## Evidence

- Local: `test_private_checkout`, `test_private_catalog`, `test_bazel_ci`, `test_composite_actions`,
  `test_reconcile_workflow` and `test_worker_release_workflow` pass. The new test serves a synthetic repository whose
  `main` holds two of three commits: both are checked out after two fetches, the third and an absent commit are
  refused with `PRIVATE_CHECKOUT_NOT_ON_MAIN` after one fetch and leave no destination, key or scratch directory.
  Another runs the final private job's script: a branch push passes only with a successful `pin` job.
- All but one of the parent pins merged since 2026-11-25 were on the private `main` when they merged; one 2026-11-29
  merge pinned a branch commit that the next merge replaced within the hour. Production jobs would now refuse a
  re-run at that one parent commit. The current pin is on the private `main`.

- Branch run: the new `pin` job passed against the real private repository (the current pin is on its `main`), and
  Private Bazel and `CI gate` passed. The last commit only archives this file.

## After release

- The `main` run's private release and Home release pass their private checkouts with `branch: main`, and the
  same-SHA `Personal cloud reconcile` is green; a refusal prints only the fixed code.
- Rollback: revert this change; the action input and its callers go back together.
