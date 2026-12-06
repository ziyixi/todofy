# Pin private application pre-lock verification gate

Branch: feat/prelock-verification-gate
Status: in-progress
Updated: 2026-12-06

## Done

- Pins the `private` gitlink to the branch adding an opt-in pre-lock and pre-pin verification gate and shared model primitives in the private application.
- Details and verification notes remain in the private repository's handoff file.

## Remaining

- Confirm parent branch CI private verification shards pass.
- Archive the private handoff and squash-merge the private pull request into private `main`.
- Update the `private` gitlink to the merged private `main` commit, archive this handoff, confirm parent `CI gate` passes, and squash-merge to `main`.

## Merge order

- Merge the private pull request only after parent branch CI private shards succeed, then pin the merged private `main` commit here before merging to `main`.

## Evidence

- Local private backend, package, web, Worker, deploy, and handoff Bazel checks passed (`222/222`).

## After release

- Confirm `CI and deploy`, private release, and same-SHA `Personal cloud reconcile` succeed on `main`.
- Confirm gated revisions enforce pre-lock and pre-pin verification while existing ungated revisions remain unaffected.
- Rollback: pin back to the previous private revision (opt-in revision metadata gate; no storage migration).
