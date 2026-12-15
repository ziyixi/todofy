# Tasks web: browser specs end their Focus sessions; planning-ui drops addToDay

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- All browser specs share one dev server. A Focus session left running by one test kept Plan and Focus mounted
  behind the next tests' pages (by design: the timer bar and its Complete need Plan's data), so `mail` failed after
  `idle-pause` with Plan and focusDays reads it never made itself. `stopTimer()` in `test/browser/planning-stub.ts`
  ends a running or paused session; the four specs that start sessions (`focus-time`, `idle-pause`, `mini-timer`,
  `plan-completion`) call it after each test.
- planning-ui's `addToDay` action had no caller once Plan and Focus stopped carrying their own task editor; removed
  from `model.ts`, `api.ts` and the test fixture. Tests that used it move a step from no day with `moveTaskToDay`,
  which sends the same MoveFocusStep.

## Checks

- planning-ui vitest (315), ESLint, tsc; `check_ui.py`, `check_features.py`.
- Playwright: the four session specs, then `mail` and `request-counts`, in one server (24 passed); the whole suite
  once (171 passed; `task-touch` failed in the run and passed alone).
