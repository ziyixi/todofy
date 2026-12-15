# Private notebooks pin research SDK 2.11.0

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- Private gitlink: after the pandas 3 change ([archive](2026-12-15-pandas-three.md)), the private notebooks that
  install the locked environment ([archive](2026-12-15-notebook-environment.md)) pin research SDK 2.11.0 at that
  change's merge commit on main, so they run the SDK built for the locked pandas (private repository handoff).

## Evidence

- The private package's tests pass locally on this main; this PR's Private Bazel shards run them again.
