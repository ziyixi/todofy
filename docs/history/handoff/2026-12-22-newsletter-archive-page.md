# The Newsletter console says how the archive in the owner's notes stands

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `newsletter.ui.v1` has `GetArchiveStatus` (`GET /api/v1/archiveStatus`) in place of `GetBackupStatus`: every issue's
  copy, the materials' by day, and what failed, from the outcome the archive consumer recorded in the engine's own
  database. An issue carries its copy as `Edition.archive`. The messages about the Notion copy are retired
  (`proto/retired.json`); the engine and the console are the only two sides and release together.
- A copy counts as out of date by the consumer's own fingerprint: the pure parts of `notes_archive.py` are module
  functions that both use (`newsletter/src/newsletter/console_archive.py`).
- The console's 备份 page answers whether everything reached the notes: the newest stored issue, how many there are, a
  calendar with one cell a day, the materials by day, the last issues, and the materials that failed. No page of the
  console names Notion any more; Home's words about the two Newsletter entries changed with it.

## Not done here

- The engine still holds the code that wrote to Notion (`notion_sync.py`, `notion_api.py`, `notion_reconcile`, two Ops
  operations and Home's words for them). It has not run since 2026-12-09.

## Checks after the merge

- The console's 备份 page shows the last daily issues as stored, and nothing as failed.
