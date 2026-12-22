# The Newsletter console: the archive's state, and four pages that show one thing at a time

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

The archive:

- `newsletter.ui.v1` has `GetArchiveStatus` (`GET /api/v1/archiveStatus`) in place of `GetBackupStatus`: every issue's
  copy, the materials' by day, and what failed, from the outcome the archive consumer recorded in the engine's own
  database. An issue carries its copy as `Edition.archive`. The messages about the Notion copy are retired
  (`proto/retired.json`); the engine and the console are the only two sides and release together.
- A copy counts as out of date by the consumer's own fingerprint: the pure parts of `notes_archive.py` are module
  functions that both use (`newsletter/src/newsletter/console_archive.py`).
- The console's 备份 page answers whether everything reached the notes: the newest stored issue, how many there are, a
  calendar with one cell a day, the materials by day, the last issues, and the materials that failed. No page of the
  console names Notion any more; Home's words about the two Newsletter entries changed with it.

The other pages, each "all of them, then one":

- 期刊 is a feed of stories in cards with a picture (the story's own chart, or one drawn for its subject), and a story
  opens in one window. `ListEditions` answers each story's chart, first reference and number of references.
- 运行记录, 模型 and 来源 are a chart over time or directions with short lists under it instead of long pages, from the
  shared parts of `packages/ui-charts`. `ListRuns` answers every run and `SummarizeModelUsage` any range of issue
  dates; both read the whole history with a few summed queries (`newsletter/src/newsletter/console_history.py`).
- A run's own page shows one kind of record at a time under its timeline.

## Not done here

- The engine still holds the code that wrote to Notion (`notion_sync.py`, `notion_api.py`, `notion_reconcile`, two Ops
  operations and Home's words for them). It has not run since 2026-12-09.

## Checks after the merge

- The console's 备份 page shows the last daily issues as stored, and nothing as failed.
- 期刊, 运行记录, 模型 and 来源 open with the real history, on a phone too.
