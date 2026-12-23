# Use distinct module and test names on case-insensitive filesystems

Branch: codex/mac-source-names
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

Rename the Requests component and the three UI test files whose basenames differ from TypeScript files
only by case and extension. The component has a single import to update. No logic, checks or snapshots change.

On the previous tree the dashboard dependency failed to bundle because the Requests import resolved to
the data module. Two console tests were also absent from the TypeScript project on a case-insensitive disk.
All nine focused targets passed without cached results, including both built UIs, unit tests, lint and types.
Follow the normal checks after merge.
