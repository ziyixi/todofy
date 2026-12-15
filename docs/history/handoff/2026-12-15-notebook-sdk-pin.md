# Private notebooks pin research SDK 2.11.0; the private release reads compare status from page 2

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- Private gitlink: after the pandas 3 change ([archive](2026-12-15-pandas-three.md)), the private notebooks that
  install the locked environment ([archive](2026-12-15-notebook-environment.md)) pin research SDK 2.11.0 at that
  change's merge commit on main, so they run the SDK built for the locked pandas (private repository handoff).
- Private gitlink: the private release's ancestry checks read a GitHub compare answer's second page
  (`?per_page=1&page=2`). The first page also lists up to 300 changed files with patches; after a busy morning it
  passed the private request reader's 1 MB cap, so every private lane release failed with only the generic
  publication failure and could not record a newer receipt. The desired-state reader already reads page 2.

## Evidence

- The private package's tests pass locally on this main; this PR's Private Bazel shards run them again.
- The release's receipt check, run locally against the live API with the failing inputs, failed on the truncated
  answer before the change and reads the last green release's receipt after it. The next private lane run after
  this merges is the live check.
