# Pin a private application's faster seeding

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `private` points at the private branch commit that lets a private batch application finish its seed sooner: it
  compares each new name with a short list of likely matches instead of every stored one, sends its embedding calls a
  few at a time, cuts every seed document in one run, and keeps going after a budget-paced round once that round has
  settled. The parent's code is unchanged: no new release step or job code leaves the private boundary.
- The private PR merged; `private` points at its merge commit on the private main.

## Remaining

- None.

## Merge order

The private PR first, then this one.

## Evidence

- Private plain runs: engine and deploy tests pass (details in the private handoff).
- First parent CI round on the branch commit: 32 private targets planned and all three test shards passed; only the
  pin-on-main requirement failed, as expected before the private merge.

## After release

- None in the parent; reading the private application's next run is a private follow-up.
