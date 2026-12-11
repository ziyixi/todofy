# Pin the private application's registry sources

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- `private` points at the private branch commit that adds two public registries to a private batch application's
  sources (owner decision 2026-12-11: research and legal-entity registries, beyond companies). Both are read without
  an account or key. The parent's code is unchanged: no new release step or job code leaves the private boundary.
- The private PR merged; `private` points at its merge commit on the private main.

## Remaining

- None.

## Merge order

The private PR first, then this one.

## Evidence

- Private plain runs: engine and deploy tests pass (details in the private handoff).
- First parent CI round on the branch commit: 24 private targets passed; only the pin-on-main requirement failed, as
  expected before the private merge.

## After release

- None in the parent; reading the private application's next run is a private follow-up.
