# Pin a new private batch-job application's base

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds a third private application: batch jobs on the VPS with
  their own gateway Worker, the Model Router caller `private-jobs` and a backup bucket with a second copy.
- `private-ops.yml` offers its three operations (`graph-infra-plan`, `graph-infra-apply`, `graph-release`);
  `private-release.yml` shows the infra plan fingerprint for the first two, as for the other applications.
- `private_diagnostics.py` allows the new fixed job codes its jobs can log (`object_refused`,
  `store_newer_than_engine`, `chain_broken`, `digest_mismatch`, `secret_missing`, `gateway_url_invalid`,
  `deadline`, `internal`), so a failed release names one as `STEP,JOB_<CODE>,FAILED`.

## Remaining

- Merge the private PR first, then move this gitlink to its merge commit and merge on a green `CI gate`.

## Merge order

After the private PR. Model Router's `private-jobs` caller (#395) is already merged.

## Evidence

- Local: the private diagnostics, private release workflow and Bazel CI workflow tests; the private side's own
  checks are listed in its PR.

## After release

- `private-admin.yml` `k3s-plan`/`k3s-apply` of `private/k3s/release-identity`, then `graph-infra-plan`,
  `graph-infra-apply` with the reviewed plan, then `graph-release`.
