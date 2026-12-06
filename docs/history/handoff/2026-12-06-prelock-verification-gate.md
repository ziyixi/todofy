# Pin private application pre-lock verification gate

Branch: feat/prelock-verification-gate
Status: merged
Archived: 2026-12-06

## Done

- Pins the `private` gitlink to private `main` containing the opt-in pre-lock and pre-pin verification gate and shared model primitives in the private application.
- Details and verification notes remain in the private repository's archived handoff file.

## Merge order

- Merged the private pull request after parent branch CI private test shards 0/1/2 passed; this commit updates the `private` gitlink to the merged private `main` commit for squash-merge on `main`.

## Evidence

- Local private backend, package, web, Worker, deploy, and handoff Bazel checks passed (`222/222`).
- Parent branch CI (`Changes`, `Prepare private verification`, `Bazel (python)`, `Plan and check private targets`, and `Private Bazel` shards 0/1/2) passed prior to merging the private pull request.

## After release

- Confirm `CI and deploy`, private release, and same-SHA `Personal cloud reconcile` succeed on `main`.
- Confirm gated revisions enforce pre-lock and pre-pin verification while existing ungated revisions remain unaffected.
- Rollback: pin back to the previous private revision (opt-in revision metadata gate; no storage migration).
