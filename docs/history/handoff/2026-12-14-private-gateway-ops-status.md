# Pin a private gateway's ops path as an ops-v1 status

Branch: claude/project-thread-v5wi3j
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The private gitlink moves to the private change that makes a private application's public ops path answer a
  contracts/ops-v1 `OpsStatus` with status 200 (its signals with severities and metrics, and its backup, second copy
  and drill counters), and has its catalogue entry read it with `body = "ops_v1"`. Before, any signal answered 503,
  so Home's plain probe showed a hold by design as a critical item with no evidence. Details are in the private
  repository's handoff file.

## Remaining

- None here. The private lane regenerates Home's private catalogue from the pinned commit; the check after its
  release is in the private repository's handoff file.

## Merge order

After the private PR (merged); the gitlink is the private squash merge commit.

## Evidence

- Private gateway and catalogue tests pass locally; the parent's `completeness.py --private` reports complete.
