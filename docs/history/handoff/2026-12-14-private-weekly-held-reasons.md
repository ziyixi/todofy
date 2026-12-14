# Pin a private application's one-run held check and its public counts

Branch: claude/project-thread-3qzqb2
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The private gitlink moves to the private change that lets the private application's daily held check judge every
  held item not judged yet in one run (no fixed share a day), and adds two numbers to its public health answer's
  quality signal while its promotion breaker is on: how many of the current version's held items are judged, and
  their precision (details in the private repository's handoff file). The private side now sits on the private
  main's own move of that answer to an ops-v1 status.

## Remaining

- None here. The checks after its release are in the private repository's follow-up file.

## Merge order

After the private PR, which merged first. Another branch's pin reached main first with a private commit that
already contains it, so this branch kept main's newer gitlink and lands only this record.

## Evidence

- Second pin run: plan, check and all three private test shards passed; only the pinned-commit-on-private-main
  requirement failed, as it does before the private PR merges. The pin then moved to the private branch merged with
  the private main (local private tests pass); on that pin the plan, check and all three private test shards passed
  again, after a merge of main brought the shared retention cases' visibility.
