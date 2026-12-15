# Tasks: web and Mac pages laid out alike, GTD and Goals on the shared type scale

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- Mac Focus follows the web's layout: the header with the date and zone, Completed, the day's navigation and View
  statistics, the hero, the summary row (total, steps, not estimated, logged; Timer and Pause when away), the cards
  (Now, Up next, Start, the area stripe) and the Completed and Other time sections. Mac Plan: the week label
  "Week N · from …", Unassigned, Committed, the reset note, hover-only Complete and Start, the shared area colours.
- The web's Focus and Plan titles sit where the list pages' do (planning-ui `.plus-root` top padding 22).
- GTD and Goals draw every text in shared roles (`tasks/parity/fixtures/ui.json` `type`: section-title, page-*,
  chart-label, metric-value, ring-value); `ui-spec.test.ts` refuses any other size in gtd.css, gtd-time.css and
  goals.css, and the Mac `UiSpecTests.testRolePagesSizeTextByRole` refuses a point size on a text line in the Mac
  GTD and Goals files (an icon may keep one). Mac GTD is the web's: three to two columns, Task progress rows,
  Completed by day, Time allocation, Routine, the Completion kinds, the Time view's stacked bars and month calendar
  (`TasksKit/GtdLogic.swift`); the sidebar marks GTD on its sub-pages (`Route.shows`).
- Mac Goals is the web's: tabs, result cards, the focus band, the definition column (floor, ceiling, notes,
  milestones, Recent progress) beside "Moving this forward this week" (the week's Bets, `GoalWeek`) and the
  supporting tasks with the web's spacing (`GoalSupport`).
- Mac Mail: categories, Refresh, then Delete shown as quiet text, the 880 column and the web's space above the
  list. Mac Upcoming: the list layout is the plain date-grouped list (overdue days first) the web shows, with the
  web's switcher row under the title (month, List or Board, previous week, Today, next week; element
  `lists/upcoming.switcher`); the Mac-only day cards are gone. Display reads "Display ⌄" as the web's menu button.
  List pages keep the web's 23 px under the header.
- The Mac timer bar reads the plan once on a page that has not, so its step, task and Complete show everywhere,
  as the web bar's one Plan read.

## Checks run

- Container: tsc, eslint and prettier on the changed web files; vitest `ui-spec.test.ts`; `check_ui.py` (lock
  re-recorded; focus, mail and kit Mac-only, shell web-only, each with its reason), `check_features.py`,
  `check_native_controls.py`, `check_hit_areas.py`, `check_appear_state.py`.
- Mac: `swift build`; `swift test --filter "GtdLogicTests|PlanLogicTests|DatesTests|UiSpecTests"` (18 pass);
  preview snapshots at 1440 × 900 against the stand-in and `check_surfaces.py --reports` (pass), compared page by
  page with the web's screenshots (Goals, GTD overview, completion and time, Focus, Plan, Mail, Today, Upcoming
  list and board).

## After merge

- Nothing for the owner: the Mac app builds from main as usual.
