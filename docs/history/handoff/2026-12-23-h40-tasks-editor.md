# Tasks editors and Focus

Branch: codex/h40-tasks-editor
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: tasks

## Done

- A label or project rename updates matching saved filter terms atomically, with revision checks. A shared project name still includes the other matching projects. A rename that would insert a filter operator is refused. The preview names missing labels and projects.
- The browser keeps a recurrence interval draft while typing and bounds it on blur. A failed reminder change restores the last confirmed value. Devices appear only after a successful read.
- Web and Mac open dated Focus links with Completed checked, including when all the time records belong to finished steps. A plain Focus visit still starts with Completed unchecked.

## Evidence

- Before the fix, synthetic Worker and client tests lost matching tasks after a rename, counted an unknown term as empty, restored a cleared interval as 1 and kept a rejected setting. The browser opened a GTD date with Completed unchecked.
- Uncached Bazel checks passed for the Worker, web unit, lint, types, UI, Mac source checks, parity, planning UI and CSS. Browser cases cover time records, notification failures and delayed loading, filters, recurrence and task dialogs. A held device read moved the phone sheet by 186 px before space was reserved. The sheet, setup and Close controls and scroll position now stay in place on open and reopen.
- Native Mac compilation and XCTest are for Mac CI.

## Merge order

- Independent of task history. Regenerate the screen lock from this change before merging the following refresh changes.

## After release

- Check Mac CI. Use synthetic tasks to verify a filter after renaming and a completed day's time records on both clients.
