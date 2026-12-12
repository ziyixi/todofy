# Tasks Mac: the menu bar follows Focus, whole rows click

Branch: claude/project-thread-pidcuk
Status: merged
Archived: 2026-12-12
Updated: 2026-12-12

## Done

- The menu bar window is Focus in small and reads the same PlanningModel as the Focus page: today's steps in queue
  order (drag onto another step to reorder, Complete, Start and Remove on hover, a click opens the step), the session
  (ring with the time left, Pause or Resume, Done, Stop, the away question), before a session the first step with the
  timer kind (25 min, 50 min, count up; shared with Focus and kept on the Mac) and Start. Today's tasks left it.
- Add step replaces the menu bar's add task: type and press Return; the step joins today's queue under the task in
  focus (the session's, else the first queued step's, else the week's first commitment), which a chip changes (or
  makes it a quick task); an estimate chip (15/30/60/90, 30 by default). Parity `mac.quick-add` now names it.
- The menu bar item draws its own template icon: a ring that fills as the day's steps get done (a check when all
  are) with the open count; while a session runs, the pomodoro's ring with the time left; a break counts down.
- A pomodoro whose time is up now finishes on the Mac too (the web's usePomodoroFinish), posts a notification and
  starts a break of a fifth of its length that only this Mac keeps (Start next, Skip break).
- Task details open with Planning unfolded (`tasks.details.planning-folded`, default false); the web never folded it.
- Rule MAC-HIT-AREA (`tasks/mac/scripts/check_hit_areas.py`, `//tasks/mac:hit_areas_test` in `//tasks/mac:check`):
  no `.buttonStyle(.plain)` (`.kitBare` makes the whole label the target), a hovered view either is a button, a
  style's shaped label, or has `.contentShape` and `.onTapGesture`, taps get a content shape, and every ButtonStyle
  shapes its label. Fixed: sidebar rows, label and filter rows, steps and subtasks in details, Focus rows and
  records, the Focus title, the Mail header row, the menu bar rows. Root views default to `.kitBare`, and
  MAC-CONTROLS now also counts `.controlSize(` (stock controls).

## Verification

- Mac compile (SwiftPM) and Xcode build and tests on the macOS runner; 2× snapshots against `preview.py`: menu bar
  running, with Add step typed, on a break, before a session, the icons; task details with Planning open.

## Left

- Merge, then check the release installs and the menu bar in the real app.
