# The visibility ratchet fails only when public grants rise

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `.github/scripts/test_visibility.py` treats `visibility_baseline.json` as a ceiling per owner: a count above it
  fails as before; a count below it passes and prints the owners that fell, with the `--write-baseline` command that
  keeps the gain. Two branches that each narrow the same owner and each lower its ceiling now merge into a green main
  (an exact match failed there although neither branch was wrong).
- AGENTS.md and docs/bazel.md describe the ceiling.

## Unchanged

- The baseline file, its format and the counting. A rise still needs its reason in the PR.
