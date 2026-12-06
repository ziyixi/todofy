# Pin private application runtime recovery and default experiment folding

Branch: agy/private-runtime-recovery-and-ui-fold
Status: ready-to-merge
Updated: 2026-12-06

## Done

- Updates the `private` gitlink to include two fixes in the private application:
  - Unblocks terminal session-release confirmation by sharing the remaining timeout budget across release checks, probing outside the metadata lock within an extended owner RPC deadline, confirming unresolved terminal session releases on collector startup, and forwarding the refusal code cleanly through the Worker and console.
  - Defaults the private application's model lineage view to production and active-use entries only, folding research experiment branches behind an explicit expand switch and adding per-branch manual hide controls.
  - Prioritizes new releases over weekend freeze windows and in-flight phases in both the private lane admission step (`.github/scripts/private_lane.py`) and the private release script, while keeping release-lock concurrency protection and admission telemetry intact.

## Remaining

- Wait for parent branch `CI gate` to pass, then archive the private handoff, merge the private pull request, point the gitlink at its merge commit, archive this handoff, and squash-merge on `main`.

## Merge order

- Merge the private pull request first after branch `CI gate` is green, then update this pin PR to the private merge commit and squash-merge on `main`.

## Evidence

- Local Bazel checks on the private application's backend, Worker, and web suites passed (`16/16` targets), including lint, formatting, browser checks, and Worker bundle budget (`127,048 B` gzip-9).
- Details stay in the private repository's handoff file.
- Branch CI on this pull request runs the selected private checks and `CI gate`.

## After release

- Check the `main` release workflow and same-SHA `Personal cloud reconcile` both pass.
- Verify the private application clears the unconfirmed terminal session record on startup and opens its lineage view with experiment branches folded by default.
- Rollback: pin back to the previous private revision (no storage schema change).
