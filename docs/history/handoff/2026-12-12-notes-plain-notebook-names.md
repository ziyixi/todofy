# Plain notebook names in the notes service

Branch: claude/project-thread-zed504
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- The private notes gateway knows its notebooks by plain names instead of a two-digit zone at the front of the name,
  with the same read and write policy, and renames a zoned notebook in place (same ID) at its release.
- `proto/notes/v1` comments and the Personal MCP `notes_search` description no longer speak of zones.
- `private` points at that private merge commit.

## Remaining

- None.

## Merge order

1. Private PR, then this pin.

## Evidence

- The private gateway's unit tests pass locally (76/76); the parent CI runs the full private suite on this branch.

## After release

- Dispatch the notes release on `main` once the whole `CI and deploy` run for the pin is green; its `archive_layout`
  step renames the live notebooks.
