# Tasks web and Mac: the follow-ups after the screen-by-screen check

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- Quick tasks have no stage. The Worker stores `none` (and no committed week) whatever a write names when the task
  is Quick, and reads a stored stage of a Quick task as none (`worker/src/planning.ts`). Migration
  `0012_quick_no_stage.sql` clears the stages old writes left on Quick tasks; `gtd_week_commitments` stays as
  history. Tests: `test/planning.test.ts` (read and write rules), `test/runtime/planning.test.ts` (the migration on a
  real SQLite file, and writes after a task turns Quick).
- Standalone and Quick tasks take no steps in the details dialog either (web `TaskChildren`, Mac
  `TaskChildrenSection`): one rule `takesSteps` (web `task-planning.ts`, Mac `PlanLogic`), cases in
  `parity/fixtures/execution.json`. Plan's Next steps, the Mac menu bar and the Goals page use the same rule.
- Plan cards say "N steps · M planned" in both clients (open steps; M = those on a day of the week shown). Web
  `outcomeStepsLine` (planning-ui), Mac `UiSpec.planCardSteps` + `PlanningModel.plannedThisWeek`; fixture
  `fixtures/ui.json` `planCard`. Both clients only load open tasks, so the Mac's old "n of m" always had n = 0.
- Weekly review sits at the end of Plan's toolbar on the Mac too (element `plan/review-button`).
- The Mac Goals page's supporting tasks do what the web's do: add a task for the goal, add a step to a task done in
  steps, complete a task or step (`Planning/GoalSupport.swift`; features `goals.related-tasks.add`, `.complete`).
  The web gained the same inline Add step (`GoalRelatedTasks.tsx`).
- The shared frame and controls are screens of the UI check: `shell` (web App.tsx, styles.css, Dialog.tsx,
  planning-ui App.tsx/styles.css; Mac RootView.swift, Theme.swift) and `kit` (`packages/ui-kit/src`, Mac
  `Views/Kit`). `[shared]` may hold only files that draw nothing (`check_ui.py`, self-test in `check_ui_test.py`).
- The stand-in API `tasks/mac/scripts/preview.py` answers a GTD report for the asked days, `dates:previewDate` for a
  few phrases, a key result's supporting tasks, and Plan's tasks with the steps Focus queues.

## Left

- Next on this branch after this PR merges (its own handoff file): Plan and Focus open the app's task dialog instead
  of planning-ui's own editor (web), as the Mac already does.

## Release and checks

- Migration 0012 runs with the Tasks release (`d1 migrations apply`). Restore point: D1 Time Travel to just before
  that release, or the daily backup (`docs/backup.md`). It only touches Quick tasks with a stage or committed week.
- Mac build and tests: the macOS runner of `tasks-mac.yml` on this branch.
- Browser spec `task-details-layout` checks the stage shown with the dialog on a Standalone task, since a Quick task
  has none.
