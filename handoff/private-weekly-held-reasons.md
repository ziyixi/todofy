# Pin a private application's one-run held check and its public counts

Branch: claude/project-thread-3qzqb2
Status: in-progress
Updated: 2026-12-14

## Done

- The private gitlink moves to the private change that lets the private application's daily held check judge every
  held item not judged yet in one run (no fixed share a day), and adds two numbers to its public health answer's
  quality signal while its promotion breaker is on: how many of the current version's held items are judged, and
  their precision (details in the private repository's handoff file). The private side now sits on the private
  main's own move of that answer to an ops-v1 status.

## Remaining

- Merge after the private PR, then repoint the gitlink to the private squash merge commit.

## Merge order

After the private PR.

## Evidence

- Second pin run: plan, check and all three private test shards passed; only the pinned-commit-on-private-main
  requirement failed, as it does before the private PR merges. The pin then moved to the private branch merged with
  the private main (local private tests pass).
