# Pin private application runtime recovery and default experiment folding

Branch: agy/private-runtime-recovery-and-ui-fold
Status: merged
Archived: 2026-12-06

## Done

- Updates the `private` gitlink to private `main`'s head containing three updates in the private application:
  - Unblocks terminal session-release confirmation by sharing the remaining timeout budget across release checks, probing outside the metadata lock within an extended owner RPC deadline, confirming unresolved terminal session releases on collector startup, and forwarding the refusal code cleanly through the Worker and console.
  - Defaults the private application's model lineage view to production and active-use entries only, folding research experiment branches behind an explicit expand switch and adding per-branch manual hide controls.
  - Prioritizes new releases over weekend freeze windows and in-flight phases in both the private lane admission step (`.github/scripts/private_lane.py`) and the private release script, while keeping release-lock concurrency protection and admission telemetry intact.

## Merge order

- The private pull request merged first after all branch CI test shards passed; this commit updates the `private` gitlink to its merge commit for squash-merge on `main`.

## Evidence

- Branch CI (`Changes`, `Prepare private verification`, `Bazel (node)`, `Bazel (python)`, `Plan and check private targets`, and `Private Bazel` shards 0/1/2) passed before merging the private pull request.
- Local Bazel checks on the affected private backend, Worker, web, deploy, and handoff suites passed, with Worker gzip-9 bundle size `127,048 B` and `handoff privacy: 0 findings`.
- Details remain in the private repository's archived handoff file.

## After release

- Check the `main` release workflow (`CI and deploy`, `Private deploy`) and same-SHA `Personal cloud reconcile` both pass.
- Verify the private application clears the unconfirmed terminal session record on startup and opens its lineage view with experiment branches folded by default.
- Rollback: pin back to the previous private revision (no storage schema change).
