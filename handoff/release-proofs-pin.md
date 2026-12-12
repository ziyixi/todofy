# Pin a private application whose release checks its machine proofs at once

Branch: claude/release-proofs-pin-1797096736
Status: in-progress
Updated: 2026-12-12

## Done

- The private gitlink moves to the private commit where the private application's release run checks its machine
  proofs too, within a short budget that keeps the release inside its time limit, so a release shows where the
  proofs stand at once instead of after the next scheduled run.

## Remaining

- Merge the private PR, then point this gitlink at its squash commit and archive this handoff.

## Merge order

After the private PR.

## Evidence

- The private application's engine tests and its deploy targets pass locally.

## After release

- The release's own page run records the first proof and conflict results.
