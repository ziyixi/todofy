# Pin private application weekly concept-guard toggle

Branch: feat/weekly-concept-guard-toggle
Status: in-progress
Updated: 2026-12-06

## Done

- Pins the `private` gitlink to the private application branch adding an optional default-ON same-concept guard setting to the weekly training schedule, allowing intentional cross-concept promotions when temporarily disabled and re-enabled manually from the schedule settings UI.
- Details and verification notes remain in the private repository's handoff file.

## Remaining

- Wait for parent branch CI (`CI gate` and private test shards) to pass.
- Archive the private handoff, merge the private PR, update the `private` gitlink to private `main`, archive this handoff, and squash-merge to `main`.

## Merge order

1. Merge the private pull request after parent branch CI passes.
2. Update the `private` gitlink to the private `main` merge commit and squash-merge this PR.

## Evidence

- Local private proto, backend, web, Worker, deploy, bundle-budget, and handoff Bazel checks passed (`221/221`).

## After release

- Confirm `CI and deploy`, private release, and same-SHA `Personal cloud reconcile` succeed on `main`.
- Confirm the new default-ON guard toggle appears in the private application's schedule settings UI and functions as expected.
- Rollback: pin back to the previous private revision (additive optional schedule field; no storage migration).
