# Pin private application weekly concept-guard toggle

Branch: feat/weekly-concept-guard-toggle
Status: merged
Archived: 2026-12-06

## Done

- Pins the `private` gitlink to private `main` containing the optional default-ON same-concept guard toggle on the weekly training schedule, allowing intentional cross-concept promotions when temporarily disabled and manually re-enabled from the schedule settings UI.
- Details and verification notes remain in the private repository's archived handoff file.

## Merge order

- Merged the private pull request after parent branch CI private test shards 0/1/2 passed; this commit updates the `private` gitlink to the merged private `main` commit for squash-merge on `main`.

## Evidence

- Local private proto, backend, web, Worker, deploy, bundle-budget, and handoff Bazel checks passed (`221/221`).
- Parent branch CI (`Changes`, `Prepare private verification`, `Bazel (python)`, `Plan and check private targets`, and `Private Bazel` shards 0/1/2) passed prior to merging the private pull request.

## After release

- Confirm `CI and deploy`, private release, and same-SHA `Personal cloud reconcile` succeed on `main`.
- Confirm the new default-ON guard toggle renders in the private application's schedule settings UI and functions as expected.
- Rollback: pin back to the previous private revision (additive optional schedule field; no storage migration).
