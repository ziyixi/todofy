# Pin a private application's weekly run memory and release catch-up

Branch: claude/project-thread-3qzqb2
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- The private gitlink moves to the private squash merge commit of the change that gives a private application's weekly run more memory, lets a
  release start that run again after a failed scheduled turn, and has the other scheduled runs give it their turn
  (details in the private repository's handoff file).
- `tools/bazel/ci/private_diagnostics.py`: the release's new step `weekly` may leave the private output boundary.

## Remaining

- None in this repository. After merge, the Private lane's release starts the failed weekly run again; Home's
  workload item for it closes once the run succeeds (checked in the same thread).

## Merge order

After the private PR.

## Evidence

- Local: `tools/bazel/ci/test_private_diagnostics.py` passed.
- The first pin run (gitlink at the private branch head): private plan and all three private test shards green;
  only the two checks that need the private commit on the private main failed.
