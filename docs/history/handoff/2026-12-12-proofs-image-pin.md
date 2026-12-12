# Pin a private application whose machine proofs can start, and that says what its last proof check came to

Branch: claude/proofs-image-pin-1797094578
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- The private gitlink moves to the private commit that runs the private application's scheduled jobs on a glibc
  variant of the same official Python image: its pinned proof toolchain is a glibc build, which the musl variant
  could not start, so every scheduled proof check failed at once and recorded nothing.
- The same commit keeps what each proof check came to (recorded, parked, out of time, or failed with its error)
  beside the store and shows it on the owner's rules view, so such a failure no longer hides in a job log.
- The same commit sends the owner's rules view again as soon as a proof check has written its results, so they
  show the same night instead of with the next page run.
- The pin also carries the earlier private commits that let the owner's rules view say why the last proof check
  wrote nothing (the same commits another open pin PR carries).
- The private commit is on the private main (squash merge) before this PR merges.

## Remaining

- None in this repository.

## Merge order

After the private PR.

## Evidence

- Both image variants unpacked locally: the proof toolchain fails to start on the musl one and compiles the rules
  library in seconds on the glibc one; the private application's engine suite and its build targets pass locally.

## After release

- The private application's next scheduled page run records its first proof and conflict results.
