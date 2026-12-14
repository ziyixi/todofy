# Tasks start-ahead field opens in the right unit

Branch: claude/project-thread-ivujgt
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Mac: saved whole weeks opened with the days in the box beside "weeks" (7 days read "7 weeks"). The number box took
  its first value before the field's onAppear turned the unit to weeks, and nothing redrew it. `StartAheadField` (own
  file now) chooses the unit as the view is made and reads days and unit in body; the unit then changes only when
  picked, so typing 7 or 14 in days stays in days.
- Both clients read days, number and unit through one rule: `StartAhead` (TasksKit) and `tasks/web/src/start-ahead.ts`,
  pinned by `tasks/parity/fixtures/start-ahead.json` (both reported flows included). The web box now drops fractions.
- New Xcode test target `TasksViewTests` draws the field in a window and reads the box back; the kit no longer needs
  `Theme` (`KitSwatch.color`), so the target compiles `Views/Kit` on its own.

## Remaining

- None on the branch: the Mac release follows from `main` (Tasks Mac app workflow).

## Evidence

- On a Mac (SwiftPM scratch, no xcodebuild): the view test fails on the old field (box "7" and "14" for 7 and 14
  days) and passes on the new one; TasksKit tests and the app build pass.
- PR 647: `CI gate` and the Tasks Mac app build (which runs `TasksViewTests` on the macOS runner) green on the branch.
  One browser shard first failed installing system packages (an apt mirror answered 403) and passed on its re-run.

## After release

- Open a task with a 7-day start window in the installed app: the field reads 1 weeks.
