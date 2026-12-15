# Tasks: web and Mac pages laid out alike, GTD and Goals on the shared type scale

Branch: claude/project-thread-3wxfzh
Status: in-progress
Updated: 2026-12-15
Area: tasks

## Done

- Mac Focus follows the web's layout: the header with the date and zone, Completed, the day's navigation and View
  statistics, the hero, the summary row (total, steps, not estimated, logged; Timer and Pause when away), the cards
  (Now, Up next, Start, the area stripe) and the Completed and Other time sections. Mac Plan: the week label
  "Week N · from …", Unassigned, Committed, the reset note, hover-only Complete and Start, the shared area colours.
- The web's Focus and Plan titles sit where the list pages' do (planning-ui `.plus-root` top padding 22).
- GTD and Goals draw every text in shared roles (`tasks/parity/fixtures/ui.json` `type`: section-title, page-*,
  chart-label, metric-value, ring-value); `ui-spec.test.ts` refuses any other size in gtd.css, gtd-time.css and
  goals.css. Mac GTD is the web's: three to two columns, Task progress rows, Completed by day, Time allocation,
  Routine, the Completion kinds, the Time view's stacked bars and month calendar (`TasksKit/GtdLogic.swift`).

## To do

- Mac Goals on the roles and the web's structure; the remaining page differences; lock, checks, PR.
