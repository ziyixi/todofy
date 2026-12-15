# Release ledger v2

What the VPS release daemon's ledger does with each call. The daemon (`platform/src/personal_cloud/deployment`) writes
every release into one SQLite ledger (`store.py`'s `Store`) before it touches the cluster: Actions creates and resumes
releases, the controller moves the active release one checkpoint at a time, stops it when something fails and may send
a stopped release back to what its workloads deploy, and reconciliation repairs from the newest ready release. The
rules and what they guarantee live in one Lean file, [ReleaseLedger.lean](ReleaseLedger.lean). Nothing is generated
from Lean: the store stays hand-written and replays the traces Lean exports.

## Rules

`step` gives the answer to each call and the ledger after it:

- **create** a release: a retry with the body it was created with answers the same release and changes nothing (also
  once it went back: the release client then reads `RELEASE_ROLLED_BACK`); another body for the same release, or a
  creation identity already used, is `RELEASE_CONFLICT`; a new release waits (`RELEASE_HELD`) while any release is
  not ready, held and failed ones included.
- **checkpoint** (the controller, on the active release only): a new phase and checkpoint, the revision up by one;
  `ready` at `done` when verified.
- **hold** (the controller): `held` or `failed`, at the checkpoint it reached.
- **resume** (Actions, or the controller itself after the retry time its intent declares, naming the revision it read
  as the etag): a retried continuation identity answers the same,
  or `RESUME_CONFLICT` if it named another release or revision; then `RELEASE_NOT_FOUND`, `ETAG_MISMATCH`, and
  `RELEASE_NOT_HELD` unless the release is held or failed; it goes back to `accepted` at the same checkpoint.
- **roll back** (the controller, naming the revision it read and the checkpoint to carry on from): `RELEASE_NOT_FOUND`,
  `ETAG_MISMATCH`, then `RELEASE_NOT_HELD` unless the release is held or failed, never went back, is no repair, and
  all its workloads deploy one source that is not its own. It then deploys that source (each workload's target in its
  newest ready release) under the same identity and creation identity, keeps the body it was created with, and is
  `applying` at that checkpoint. When the controller sends a release back is its own choice (`Controller._roll_back`:
  after `release.rollback_after` continuations, stopped while installing, applying or verifying images).
- **reconcile** (naming the newest release and its revision): a retried reconciliation answers the same, or
  `RECONCILE_CONFLICT` for different input; it must name the newest release at its current revision
  (`RECONCILE_PLAN_CHANGED`), that release must be ready and none unfinished (`RELEASE_HELD`); a repair appends a new
  release planned from it, unless its identity is already a release or a creation identity (`RECONCILE_CONFLICT`).

A workload's deployed source (`Store.accepted_targets`) is its newest ready release's.

## Guarantees

For every sequence of calls from an empty ledger (Lean proofs, not samples):

- `run_settled`, `run_one_outstanding`: every release but the newest is ready, so at most one is ever unfinished.
  The daemon never runs two releases.
- `ready_stays`, `created_frozen`: a ready release stays ready, and no call removes a release or changes its identity
  or the body it was created with.
- `bodies_frozen`, `rollBack_deployed`: only a rollback changes the body a release deploys, only of a stopped release
  that never went back (so at most once), and only to the source every one of its workloads deploys at that moment.
- `accepted_stable`, `finish_newest`: what a workload counts as deployed changes only when a release finishes, and the
  release that finishes is the newest one, so the deployed release never moves back to an older one; a rollback
  finishes a newer release on the earlier source.
- `create_replay`: a retried creation answers the same and changes nothing.
- `paired_gate_order`: the paired path freezes Newsletter's admission before applying anything and opens admission
  and its cron again before it finishes.

The premise the ledger cannot check: only the controller writes checkpoints, and only to `Store.active()`'s release
(`Controller.step`); only the controller sends a release back (`Controller._roll_back`).

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `ReleaseLedger.lean`), the workload
names and 300 traces (about 7,300 calls): three in four with every kind of call (retries, stale etags, reused
identities, holds, failures and rollbacks mid-path), one in four that lets releases finish one after another, stops
some, sends stopped ones back or continues them, retries creating one that went back and reconciles between them.
The controller's calls follow its real checkpoint path (paired: `begin` … `finish`; Codex gateway: `apply` …
`finish`), and a release it sends back carries on from `install_self` (paired) or `apply` (Codex gateway). The
paired path's `connector` checkpoint (the connector upgrade bridge's, between `unsuspend` and `finish`;
[connector-upgrade-v1](../connector-upgrade-v1/README.md)) is not in the traces, which go from `unsuspend` straight to
`finish`. That is safe for the ledger: like every checkpoint it is written only to the active release (the
premise above), in phase `verifying` like `unsuspend`, and it changes no deployed source; only the revision advances,
as with any checkpoint. After each call a trace gives the answer (`ok` and the release, or the error reason), every
release as `[id, phase, checkpoint, revision, base, source, from]` (`source` what it deploys, `from` the source it was
created with once it went back), the active and newest release and each workload's deployed source.

`//platform/tests/deployment:deployment_test_release_ledger_contract` replays every trace on a fresh `Store`, calling
it the way `Controller` and the release client do, and compares everything after every call.

Before writing the cases the exporter checks they have teeth: ledgers that let two releases run, let a retried
identity replace its body, resume a release that is not stopped, resume from a stale etag, treat a reused continuation
identity as new, never free the slot when a release finishes, repair while a release is unfinished, count a stopped
release as deployed, deploy the oldest ready release, send back a release that is not stopped, from a stale etag, a
repair, to its own source or to the oldest ready source, keep its own source when it goes back, or refuse a retried
creation of a release that went back each answer differently on at least one trace.

`bazel test //contracts/release-ledger-v2:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only). The store's test runs in the platform's
own `check`. The toolchain is Linux x86-64 only (`@lean_toolchain`), so these targets are skipped on other hosts.

## Versioning

Changing a rule is a new contract version (`release-ledger-v3`), with its own traces, while the store moves over.
Adding a trace or a broken ledger is not a rule change. Version 2 replaced version 1 (its `bodies_frozen` promised
that no body ever changes) in the same change that gave the store its rollback; version 1 is in the history.
