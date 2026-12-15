# Release ledger v1

What the VPS release daemon's ledger does with each call. The daemon (`platform/src/personal_cloud/deployment`) writes
every release into one SQLite ledger (`store.py`'s `Store`) before it touches the cluster: Actions creates and resumes
releases, the controller moves the active release one checkpoint at a time and stops it when something fails, and
reconciliation repairs from the newest ready release. The rules and what they guarantee live in one Lean file,
[ReleaseLedger.lean](ReleaseLedger.lean). Nothing is generated from Lean: the store stays hand-written and replays the
traces Lean exports.

## Rules

`step` gives the answer to each call and the ledger after it:

- **create** a release: a retry with the same body answers the same release and changes nothing; another body for
  the same release, or a creation identity already used, is `RELEASE_CONFLICT`; a new release waits
  (`RELEASE_HELD`) while any release is not ready, held and failed ones included.
- **checkpoint** (the controller, on the active release only): a new phase and checkpoint, the revision up by one;
  `ready` at `done` when verified.
- **hold** (the controller): `held` or `failed`, at the checkpoint it reached.
- **resume** (Actions, or the controller itself after the retry time its intent declares, naming the revision it read
  as the etag): a retried continuation identity answers the same,
  or `RESUME_CONFLICT` if it named another release or revision; then `RELEASE_NOT_FOUND`, `ETAG_MISMATCH`, and
  `RELEASE_NOT_HELD` unless the release is held or failed; it goes back to `accepted` at the same checkpoint.
- **reconcile** (naming the newest release and its revision): a retried reconciliation answers the same, or
  `RECONCILE_CONFLICT` for different input; it must name the newest release at its current revision
  (`RECONCILE_PLAN_CHANGED`), that release must be ready and none unfinished (`RELEASE_HELD`); a repair appends a new
  release planned from it, unless its identity is already a release or a creation identity (`RECONCILE_CONFLICT`).

A workload's deployed source (`Store.accepted_targets`) is its newest ready release's.

## Guarantees

For every sequence of calls from an empty ledger (Lean proofs, not samples):

- `run_settled`, `run_one_outstanding`: every release but the newest is ready, so at most one is ever unfinished.
  The daemon never runs two releases.
- `ready_stays`, `bodies_frozen`: a ready release stays ready, and no call removes a release or changes the body it
  was created with.
- `accepted_stable`, `finish_newest`: what a workload counts as deployed changes only when a release finishes, and the
  release that finishes is the newest one, so the deployed release never moves back to an older one.
- `create_replay`: a retried creation answers the same and changes nothing.
- `paired_gate_order`: the paired path freezes Newsletter's admission before applying anything and opens admission
  and its cron again before it finishes.

The premise the ledger cannot check: only the controller writes checkpoints, and only to `Store.active()`'s release
(`Controller.step`).

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `ReleaseLedger.lean`), the workload
names and 300 traces (about 7,300 calls): three in four with every kind of call (retries, stale etags, reused
identities, holds and failures mid-path), one in four that lets releases finish one after another and reconciles
between them. The controller's calls follow its real checkpoint path (paired: `begin` … `finish`; Codex gateway:
`apply` … `finish`). The paired path's `connector` checkpoint (the connector upgrade bridge's, between `unsuspend` and
`finish`; [connector-upgrade-v1](../connector-upgrade-v1/README.md)) is not in the traces, which go from `unsuspend`
straight to `finish`. That is safe for the ledger: like every checkpoint it is written only to the active release (the
premise above), in phase `verifying` like `unsuspend`, and it changes no deployed source; only the revision advances,
as with any checkpoint. After each call a trace gives the answer (`ok` and the release, or the error reason), every
release as `[id, phase, checkpoint, revision, base]`, the active and newest release and each workload's deployed
source.

`//platform/tests/deployment:deployment_test_release_ledger_contract` replays every trace on a fresh `Store`, calling
it the way `Controller` and the release client do, and compares everything after every call.

Before writing the cases the exporter checks they have teeth: ledgers that let two releases run, let a retried
identity replace its body, resume a release that is not stopped, resume from a stale etag, treat a reused continuation
identity as new, never free the slot when a release finishes, repair while a release is unfinished, count a stopped
release as deployed or deploy the oldest ready release each answer differently on at least one trace.

`bazel test //contracts/release-ledger-v1:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only). The store's test runs in the platform's
own `check`. The toolchain is Linux x86-64 only (`@lean_toolchain`), so these targets are skipped on other hosts.

## Versioning

Changing a rule is a new contract version (`release-ledger-v2`), with its own traces, while the store moves over.
Adding a trace or a broken ledger is not a rule change.
