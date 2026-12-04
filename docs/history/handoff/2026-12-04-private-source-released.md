# Home reads the newest released private source

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-04

## Done

- `.github/scripts/private_source.py` finds the newest released private source on a parent source's history: the
  newest private deployment record that a workflow wrote, whose newest status is a success (or inactive after its own
  success), whose parent is that source or one of its ancestors and whose parent's gitlink pins the recorded private
  commit. GitHub reads are GET-only, refuse redirects and retry 429, 5xx and transport failures twice (2 s, 5 s). A
  malformed record or one that pins another commit fails closed; output is fixed `PRIVATE_SOURCE_*` codes and SHAs.
  `pending` (for a later change) treats any failure as pending.
- `private_catalog.py revision` takes `--source gitlink|released` (default gitlink), `--source-sha` (must be the
  checked source's HEAD) and an exact `--revision`; `generate --revision` requires the private checkout to be that
  commit. The PR gate of the private check still uses the gitlink.
- The private catalogue action gains `source`, `github-token` (only its first step sees it), `source-sha` and
  `revision` inputs and a `revision` output. The checkout keeps `branch: main`.
- `worker-release.yml`: Home's catalogue step reads the released source at `steps.source.outputs.source_sha`; a repair
  passes the receipt's recorded private commit, or reads that source's gitlink for an older receipt. The record step
  passes the step's revision as `RELEASE_PRIVATE_SOURCE`. New input `require_ci_success` (default false, no caller
  yet) makes `prepare --require-ci-success` require the newest completed main push or dispatch CI run at the source
  to have succeeded (`RELEASE_CI_NOT_GREEN`).
- `control.py`: Home's receipt evidence gains `private_sha` (`RELEASE_PRIVATE_SOURCE_INVALID` when missing or not a
  full SHA; no other app takes one); `prepare` outputs Home's recorded `private_sha` for a repair or a receipt
  completion, and a receipt completion copies the saved value.
- `personal-cloud-reconcile.yml` inventory reads the released source at the context's `source_sha`.
- `private_source.py` is in Home's release target and exported from `.github/scripts`. Docs: `docs/ci-cd.md`,
  `tools/cloud-release/README.md`, Home's setup and design, `docs/dashboard-state.md`.

## Remaining

- None on this branch. The checks after the merge are in `handoff/private-source-released-acceptance.md`.

## Merge order

After the guarded-path check pin (P5 orders 1 and 2). Weekday merge before the weekly freeze; no `Release-All`
trailer: the recipe change does not alter what other Workers deploy, and Home releases for its own change.

## Evidence

- Direct runs: the `.github/scripts` modules touched (`test_private_source`, `test_private_catalog`,
  `test_worker_release_workflow`, `test_reconcile_workflow`, `test_composite_actions`, `test_private_revision`) and
  `tools/cloud-release/tests` pass.
- Release selection by `bazel query`: Home (`//dashboard:release`) for its own inputs, and the shared Worker recipe
  (`control.py`, `worker-release.yml`), which releases only the canary and runs the others' check-only preflight.
- Branch CI on the rebased head (base `f7f97344`): `CI gate` green; Changes built Home's and Newsletter console's
  Worker archives (Home for its own inputs, the canary for the recipe); Private Bazel printed `GUARDED_PATHS_OK` and
  `PRIVATE_PLAN_SUMMARY mode=skip count=0 total=229 release=false verified=false`; the pin job passed.
- Before the merge: the newest `dashboard` deployment record (at `f7f97344`) reached success before it went inactive,
  so no receipt completion was pending; the newest private release record at that parent names private `3a020080`.

## After release

- Rollback: first complete any pending Home receipt through the reconcile `record` operation, or confirm that the
  newest `dashboard` deployment record is a success; the reverted record step cannot complete a pending receipt that
  carries `private_sha`. Then revert the squash commit; Home and reconcile read the gitlink again and repairs use it.
  Completed receipts that carry `private_sha` stay valid.
