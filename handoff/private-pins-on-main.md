# Production jobs take only private commits already on the private main branch

Branch: claude/project-thread-ahgvcp
Status: in-progress
Updated: 2026-12-04

## Done

- `.github/actions/private-checkout` takes a required `branch` input. `main` first fetches the private repository's
  `main` history into a scratch repository inside the step's temporary directory and refuses a pinned commit that
  history does not contain, with the fixed code `PRIVATE_CHECKOUT_NOT_ON_MAIN`, before anything is checked out.
  `any` keeps the earlier behaviour. Both fetches share the existing quiet, retried fetch and its fixed error codes.
- The private release workflow and the `private-catalog` action (Home release and resource reconciliation) use
  `main`; the Private Bazel checks use `any`, so a branch can still be checked before its private commit lands.
- Docs: [CI/CD](../docs/ci-cd.md#private-checks), [Bazel](../docs/bazel.md) and AGENTS say to land the private commit
  on its `main` before the parent change that pins it merges.

## Remaining

- Branch `CI gate` green on the final commit, then archive this file and merge.

## Merge order

Independent of other open work. It changes no gitlink and deploys nothing by itself.

## Evidence

- Local: `test_private_checkout`, `test_private_catalog`, `test_bazel_ci`, `test_composite_actions`,
  `test_reconcile_workflow` and `test_worker_release_workflow` pass. The new test serves a synthetic repository whose
  `main` holds two of three commits: both are checked out after two fetches, the third and an absent commit are
  refused with `PRIVATE_CHECKOUT_NOT_ON_MAIN` after one fetch and leave no destination, key or scratch directory.
- Every parent pin merged since 2026-11-25 already pointed at a commit on the private `main` when it merged, so
  the requirement matches how pins land today.

## After release

- The next private release or Home release passes its private checkout; a refusal prints only the fixed code.
