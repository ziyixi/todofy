# One shape for new backup panels

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `proto/README.md` HTTP API conventions: a new backup panel takes `storage.ui.v1`'s `BackupStatus`, `BackupRestore`
  and `BackupTableCount` shape, which describes what `packages/backup-kit` records; the published UI APIs keep theirs.
- This replaces the review's planned `proto/common/backup/v1` (C7). The six UI APIs that show a backup (Home, Storage,
  Watch, Mailsort, Newsletter console, Todofy) differ in field types (string vs Timestamp times, phase string vs enum),
  and FILE-level `buf breaking` refuses a type change, so a common package would have no user until a v2 API.

## Next

Carried by the next branch's own handoff:

- None. A UI API that moves to a new major version takes the shape then.

## Merge order and checks

- After the deploy-vars core PR. Documentation only; nothing releases.
